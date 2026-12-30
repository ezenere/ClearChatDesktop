// Acesso de um assistente externo (ex.: Claude Duet) aos AMBIENTES MCP deste computador, por
// <servidor>/mcp (docs/SYNC_PROTOCOL.md §25, desde 1.30.0; @shared/mcpEnvironment). O servidor repassa
// cada chamada (`mcp.call`); aqui se decide se o ambiente está aberto, a tool roda pelo runner (com as
// aprovações dele) e a resposta volta por `mcp.result`. Desligado por padrão. O assistente nunca aprova
// nada, não muda configurações e não vê os chats. Sem Electron (testável no Node).
import { randomUUID } from 'crypto'
import { realpathSync } from 'fs'
import { homedir } from 'os'
import { resolve } from 'path'
import type { ProcessInfo, ToolName } from '@shared/types'
import { FORUM_TOOLS } from '@shared/forum'
import { isInside } from '../tools/util'
import type { ExternalEnvironment } from '../agent/runner'
import type { SyncEngine } from './engine'

export const MCP_CAP = 'mcp_env'
/** Tetos do servidor (§25). */
const MAX_ENVIRONMENTS = 200
const MAX_FRAME_CHARS = 3_500_000
/** O Claude aceita ~150.000 caracteres por resultado. */
const MAX_TEXT_CHARS = 140_000
const MAX_WAIT_S = 200
const KEEP_CALLS = 50
/** Chamadas sem resultado por ambiente (na fila, rodando ou num card). */
const MAX_OPEN = 8
/** Reconfere a lista (ambiente apagado, raiz trocada). */
const REFRESH_MS = 5000

type Block =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: string }
export interface McpResult {
  content: Block[]
  isError?: boolean
}

/** O que o módulo usa do runner e do shell (os testes injetam). */
export interface McpRunner {
  runTool: (
    envId: string,
    toolCallId: string,
    name: ToolName,
    args: Record<string, unknown>,
    signal: AbortSignal,
    record: boolean
  ) => Promise<McpResult>
  awaitsApproval: (toolCallId: string) => boolean
  environment: (id: string) => ExternalEnvironment | null
  environments: () => ExternalEnvironment[]
  jobs: (envId: string) => ProcessInfo[]
  waitJob: (envId: string, id: string, ms: number, signal: AbortSignal) => Promise<void>
  /** Fórum dos agentes (main/forum.ts); `environment` = por onde o assistente entrou. */
  forum: (
    tool: string,
    args: Record<string, unknown>,
    environment: string,
    waitMs: number,
    signal: AbortSignal
  ) => Promise<string>
}

export interface McpTiming {
  /** Espera máxima de uma chamada antes de devolver um call_id. */
  budgetMs?: number
  /** Parada numa aprovação há este tempo → devolve o call_id já (o assistente avisa o usuário). */
  approvalMs?: number
  pollMs?: number
}

interface Call {
  envId: string
  toolCallId: string
  /** Saiu da fila (ações com efeito rodam uma por vez em cada ambiente). */
  started: boolean
  controller: AbortController
  result: McpResult | null
  done: Promise<void>
}

const text = (t: string, isError = false): McpResult => ({
  content: [{ type: 'text', text: t }],
  ...(isError ? { isError: true } : {})
})
const str = (v: unknown): string => (typeof v === 'string' ? v : '')
const secs = (v: unknown, def: number, max: number): number => {
  const n = v === undefined || v === null ? def : Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : def
}
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e))

const real = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return resolve(p)
  }
}
/** A raiz é a pasta pessoal inteira (ou algo acima dela, mesmo por um link): abriria tudo. */
export const rootTooWide = (root: string): boolean => isInside(real(root || '/'), real(homedir()))

/**
 * Mudam o que outra chamada pode executar: uma por vez em cada ambiente (senão um `write_file` troca o
 * script enquanto o juiz ou você decidem sobre ele).
 */
const EXCLUSIVE = new Set<ToolName>(['shell', 'write_file', 'edit_file'])

/** Tools de arquivo e shell_stop: argumentos aceitos (os mesmos nomes do app). */
const DIRECT: Partial<Record<ToolName, string[]>> = {
  list_dir: ['path'],
  read_file: ['path', 'offset', 'limit', 'region'],
  search_files: ['pattern', 'path', 'glob', 'case_insensitive'],
  find_files: ['glob', 'path'],
  write_file: ['path', 'content'],
  edit_file: ['path', 'old_string', 'new_string'],
  shell_stop: ['id']
}

/** O assistente não recebe avisos do app: ele acompanha por shell_logs. */
const NOTICE = /[;—] você será avisado quando (?:ele )?terminar/g

