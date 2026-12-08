// Motor "Antigravity (assinatura Google)" (plano-assinaturas.md §3): o ClearChat dirige o `agy`
// OFICIAL, instalado e logado pelo usuário, pelo Agent Client Protocol (`agy acp` — o mesmo que
// Zed/JetBrains usam). Verificado com agy 1.5.20 em 2026-12-01:
// - Prompt: um AGENTE CUSTOMIZADO por sessão (`<ws>/.agents/agents/clearchat.md`), corpo = o system
//   prompt do ClearChat, `excludeDefaultComponents: true` (tira as seções padrão e as tools nativas —
//   o turno cai de ~30 mil para ~500 tokens de entrada), `inheritCustomizations: false` (sem
//   skills/regras/hooks do usuário), `tools: []`. O `agy` ainda põe antes do prompt "SPECIAL
//   INSTRUCTION: think silently if needed. EFFORT LEVEL: …" e o embrulha em <System Prompt>.
// - Tools: a ponte MCP no `<ws>/.agents/mcp_config.json` com `eager` em cada tool — o modelo as vê
//   como `mcp_clearchat_<tool>`. Sobram `manage_task` (não sai) e `list_resources`/`read_resource`
//   (vêm de haver servidor MCP). Servidores passados no `session/new` NÃO chegam ao agente
//   customizado; só os do workspace.
// - Aprovação: o `agy` pede permissão ao cliente antes de cada tool; as nossas são liberadas aqui e
//   a decisão de verdade é do executeTool (ponte).
// - Histórico: o `agy` não importa histórico de fora (o formato da conversa é um SQLite com protobuf
//   interno). Retomada da sessão nativa (`session/load`) quando só chegaram mensagens do usuário;
//   senão sessão nova com o histórico como TEXTO visível (imagens anexadas).
import { spawn } from 'child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { delimiter, join } from 'path'
import type { CallToolResult } from '@modelcontextprotocol/server'
import type { ApiMessage, ContentPart, EngineQuotaWindow } from '@shared/types'
import { ENGINE_CONTINUE_TEXT } from '@shared/modelNotices'
import { markReasoning, newAccumulator, type StreamAccumulator } from '../agent/llm'
import { mcpBridge, type BridgeTool, type McpBridge } from './bridge'
import { BRIDGE_SERVER } from './claudeCode'
import {
  agyConversationsDir,
  agySteps,
  readAgyTemplate,
  writeAgyConversation,
  type AgyTemplate
} from './agyImport'

/** Nome da tool como o `agy` a mostra ao modelo (servidor eager) ↔ nome no ClearChat. */
export const AGY_TOOL_PREFIX = `mcp_${BRIDGE_SERVER}_`
export const fromAgyToolName = (name: string): string =>
  name.startsWith(AGY_TOOL_PREFIX) ? name.slice(AGY_TOOL_PREFIX.length) : name

/** Texto que o `agy` acrescenta ao system prompt (relatado pelo modelo; vai nas notas da prévia). */
export const AGY_PROMPT_WRAP =
  '"SPECIAL INSTRUCTION: think silently if needed. EFFORT LEVEL: …" antes do prompt, que vai dentro de <System Prompt>…</System Prompt>'

/** Nome do agente customizado (neutro: o modelo não deve saber do app pelo agente). */
export const AGENT_NAME = 'principal'

// ---------------- binário e ambiente ----------------

export function findAgyBinary(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = existsSync
): string | null {
  const win = platform === 'win32'
  const names = win ? ['agy.exe', 'agy.cmd'] : ['agy']
  const home = env.HOME || env.USERPROFILE || ''
  const dirs = (env.PATH ?? env.Path ?? '').split(win ? ';' : delimiter).filter(Boolean)
  if (home) dirs.push(join(home, '.local', 'bin'))
  if (win && env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, 'Programs', 'agy'))
  for (const d of dirs) for (const n of names) if (exists(join(d, n))) return join(d, n)
  return null
}

const PASS_ENV = [
  'HOME',
  'USER',
  'LOGNAME',
  'PATH',
  'SHELL',
  'LANG',
  'TMPDIR',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'DBUS_SESSION_BUS_ADDRESS',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'windir',
  'COMSPEC',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'TEMP',
  'TMP',
  'ProgramData',
  'ProgramFiles'
]

/**
 * Ambiente do `agy` por lista: NUNCA leva GEMINI_API_KEY / AGY_ADC_AUTH / credenciais do Google
 * Cloud — com elas o `agy` usaria a API (cobrança por token) em vez do login da conta.
 */
export function agyEnv(user: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {}
  for (const k of PASS_ENV) {
    const v = user[k]
    if (v) env[k] = v
  }
  for (const [k, v] of Object.entries(user)) if (k.startsWith('LC_') && v) env[k] = v
  if (!env.TERM) env.TERM = 'dumb'
  return env
}

// ---------------- workspace do turno (agente + MCP) ----------------

/** Agente customizado: o system prompt do ClearChat, sem as partes padrão nem tools nativas. */
export function agentMarkdown(systemPrompt: string): string {
  return [
    '---',
    `name: ${AGENT_NAME}`,
    'description: Agente principal.',
    'mainAgent: true',
    'subagent: false',
    'excludeDefaultComponents: true',
    'inheritCustomizations: false',
    'inheritMcp: true',
    'tools: []',
    '---',
    systemPrompt.trim() || '.',
    ''
  ].join('\n')
}

export function mcpConfigJson(
  mcp: { url: string; headers: Record<string, string> } | null,
  tools: readonly string[]
): string {
  const servers: Record<string, unknown> = {}
  if (mcp)
    servers[BRIDGE_SERVER] = {
      serverUrl: mcp.url,
      headers: mcp.headers,
      // a aprovação (que pode esperar o usuário) acontece dentro da chamada: sem tempo-limite
      timeoutSeconds: -1,
      tools: Object.fromEntries(tools.map((t) => [t, { eager: true }]))
    }
  return JSON.stringify({ mcpServers: servers }, null, 2)
}

export function writeWorkspace(
  ws: string,
  systemPrompt: string,
  mcp: { url: string; headers: Record<string, string> } | null,
  tools: readonly string[]
): void {
  const dir = join(ws, '.agents')
  mkdirSync(join(dir, 'agents'), { recursive: true })
  writeFileSync(join(dir, 'agents', `${AGENT_NAME}.md`), agentMarkdown(systemPrompt), {
    mode: 0o600
  })
  writeFileSync(join(dir, 'mcp_config.json'), mcpConfigJson(mcp, tools), { mode: 0o600 })
}

// ---------------- conteúdo do prompt ----------------

export type AcpBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } }

const DATA_URL = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/s

const textOf = (c: ApiMessage['content']): string =>
  typeof c === 'string'
    ? c
    : (c ?? [])
        .filter((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join('\n')

function mediaBlocks(c: ApiMessage['content']): AcpBlock[] {
  if (!Array.isArray(c)) return []
  const out: AcpBlock[] = []
  for (const p of c) {
    if (p.type === 'image_url') {
      const m = DATA_URL.exec(p.image_url.url)
      if (m) out.push({ type: 'image', mimeType: m[1], data: m[2] })
    } else if (p.type === 'file') {
      const m = DATA_URL.exec(p.file.file_data)
      if (m)
        out.push({
          type: 'resource',
          resource: {
            uri: `file:///${encodeURIComponent(p.file.filename)}`,
            mimeType: m[1],
            blob: m[2]
          }
        })
    }
  }
  return out
}

/** Mensagens do usuário no fim do histórico (as que vão como entrada do turno). */
export function splitTail(messages: ApiMessage[]): { history: ApiMessage[]; input: ApiMessage[] } {
  let i = messages.length
  while (i > 0 && messages[i - 1].role === 'user') i--
  return { history: messages.slice(0, i), input: messages.slice(i) }
}

/**
 * Conversa que termina em resultados de tool ("Tentar de novo" depois de um erro entre chamadas): o
 * agy só roda com uma mensagem do usuário — vai `ENGINE_CONTINUE_TEXT`. Antes, "Nada para enviar ao
 * Antigravity". (Numa troca de modelo no meio do turno a request já termina na mensagem do usuário
 * com o aviso da 1.23.0, depois dos resultados.)
 */
export function engineInput(t: { history: ApiMessage[]; input: ApiMessage[] }): {
  history: ApiMessage[]
  input: ApiMessage[]
} {
  const last = t.history[t.history.length - 1]
  if (t.input.length || last?.role !== 'tool') return t
  return { history: t.history, input: [{ role: 'user', content: ENGINE_CONTINUE_TEXT }] }
}

/**
 * Histórico como texto visível (sessão nova depois que o caminho mudou): papéis, tool calls e
 * resultados — as imagens/arquivos vão junto como blocos.
 */
export function transcriptBlocks(history: ApiMessage[]): AcpBlock[] {
  const msgs = history.filter((m) => m.role !== 'system')
  if (!msgs.length) return []
  const lines: string[] = [
    '[Histórico desta conversa até aqui — respostas anteriores podem ter vindo de outros modelos. Continue a partir dele.]'
  ]
  const media: AcpBlock[] = []
  for (const m of msgs) {
    if (m.role === 'user') lines.push(`\n### Usuário\n${textOf(m.content)}`)
    else if (m.role === 'assistant') {
      const t = textOf(m.content)
      lines.push(`\n### Assistente\n${t}`)
      for (const c of m.tool_calls ?? [])
        lines.push(`[chamada de ferramenta ${c.function.name} ${c.function.arguments || '{}'}]`)
    } else if (m.role === 'tool')
      lines.push(`[resultado (${m.tool_call_id}): ${textOf(m.content)}]`)
    media.push(...mediaBlocks(m.content))
  }
  lines.push('\n[Fim do histórico. A mensagem atual vem a seguir.]')
  return [{ type: 'text', text: lines.join('\n') }, ...media]
}

export function inputBlocks(input: ApiMessage[]): AcpBlock[] {
  const out: AcpBlock[] = []
  for (const m of input) {
    const t = textOf(m.content)
    if (t) out.push({ type: 'text', text: t })
    out.push(...mediaBlocks(m.content))
  }
  return out.length ? out : [{ type: 'text', text: '(mensagem vazia)' }]
}

// ---------------- cliente ACP ----------------

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
}

export interface AgySpawn {
  bin: string
  env: Record<string, string>
  cwd: string
}

export interface AgyUsage {
  inputTokens?: number
  outputTokens?: number
  cachedReadTokens?: number
  thoughtTokens?: number
}

/** Cliente JSON-RPC do `agy acp` (stdio, uma mensagem por linha). */
export class AcpClient {
  readonly #child
  #id = 0
  readonly #pending = new Map<number, Pending>()
  #buf = ''
  #stderr = ''
  #closed = false
  onUpdate: ((u: Record<string, unknown>, sessionId: string) => void) | null = null
  onPermission: ((p: Record<string, unknown>) => Promise<Record<string, unknown>>) | null = null

  constructor(sp: AgySpawn, args: string[]) {
    this.#child = spawn(sp.bin, ['acp', ...args], {
      cwd: sp.cwd,
      env: sp.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    this.#child.stdout.setEncoding('utf8')
    this.#child.stdout.on('data', (c: string) => {
      this.#buf += c
      let nl: number
      while ((nl = this.#buf.indexOf('\n')) >= 0) {
        const line = this.#buf.slice(0, nl)
        this.#buf = this.#buf.slice(nl + 1)
        this.#onLine(line)
      }
    })
    this.#child.stderr.setEncoding('utf8')
    this.#child.stderr.on('data', (c: string) => (this.#stderr = (this.#stderr + c).slice(-3000)))
    this.#child.stdin.on('error', () => {})
    const fail = (why: string): void => {
      this.#closed = true
      for (const p of this.#pending.values()) p.reject(new Error(why))
      this.#pending.clear()
    }
    this.#child.on('error', (err) =>
      fail(
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? `o Antigravity CLI não foi encontrado em ${sp.bin}`
          : `falha ao iniciar o Antigravity CLI: ${err.message}`
      )
    )
    this.#child.on('close', (code) => {
      const tail = this.#stderr.trim().split('\n').slice(-3).join(' ').slice(0, 500)
      fail(`o Antigravity CLI saiu (código ${code ?? '?'})${tail ? `: ${tail}` : ''}`)
    })
  }

  request<T = Record<string, unknown>>(method: string, params: unknown): Promise<T> {
    if (this.#closed) return Promise.reject(new Error('o Antigravity CLI já saiu'))
    const id = ++this.#id
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      this.#write({ jsonrpc: '2.0', id, method, params })
    })
  }

  notify(method: string, params: unknown): void {
    if (!this.#closed) this.#write({ jsonrpc: '2.0', method, params })
  }

  get dead(): boolean {
    return this.#closed
  }

  close(): void {
    this.#closed = true
    this.#child.stdin.end()
    setTimeout(() => this.#child.exitCode == null && this.#child.kill('SIGTERM'), 1500).unref()
  }

  kill(): void {
    this.#closed = true
    this.#child.kill('SIGTERM')
  }

  #write(o: unknown): void {
    this.#child.stdin.write(JSON.stringify(o) + '\n')
  }

  #onLine(line: string): void {
    let m: Record<string, unknown>
    try {
      m = JSON.parse(line)
    } catch {
      return
    }
    const id = m.id as number | undefined
    if (id != null && !m.method) {
      const p = this.#pending.get(id)
      if (!p) return
      this.#pending.delete(id)
      if (m.error) {
        const e = m.error as { message?: string }
        p.reject(new Error(e.message ?? JSON.stringify(m.error)))
      } else p.resolve(m.result)
      return
    }
    if (m.method === 'session/update') {
      const p = (m.params ?? {}) as { update?: Record<string, unknown>; sessionId?: string }
      if (p.update) this.onUpdate?.(p.update, String(p.sessionId ?? ''))
      return
    }
    if (m.method === 'session/request_permission' && id != null) {
      const params = (m.params ?? {}) as Record<string, unknown>
      void (this.onPermission?.(params) ?? Promise.resolve({ outcome: { outcome: 'cancelled' } }))
        .then((result) => this.#write({ jsonrpc: '2.0', id, result }))
        .catch(() =>
          this.#write({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } })
        )
      return
    }
    // pedidos que não oferecemos (fs/terminal: capacidades desligadas no initialize)
    if (id != null && m.method)
      this.#write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'não suportado' } })
  }
}