/** Resultado dentro dos tetos do WebSocket e do assistente. */
export function fitResult(r: McpResult): McpResult {
  let chars = 0
  const content = r.content.map((b): Block => {
    if (b.type === 'text' && 'text' in b) {
      // (meio emoji — texto cortado no meio — não existe em UTF-8 e derrubaria a conexão)
      const t = b.text
        .toWellFormed()
        .replace(NOTICE, '; acompanhe com shell_logs (wait_s espera terminar)')
      const room = Math.max(0, MAX_TEXT_CHARS - chars)
      chars += t.length
      return {
        type: 'text',
        text:
          t.length <= room
            ? t
            : `${t.slice(0, room).toWellFormed()}\n[cortado: resultado longo demais; peça um trecho]`
      }
    }
    if (b.type === 'image' && 'data' in b)
      return b.data.length > MAX_FRAME_CHARS - MAX_TEXT_CHARS
        ? { type: 'text', text: '[imagem grande demais para enviar; leia um trecho com region]' }
        : { type: 'image', data: b.data, mimeType: b.mimeType }
    return { type: 'text', text: '[conteúdo que não dá para mostrar por aqui]' }
  })
  return { content, ...(r.isError ? { isError: true } : {}) }
}

export class McpAccess {
  private readonly engine: SyncEngine
  private readonly runner: McpRunner | null
  private readonly t: Required<McpTiming>
  private accepted = false
  private lastSent = ''
  /** Chamadas por id (as que voltaram sem terminar ficam para o check_call). */
  private calls = new Map<string, Call>()
  /** Espera de cada `mcp.call` do servidor em andamento → aborta se o assistente desistir. */
  private waits = new Map<string, AbortController>()
  /** Fim da última ação com efeito de cada ambiente (a próxima espera por ela). */
  private tail = new Map<string, Promise<void>>()
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(engine: SyncEngine, runner: McpRunner | null, timing: McpTiming = {}) {
    this.engine = engine
    this.runner = runner
    this.t = {
      budgetMs: timing.budgetMs ?? MAX_WAIT_S * 1000,
      approvalMs: timing.approvalMs ?? 20_000,
      pollMs: timing.pollMs ?? 500
    }
  }

  // ---------------- configuração (local) ----------------

  enabled(): boolean {
    return this.engine.kv('mcp_environments') === '1'
  }

  /** O servidor aceita o acesso nesta conexão. */
  available(): boolean {
    return this.accepted && !!this.runner
  }

  setEnabled(on: boolean): void {
    this.engine.setKv('mcp_environments', on ? '1' : '0')
    this.refresh()
  }

  /**
   * Algo mudou (desligou, pausou, trocou a pasta, apagou): as chamadas em andamento de um ambiente
   * fechado param na hora. Os comandos em segundo plano seguem (um treino não cai porque você pausou);
   * a tela do ambiente os mostra, com Encerrar.
   */
  refresh(): void {
    for (const [id, call] of this.calls)
      if (!this.allowed(call.envId)) {
        call.controller.abort()
        this.calls.delete(id)
      }
    this.announce()
  }

  /** Aberto ao assistente agora. */
  private allowed(envId: string): boolean {
    const env = this.enabled() ? this.runner?.environment(envId) : null
    return !!env && this.open(env)
  }

  private open(env: ExternalEnvironment): boolean {
    return (
      !env.paused &&
      (env.anywhere || !rootTooWide(env.root)) &&
      this.engine.host.mode(env.id) === 'local'
    )
  }

  // ---------------- conexão ----------------

  onWelcome(w: Record<string, unknown>): void {
    this.accepted = Array.isArray(w.caps) && (w.caps as unknown[]).includes(MCP_CAP)
    this.lastSent = ''
    this.announce()
    if (this.available() && !this.timer) {
      this.timer = setInterval(() => this.refresh(), REFRESH_MS)
      this.timer.unref?.()
    }
  }