// ---------------- host persistente (um `agy acp` por sessão do ClearChat) ----------------

/**
 * O `agy` só conecta os servidores MCP no PRIMEIRO prompt do processo, e a 1ª chamada ao modelo
 * sai antes da conexão terminar — sem as tools (verificado em 2026-12-01). Então cada sessão do
 * ClearChat tem um processo persistente, AQUECIDO uma vez numa conversa descartável ("ok", ~500
 * tokens de entrada, esforço baixo; depois fechada e apagada). Os turnos reaproveitam o processo.
 * O agente (system prompt) e a lista de tools são lidos quando o processo sobe: se mudarem, o
 * processo reinicia. Fica de pé até 10 min parado.
 */
export interface AgyTurnHandler {
  onUpdate: (u: Record<string, unknown>) => void
  onPermission: (p: Record<string, unknown>) => Promise<Record<string, unknown>>
  call: (
    c: { name: string; args: Record<string, unknown> },
    signal: AbortSignal
  ) => Promise<CallToolResult>
}

const IDLE_MS = 10 * 60_000

export class AgyHost {
  readonly key: string
  #client: AcpClient | null = null
  #reg: { url: string; headers: Record<string, string>; dispose: () => void } | null = null
  #sig = ''
  #turn: { sessionId: string; h: AgyTurnHandler } | null = null
  #idle: NodeJS.Timeout | null = null
  #starting: Promise<void> | null = null
  /** Quantas vezes aqueceu (testes). */
  warmups = 0
  /** Molde de conversa (do aquecimento) para a importação nativa do histórico; null = sem. */
  template: AgyTemplate | null = null

  constructor(key: string) {
    this.key = key
  }

  /** Processo pronto para este prompt/tools (reinicia se mudaram). */
  async ensure(
    sp: AgySpawn,
    systemPrompt: string,
    tools: BridgeTool[],
    bridge: McpBridge,
    signal: AbortSignal,
    /** O turno vai importar histórico: precisa do molde (aquece mesmo sem tools). */
    needTemplate = false
  ): Promise<AcpClient> {
    const sig = JSON.stringify([
      sp.bin,
      sp.cwd,
      systemPrompt,
      tools.map((t) => [t.name, t.description, t.inputSchema])
    ])
    if (this.#client && !this.#client.dead && this.#sig === sig) {
      if (needTemplate && !this.template && !signal.aborted)
        await this.#warmup(this.#client, sp).catch(() => undefined)
      this.#touch()
      return this.#client
    }
    if (this.#starting) await this.#starting
    if (this.#client && !this.#client.dead && this.#sig === sig) return this.#client
    this.close()
    this.#sig = sig
    this.#starting = this.#start(sp, systemPrompt, tools, bridge, signal, needTemplate).finally(
      () => {
        this.#starting = null
      }
    )
    await this.#starting
    this.#touch()
    return this.#client!
  }

  async #start(
    sp: AgySpawn,
    systemPrompt: string,
    tools: BridgeTool[],
    bridge: McpBridge,
    signal: AbortSignal,
    needTemplate: boolean
  ): Promise<void> {
    this.template = null
    this.#reg = tools.length
      ? await bridge.register({
          tools: () => tools,
          call: async (c, sig) => {
            const t = this.#turn
            if (!t)
              return {
                content: [{ type: 'text', text: 'Erro: nenhum turno em andamento.' }],
                isError: true
              }
            return t.h.call(c, sig)
          }
        })
      : null
    mkdirSync(sp.cwd, { recursive: true })
    flushTrash(sp)
    writeWorkspace(
      sp.cwd,
      systemPrompt,
      this.#reg ? { url: this.#reg.url, headers: this.#reg.headers } : null,
      tools.map((t) => t.name)
    )
    const client = new AcpClient(sp, [
      '--agent',
      AGENT_NAME,
      '--include-default-customizations=false',
      '--disable-telemetry'
    ])
    this.#client = client
    client.onUpdate = (u, sid) => {
      const t = this.#turn
      if (t && sid === t.sessionId) t.h.onUpdate(u)
    }
    client.onPermission = async (p) => {
      const t = this.#turn
      if (t && String(p.sessionId ?? '') === t.sessionId) return t.h.onPermission(p)
      const options = (Array.isArray(p.options) ? p.options : []) as {
        optionId: string
        kind?: string
      }[]
      const no = options.find((o) => o.kind === 'reject_once')
      return no
        ? { outcome: { outcome: 'selected', optionId: no.optionId } }
        : { outcome: { outcome: 'cancelled' } }
    }
    await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }
    })
    if ((!tools.length && !needTemplate) || signal.aborted) return
    await this.#warmup(client, sp)
  }

  /**
   * Aquecimento: conecta a ponte MCP (sem isso o 1º turno sai sem as tools) e deixa o MOLDE da
   * importação nativa (esquema + agente com o system prompt); a conversa descartável vai para a
   * lista de apagar.
   */
  async #warmup(client: AcpClient, sp: AgySpawn): Promise<void> {
    const w = await client.request<{ sessionId: string }>('session/new', {
      cwd: sp.cwd,
      mcpServers: []
    })
    await client
      .request('session/set_config_option', {
        sessionId: w.sessionId,
        configId: 'thought_level',
        value: 'low'
      })
      .catch(() => undefined)
    await client.request('session/prompt', {
      sessionId: w.sessionId,
      prompt: [{ type: 'text', text: 'ok' }]
    })
    this.warmups++
    await client.request('session/close', { sessionId: w.sessionId }).catch(() => undefined)
    const home = sp.env.HOME || sp.env.USERPROFILE || ''
    this.template = home
      ? readAgyTemplate(join(agyConversationsDir(home), `${w.sessionId}.db`))
      : null
    forgetAgyConversation(w.sessionId)
  }

  /** Um turno: o handler recebe os eventos e as chamadas da ponte desta sessão. */
  begin(sessionId: string, h: AgyTurnHandler): void {
    this.#turn = { sessionId, h }
    this.#touch()
  }

  end(): void {
    this.#turn = null
    this.#touch()
  }

  #touch(): void {
    if (this.#idle) clearTimeout(this.#idle)
    this.#idle = setTimeout(() => this.close(), IDLE_MS)
    this.#idle.unref?.()
  }

  close(): void {
    if (this.#idle) clearTimeout(this.#idle)
    this.#idle = null
    this.#turn = null
    this.#client?.close()
    this.#client = null
    this.#reg?.dispose()
    this.#reg = null
  }

  kill(): void {
    this.#client?.kill()
    this.close()
  }
}