  /** Conexão caiu: ninguém espera mais as respostas; o que já começou termina e fica no histórico. */
  onDisconnect(): void {
    this.accepted = false
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const w of this.waits.values()) w.abort('disconnect')
    this.waits.clear()
  }

  stop(): void {
    this.onDisconnect()
    for (const c of this.calls.values()) c.controller.abort()
    this.calls.clear()
  }

  /** Manda ao servidor os ambientes abertos, se mudou algo. */
  announce(): void {
    if (!this.available()) return
    const enabled = this.enabled()
    const environments = enabled
      ? this.runner!.environments()
          .filter((e) => this.open(e))
          .map((e) => e.id)
          .slice(0, MAX_ENVIRONMENTS)
          .sort()
      : []
    const key = JSON.stringify([enabled, environments])
    if (key === this.lastSent) return
    this.lastSent = key
    this.engine.ws.request('mcp.update', { enabled, environments }).catch((e) => {
      this.lastSent = ''
      this.engine.log('mcp.update', errMsg(e))
    })
  }

  onEvent(f: Record<string, unknown>): void {
    const callId = str(f.call_id)
    if (f.t === 'mcp.cancel') {
      this.waits.get(callId)?.abort('cancel')
      return
    }
    if (f.t !== 'mcp.call' || !callId || !this.runner) return
    const wait = new AbortController()
    this.waits.set(callId, wait)
    const args = f.args && typeof f.args === 'object' ? (f.args as Record<string, unknown>) : {}
    void this.handle(str(f.tool), args, wait.signal)
      .catch((e) => text(`Erro: ${errMsg(e)}`, true))
      .then((r) => {
        this.waits.delete(callId)
        if (wait.signal.aborted) return
        const out = fitResult(r)
        return this.engine.ws.request('mcp.result', {
          call_id: callId,
          content: out.content,
          is_error: !!out.isError
        })
      })
      .catch((e) => this.engine.log('mcp.result', errMsg(e)))
  }

  // ---------------- chamadas ----------------

  private async handle(
    tool: string,
    args: Record<string, unknown>,
    wait: AbortSignal
  ): Promise<McpResult> {
    const run = this.runner!
    if (tool === 'list_environments') return text(this.listText())
    const envId = str(args.environment_id)
    if (!this.allowed(envId)) return text('Este ambiente não está aberto neste computador.', true)
    if (tool.startsWith('forum_')) {
      if (!FORUM_TOOLS.includes(tool)) return text(`Ferramenta desconhecida: ${tool}`, true)
      const { title } = run.environment(envId)!
      const ms = Math.min(secs(args.wait_s, 0, MAX_WAIT_S) * 1000, this.t.budgetMs)
      const out = await run.forum(tool, args, title, ms, wait)
      return this.allowed(envId) ? text(out) : text('Este ambiente foi fechado.', true)
    }
    const consult = (name: ToolName, a: Record<string, unknown>): Promise<McpResult> =>
      run.runTool(envId, `ext_${randomUUID()}`, name, a, wait, false)
    switch (tool) {
      case 'check_call': {
        const id = str(args.call_id)
        const call = this.calls.get(id)
        if (!call || call.envId !== envId)
          return text(
            'call_id desconhecido (o app reiniciou ou já faz tempo). Confira o estado antes de repetir.',
            true
          )
        return this.settle(id, call, secs(args.wait_s, 120, MAX_WAIT_S) * 1000, wait)
      }
      case 'shell_logs': {
        const { environment_id: _e, wait_s, ...rest } = args
        void _e
        await run.waitJob(envId, str(rest.id), secs(wait_s, 0, MAX_WAIT_S) * 1000, wait)
        // pausado enquanto esperava
        if (!this.allowed(envId)) return text('Este ambiente foi fechado.', true)
        return consult('shell_logs', rest)
      }
      case 'shell_list':
        return consult('shell_list', {})
      case 'shell': {
        const timeout = Math.max(1, secs(args.timeout_s, 120, 180))
        return this.start(
          envId,
          'shell',
          {
            command: str(args.command),
            ...(args.background === true ? { background: true } : { timeout_ms: timeout * 1000 }),
            ...(str(args.name) ? { name: str(args.name) } : {})
          },
          wait
        )
      }
    }
    const keys = Object.prototype.hasOwnProperty.call(DIRECT, tool)
      ? DIRECT[tool as ToolName]
      : null
    if (!keys) return text(`Ferramenta desconhecida: ${tool}`, true)
    const picked = Object.fromEntries(
      keys.filter((k) => args[k] !== undefined).map((k) => [k, args[k]])
    )
    return this.start(envId, tool as ToolName, picked, wait)
  }

  /** Começa uma tool e espera; passando do limite (ou parada numa aprovação), devolve o call_id. */
  private async start(
    envId: string,
    name: ToolName,
    args: Record<string, unknown>,
    wait: AbortSignal
  ): Promise<McpResult> {
    const open = [...this.calls.values()].filter((c) => c.envId === envId && !c.result)
    if (open.length >= MAX_OPEN)
      return text(
        'Há ações demais em andamento ou esperando o usuário neste ambiente. Espere alguma terminar (check_call).',
        true
      )
    const controller = new AbortController()
    const before = EXCLUSIVE.has(name) ? this.tail.get(envId) : undefined
    const call: Call = {
      envId,
      toolCallId: `ext_${randomUUID()}`,
      started: !before,
      controller,
      result: null,
      done: Promise.resolve()
    }
    call.done = (before ?? Promise.resolve())
      .then(() => {
        call.started = true
        if (controller.signal.aborted || !this.allowed(envId))
          return text('Cancelada antes de começar.', true)
        return this.runner!.runTool(envId, call.toolCallId, name, args, controller.signal, true)
      })
      .catch((e) => text(`Erro: ${errMsg(e)}`, true))
      .then((r) => {
        call.result = r
      })
    if (EXCLUSIVE.has(name)) {
      this.tail.set(envId, call.done)
      void call.done.then(() => {
        if (this.tail.get(envId) === call.done) this.tail.delete(envId)
      })
    }
    const id = `c_${randomUUID().slice(0, 8)}`
    this.calls.set(id, call)
    for (const [old, c] of this.calls) {
      if (this.calls.size <= KEEP_CALLS) break
      if (c.result) this.calls.delete(old)
    }
    // o assistente desistiu desta chamada (não a queda da conexão): para o que ela começou
    const onCancel = (): void => {
      if (wait.reason === 'cancel') controller.abort()
    }
    wait.addEventListener('abort', onCancel, { once: true })
    const r = await this.settle(id, call, this.t.budgetMs, wait)
    wait.removeEventListener('abort', onCancel)
    return r
  }

  private async settle(id: string, call: Call, ms: number, wait: AbortSignal): Promise<McpResult> {
    const end = Date.now() + Math.min(ms, this.t.budgetMs)
    const asks = (): boolean =>
      [...this.calls.values()].some(
        (c) =>
          // na fila: conta o card da ação que está na frente
          (c === call || (!call.started && c.envId === call.envId)) &&
          this.runner!.awaitsApproval(c.toolCallId)
      )
    let asking = 0
    for (;;) {
      if (call.result) {
        this.calls.delete(id)
        return call.result
      }
      const now = Date.now()
      asking = asks() ? asking || now : 0
      if (wait.aborted || now >= end || (asking && now - asking >= this.t.approvalMs)) break
      await this.pause(call.done, Math.min(this.t.pollMs, end - now), wait)
    }
    const next = `espere com check_call, call_id "${id}". Não repita a ação.`
    return text(
      !call.started
        ? `Na fila: outra ação deste ambiente ainda não terminou${asking ? ' (espera o usuário aprovar no ClearChat)' : ''}. Quando ela terminar, esta começa; ${next}`
        : asking
          ? `Esperando o usuário aprovar esta ação no ClearChat (computador ou celular). Avise o usuário e ${next}`
          : `Ainda em andamento; ${next}`
    )
  }

  /** Primeiro todos os ambientes; as descrições (sem limite de tamanho) vêm depois, inteiras. */
  private listText(): string {
    const envs = (this.enabled() ? this.runner!.environments() : []).filter((e) => this.open(e))
    const rows = envs.map((e) => {
      const jobs = this.runner!.jobs(e.id).filter((j) => j.status === 'running')
      return [
        `- environment_id: ${e.id}`,
        `nome: ${e.title}`,
        `pasta: ${e.root}`,
        `fora da pasta: ${e.anywhere ? 'liberado' : 'o usuário aprova cada arquivo'}`,
        ...(jobs.length ? [`comandos em segundo plano: ${jobs.map(jobText).join('; ')}`] : [])
      ].join('\n  ')
    })
    const purposes = envs
      .toSorted((x, y) => x.purpose.length - y.purpose.length)
      .map(
        (e) =>
          `Para que serve "${e.title}" (${e.id}):\n${e.purpose.trim() || '(o usuário não disse)'}`
      )
    return [
      `computador: ${this.engine.deviceName} (${this.engine.deps.platform})`,
      ...(rows.length ? rows : ['(nenhum ambiente aberto)']),
      ...purposes.map((t) => `\n${t}`)
    ].join('\n')
  }

  private pause(done: Promise<void> | null, ms: number, wait: AbortSignal): Promise<void> {
    return new Promise((res) => {
      const end = (): void => {
        clearTimeout(timer)
        wait.removeEventListener('abort', end)
        res()
      }
      const timer = setTimeout(end, Math.max(1, ms))
      wait.addEventListener('abort', end, { once: true })
      void done?.then(end)
    })
  }
}

const jobText = (j: ProcessInfo): string => `${j.id}${j.name ? ` "${j.name}"` : ''}`