const hosts = new Map<string, AgyHost>()
export function agyHost(key: string): AgyHost {
  let h = hosts.get(key)
  if (!h) hosts.set(key, (h = new AgyHost(key)))
  return h
}
export function closeAgyHosts(): void {
  for (const h of hosts.values()) h.close()
  hosts.clear()
}

/**
 * Conversas que o ClearChat criou e descartou (aquecimento, chamadas avulsas, sessão substituída
 * por reimportação): o `agy conversations clean` PULA conversas abertas num processo, então os ids
 * vão para uma lista (guardada no dispositivo — `setAgyTrashStore`) e são apagados quando o
 * próximo processo do motor sobe. Só entram aqui ids que o próprio ClearChat criou.
 */
export interface AgyTrashStore {
  load: () => string[]
  save: (ids: string[]) => void
}
let trash: AgyTrashStore = (() => {
  let ids: string[] = []
  return { load: () => ids, save: (v) => (ids = v) }
})()
export function setAgyTrashStore(t: AgyTrashStore): void {
  trash = t
}

/** Conversa do `agy` que o ClearChat não usa mais: entra na lista para apagar. */
export function forgetAgyConversation(id: string): void {
  if (!/^[\w-]{8,}$/.test(id)) return
  const ids = trash.load()
  if (!ids.includes(id)) trash.save([...ids, id].slice(-500))
}

/** Apaga as conversas descartadas (antes de subir um processo novo). */
function flushTrash(sp: AgySpawn): void {
  const ids = trash.load()
  if (!ids.length) return
  trash.save([])
  const c = spawn(sp.bin, ['conversations', 'clean', ...ids, '--yes'], {
    cwd: sp.cwd,
    env: sp.env,
    stdio: 'ignore',
    windowsHide: true
  })
  c.on('error', () => {})
}

/** Níveis de raciocínio do agy (o "thought_level"), em ordem crescente. */
export const AGY_LEVELS = ['low', 'medium', 'high', 'xhigh'] as const
/** Id de variante do `agy models` (`gemini-4-hydrogen-low`): modelo + nível. */
const LEVEL_SUFFIX = /^(.+)-(low|medium|high|xhigh)$/

/** Esforço do ClearChat → "thought_level" do agy (low/medium/high/xhigh). */
export function agyThoughtLevel(e: string): string {
  if (e === 'none' || e === 'minimal') return 'low'
  if (e === 'max') return 'xhigh'
  return (AGY_LEVELS as readonly string[]).includes(e) ? e : 'high'
}

/**
 * Modelo + esforço do ClearChat → modelo e nível no agy. Aceita também o id de variante (chats de
 * antes de as variantes virarem um modelo só): o nível do nome vale quando não há esforço.
 */
export function agyModelTarget(
  model: string,
  effort?: string | null
): { model: string; level: string | null } {
  const m = LEVEL_SUFFIX.exec(model)
  return { model: m ? m[1] : model, level: effort || m?.[2] || null }
}

/**
 * Escolhe modelo e nível na sessão. Erros sobem (modelo ou nível que o agy não oferece): rodar
 * calado em outro modelo seria pior. O modelo vem antes — trocá-lo volta o nível ao padrão.
 */
async function selectAgyModel(
  client: AcpClient,
  sessionId: string,
  model: string,
  effort?: string | null
): Promise<void> {
  const t = agyModelTarget(model, effort)
  if (t.model)
    try {
      await client.request('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: t.model
      })
    } catch {
      // seletor clássico do ACP (aceita os ids de variante do `agy models`)
      await client.request('session/set_model', { sessionId, modelId: model })
    }
  if (t.level)
    await client.request('session/set_config_option', {
      sessionId,
      configId: 'thought_level',
      value: t.level
    })
}

// ---------------- turno ----------------

export interface AgyTurnInput {
  spawn: AgySpawn
  /** Sessão do ClearChat (um processo `agy` por sessão). */
  hostKey: string
  /** Body da request (formato Chat Completions: messages, tools). */
  body: Record<string, unknown>
  model: string
  effort?: string | null
  /** Sessão nativa a retomar (cursor válido); null = sessão nova com o histórico em texto. */
  resume: string | null
  /** Chamada avulsa (sem tools): a conversa sai da lista do `agy` no fim. */
  ephemeral?: boolean
}

export interface AgyTurnDeps {
  signal: AbortSignal
  onDraft: (acc: StreamAccumulator) => void
  onCommit: (acc: StreamAccumulator, t0: number) => void
  runTool: (
    callId: string,
    name: string,
    args: string,
    signal: AbortSignal
  ) => Promise<CallToolResult>
  /** O agy recusou a chamada antes de chegar à ponte (validação): o resultado com o erro. */
  onToolResult?: (callId: string, name: string, text: string, isError: boolean) => void
  bridge?: McpBridge
}

export type AgyTurnResult =
  | { kind: 'final'; text: string; sessionId: string; usage?: AgyUsage }
  | { kind: 'error'; error: string }
  | { kind: 'aborted'; partial: string }

/**
 * Monta a conversa do agy com o histórico (importação nativa). null = sem molde ou falhou — o
 * turno cai no histórico em texto.
 */
function importHistory(host: AgyHost, sp: AgySpawn, history: ApiMessage[]): string | null {
  const t = host.template
  const home = sp.env.HOME || sp.env.USERPROFILE || ''
  if (!t || !home) return null
  try {
    return writeAgyConversation(t, agySteps(history), agyConversationsDir(home))
  } catch {
    return null
  }
}

/** Tools da request (Chat Completions) → tools da ponte. */
export function agyBridgeTools(body: Record<string, unknown>): BridgeTool[] {
  const tools = Array.isArray(body.tools) ? (body.tools as Record<string, unknown>[]) : []
  return tools
    .map((t) => (t.function ?? t) as Record<string, unknown>)
    .filter((f) => typeof f.name === 'string')
    .map((f) => ({
      name: f.name as string,
      description: typeof f.description === 'string' ? f.description : '',
      inputSchema: permissive(
        (f.parameters && typeof f.parameters === 'object'
          ? f.parameters
          : { type: 'object', properties: {} }) as Record<string, unknown>
      ),
      meta: { 'antigravity/alwaysLoad': true }
    }))
}

/**
 * Tool compacta (o esquema vazio — a definição completa vem pela `tool_search`): o agy valida os
 * argumentos contra o esquema e trata "sem additionalProperties" como proibido (recusou `path` no
 * read_file compacto, 2026-12-01). Esquema sem propriedades aceita campos extras; quem confere os
 * argumentos é o executeTool (que devolve o erro com a definição completa).
 */
function permissive(schema: Record<string, unknown>): Record<string, unknown> {
  const props = schema.properties
  const empty = !props || (typeof props === 'object' && !Object.keys(props as object).length)
  return empty && schema.additionalProperties === undefined
    ? { ...schema, additionalProperties: true }
    : schema
}

export async function runAgyTurn(i: AgyTurnInput, d: AgyTurnDeps): Promise<AgyTurnResult> {
  const messages = (Array.isArray(i.body.messages) ? i.body.messages : []) as ApiMessage[]
  const system = messages.find((m) => m.role === 'system')
  const { history, input } = engineInput(splitTail(messages.filter((m) => m.role !== 'system')))
  if (!input.length)
    return {
      kind: 'error',
      error: 'Nada para enviar ao Antigravity (a conversa não termina com uma mensagem sua).'
    }
  const tools = i.ephemeral ? [] : agyBridgeTools(i.body)
  const host = agyHost(i.ephemeral ? `${i.hostKey}:avulsa` : i.hostKey)

  // ponte: cada chamada espera a mensagem do assistente gravada; uma de cada vez, na ordem
  const pendingCalls: { id: string; name: string; args: string; matched: boolean }[] = []
  let chain: Promise<unknown> = Promise.resolve()
  let acc: StreamAccumulator | null = null
  let t0 = Date.now()
  let lastText = ''
  const ensureAcc = (): StreamAccumulator => {
    if (!acc) {
      acc = newAccumulator()
      acc.model = i.model || undefined
      t0 = Date.now()
    }
    return acc
  }
  const commit = (): void => {
    const a = acc
    if (!a || (!a.content && !a.reasoning && !a.toolCalls.length)) return
    acc = null
    a.completed = true
    if (a.content) lastText = a.content
    d.onCommit(a, t0)
  }
  const handler: AgyTurnHandler = {
    onUpdate: (u) => {
      const k = u.sessionUpdate
      const content = u.content as { type?: string; text?: string } | undefined
      if (k === 'agent_message_chunk' || k === 'agent_thought_chunk') {
        // texto novo depois de tools já rodando: outra resposta do modelo
        if (
          acc &&
          acc.toolCalls.length &&
          pendingCalls.length &&
          pendingCalls.every((p) => p.matched)
        )
          commit()
        const a = ensureAcc()
        if (content?.type === 'text' && content.text) {
          if (k === 'agent_message_chunk') a.content += content.text
          else a.reasoning += content.text
        }
        markReasoning(a, Date.now())
        d.onDraft(a)
      } else if (k === 'tool_call_update' && u.status === 'failed') {
        const id = String(u.toolCallId ?? '')
        const p = pendingCalls.find((c) => c.id === id && !c.matched)
        if (!p) return
        p.matched = true
        commit()
        d.onToolResult?.(
          id,
          p.name,
          `Erro: ${failureText(u) || 'a chamada foi recusada antes de rodar.'}`,
          true
        )
      } else if (k === 'tool_call') {
        const rawName = String(
          u.name ?? (u.title as string | undefined)?.replace(/^Run\s+/, '') ?? ''
        )
        if (!rawName.startsWith(AGY_TOOL_PREFIX)) return // tool nativa do agy (manage_task…)
        const a = ensureAcc()
        const id = String(u.toolCallId ?? '')
        if (a.toolCalls.some((t) => t.id === id)) return
        const raw = { ...((u.rawInput ?? u.args ?? {}) as Record<string, unknown>) }
        delete raw.toolSummary
        const name = fromAgyToolName(rawName)
        const args = JSON.stringify(raw)
        a.toolCalls.push({ id, name, arguments: args, complete: true })
        pendingCalls.push({ id, name, args, matched: false })
        d.onDraft(a)
      }
    },
    onPermission: async (p) => {
      const call = (p.toolCall ?? {}) as Record<string, unknown>
      const name = String(
        call.name ?? (call.title as string | undefined)?.replace(/^Run\s+/, '') ?? ''
      )
      const options = (Array.isArray(p.options) ? p.options : []) as {
        optionId: string
        kind?: string
      }[]
      // as tools do ClearChat: a aprovação é do executeTool (ponte); manage_task: inofensiva
      const ok = name.startsWith(AGY_TOOL_PREFIX) || name === 'manage_task'
      const opt = ok
        ? (options.find((o) => o.kind === 'allow_once') ?? options[0])
        : options.find((o) => o.kind === 'reject_once')
      return opt
        ? { outcome: { outcome: 'selected', optionId: opt.optionId } }
        : { outcome: { outcome: 'cancelled' } }
    },
    call: async (c, sig) => {
      const signal = AbortSignal.any([sig, d.signal])
      commit() // a mensagem com a tool call fica gravada antes de rodar
      const args = JSON.stringify(c.args)
      const hit =
        pendingCalls.find((p) => !p.matched && p.name === c.name && p.args === args) ??
        pendingCalls.find((p) => !p.matched && p.name === c.name)
      if (hit) hit.matched = true
      const id = hit?.id ?? `agy_${Date.now().toString(36)}`
      const run = chain.then(() => d.runTool(id, c.name, args, signal))
      chain = run.catch(() => undefined)
      return run
    }
  }

  let sessionId = ''
  let client: AcpClient | null = null
  const onAbort = (): void => {
    if (client && sessionId) client.notify('session/cancel', { sessionId })
    // sem resposta ao cancelamento: o processo sai (o próximo turno sobe outro)
    setTimeout(() => host.kill(), 5000).unref?.()
  }
  d.signal.addEventListener('abort', onAbort, { once: true })
  try {
    const wantsImport = !i.resume && !i.ephemeral && history.some((m) => m.role !== 'system')
    client = await host.ensure(
      i.spawn,
      system ? textOf(system.content) : '',
      tools,
      d.bridge ?? mcpBridge,
      d.signal,
      wantsImport
    )
    if (d.signal.aborted) return { kind: 'aborted', partial: '' }
    let prompt: AcpBlock[] | null = null
    const imported = wantsImport ? importHistory(host, i.spawn, history) : null
    if (imported) {
      // histórico NATIVO: a conversa montada a partir do ClearChat (texto, mídia, tool calls)
      try {
        await client.request('session/load', {
          sessionId: imported,
          cwd: i.spawn.cwd,
          mcpServers: []
        })
        sessionId = imported
        prompt = inputBlocks(input)
      } catch {
        forgetAgyConversation(imported)
      }
    }
    if (prompt) {
      /* histórico importado */
    } else if (i.resume) {
      await client.request('session/load', {
        sessionId: i.resume,
        cwd: i.spawn.cwd,
        mcpServers: []
      })
      sessionId = i.resume
      prompt = inputBlocks(input)
    } else {
      const s = await client.request<{ sessionId: string }>('session/new', {
        cwd: i.spawn.cwd,
        mcpServers: []
      })
      sessionId = s.sessionId
      prompt = [...transcriptBlocks(history), ...inputBlocks(input)]
    }
    host.begin(sessionId, handler)
    if (i.model || i.effort) await selectAgyModel(client, sessionId, i.model, i.effort)
    const r = await client.request<{ stopReason?: string; usage?: AgyUsage }>('session/prompt', {
      sessionId,
      prompt
    })
    if (r.usage) ensureAcc().usage = usageOf(r.usage)
    commit()
    if (d.signal.aborted || r.stopReason === 'cancelled') return { kind: 'aborted', partial: '' }
    if (r.stopReason === 'refusal') return { kind: 'error', error: 'O modelo recusou a resposta.' }
    return { kind: 'final', text: lastText, sessionId, usage: r.usage }
  } catch (e) {
    if (d.signal.aborted)
      return { kind: 'aborted', partial: (acc as StreamAccumulator | null)?.content ?? '' }
    host.kill()
    return { kind: 'error', error: friendlyAgyError((e as Error).message) }
  } finally {
    d.signal.removeEventListener('abort', onAbort)
    host.end()
    if (i.ephemeral) {
      host.close()
      if (sessionId) forgetAgyConversation(sessionId)
    }
  }
}

/** Texto do erro de uma tool_call_update com status "failed" (conteúdo ou rawOutput). */
function failureText(u: Record<string, unknown>): string {
  const parts: string[] = []
  const content = Array.isArray(u.content) ? (u.content as Record<string, unknown>[]) : []
  for (const c of content) {
    const inner = (c.content ?? c) as { type?: string; text?: string }
    if (inner.type === 'text' && inner.text) parts.push(inner.text)
  }
  if (!parts.length && u.rawOutput != null)
    parts.push(typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput))
  return parts.join('\n').slice(0, 2000)
}

function usageOf(u: AgyUsage): NonNullable<StreamAccumulator['usage']> {
  return {
    promptTokens: u.inputTokens ?? 0,
    completionTokens: u.outputTokens ?? 0,
    ...(u.cachedReadTokens ? { cachedTokens: u.cachedReadTokens } : {}),
    ...(u.thoughtTokens ? { reasoningTokens: u.thoughtTokens } : {})
  }
}

export function friendlyAgyError(e: string): string {
  const model = /Unknown model ID:\s*(\S+)/i.exec(e)
  if (model)
    return `O Antigravity deste computador não oferece o modelo ${model[1]} — escolha outro modelo na lista.`
  if (/Thinking level .* not offered/i.test(e))
    return `Esforço não aceito por este modelo no Antigravity — escolha outro nível. (${e})`
  if (/rate limit|quota|exhausted|limit reached|out of credits/i.test(e))
    return `Limite da cota do Antigravity atingido: ${e}`
  if (/not (logged|signed) in|login|unauthenticated|auth/i.test(e))
    return `O Antigravity CLI não está logado neste computador — rode \`agy\` no terminal e faça o login. (${e})`
  return `Antigravity: ${e}`
}

// ---------------- conta, cota e modelos (sem gastar cota) ----------------

export interface AgyModel {
  id: string
  name: string
  /** Níveis de raciocínio (o "thought_level") que o modelo oferece. */
  efforts?: string[]
}

/**
 * `agy models` → modelos. O agy lista cada nível de raciocínio como um modelo
 * (`gemini-4-hydrogen-low`, "Gemini 4 Hydrogen (Low)"…), mas é o mesmo modelo: a variante só muda o
 * "thought_level" da sessão (conferido no agy 1.5.20, que mostra um modelo e o nível à parte). As
 * variantes viram um modelo só, com os níveis como esforço.
 */
export function parseAgyModels(out: string): AgyModel[] {
  const models = new Map<string, AgyModel>()
  for (const l of out.split('\n')) {
    const p = l.split('\t')
    const id = p[0]?.trim() ?? ''
    if (p.length < 2 || !/^[a-z0-9][\w.-]+$/i.test(id)) continue
    const name = p.slice(1).join(' ').trim()
    const v = LEVEL_SUFFIX.exec(id)
    const key = v ? v[1] : id
    const m = models.get(key) ?? {
      id: key,
      name: v ? name.replace(/\s*\([^)]*\)\s*$/, '') : name
    }
    if (v) m.efforts = [...(m.efforts ?? []), v[2]]
    models.set(key, m)
  }
  return [...models.values()].map((m) =>
    m.efforts ? { ...m, efforts: AGY_LEVELS.filter((l) => m.efforts!.includes(l)) } : m
  )
}

export interface AgyQuota {
  group: string
  bucket: string
  window?: string
  remaining: number
  resetTime?: string
}

/** `agy -p "/usage" --output-format json` → janelas de cota (não gasta cota). */
export function parseAgyUsage(out: string): AgyQuota[] {
  try {
    const j = JSON.parse(out) as {
      command?: { data?: { groups?: { name?: string; buckets?: Record<string, unknown>[] }[] } }
    }
    const out2: AgyQuota[] = []
    for (const g of j.command?.data?.groups ?? [])
      for (const b of g.buckets ?? [])
        if (typeof b.remaining_fraction === 'number')
          out2.push({
            group: g.name ?? '',
            bucket: String(b.name ?? b.id ?? ''),
            ...(typeof b.window === 'string' ? { window: b.window } : {}),
            remaining: b.remaining_fraction,
            ...(typeof b.reset_time === 'string' ? { resetTime: b.reset_time } : {})
          })
    return out2
  } catch {
    return []
  }
}

/**
 * Tipo da conta logada no `agy` (pelo onboarding que ele grava): 'business' = Gemini Enterprise
 * (uso por outro app permitido pelos termos da empresa); 'personal' = conta Google pessoal
 * (embutir o `agy` num app "não é suportado" nos planos de consumidor — por conta e risco).
 */
export function agyAccountKind(home: string): 'business' | 'personal' | 'unknown' {
  try {
    const j = JSON.parse(
      readFileSync(join(home, '.gemini', 'antigravity-cli', 'cache', 'onboarding.json'), 'utf8')
    ) as { enterpriseOnboardingComplete?: boolean; consumerOnboardingComplete?: boolean }
    if (j.enterpriseOnboardingComplete) return 'business'
    if (j.consumerOnboardingComplete) return 'personal'
  } catch {
    /* sem onboarding: desconhecido */
  }
  return 'unknown'
}

/** Aviso da conta pessoal (vai no formulário e no erro do turno). */
export const AGY_PERSONAL_RISK =
  'Conta Google pessoal: o Google diz que usar o Antigravity CLI dentro de outro app "não é suportado" nos planos de consumidor e trata acesso por software de terceiros como violação dos termos, com risco de suspensão da conta Google. Ative só se aceitar o risco.'

/** Agy: fração restante → percentual usado; "weekly" → "semana". */
export function agyWindows(
  quota: { bucket: string; window?: string; remaining: number; resetTime?: string }[]
): EngineQuotaWindow[] {
  return quota.map((b, i) => {
    const t = b.resetTime ? Date.parse(b.resetTime) : NaN
    return {
      id: `${b.window ?? 'janela'}-${i}`,
      label: b.window === 'weekly' ? 'semana' : b.window === 'daily' ? 'dia' : b.bucket,
      usedPercent: Math.round((1 - b.remaining) * 1000) / 10,
      ...(Number.isFinite(t) ? { resetsAt: t } : {})
    }
  })
}
