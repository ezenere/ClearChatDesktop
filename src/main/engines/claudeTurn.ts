// Um turno do motor Claude Code (plano-assinaturas.md §2). Recebe a request que o ClearChat montou
// (formato Messages API — `buildRequest` de um provedor 'claude-code') e a traduz para o CLI:
//   - system → `--system-prompt-file`;
//   - histórico → sessão do Claude Code: RETOMADA (cursor válido: só chegaram mensagens do usuário
//     desde o último turno do motor — o cache continua) ou IMPORTADA (escrita a partir do
//     histórico canônico: outro provedor respondeu, edição, troca de ramo, compactação);
//   - a última mensagem (do usuário) → stdin;
//   - tools → ponte MCP (`mcp__clearchat__<tool>`), cada chamada no `runTool` do runner.
// O motor roda o loop do modelo; cada resposta do modelo (message_start … message_stop) vira uma
// mensagem do assistente no histórico do ClearChat (`onCommit`), e cada tool espera essa mensagem
// estar gravada antes de rodar (o Claude Code dispara a tool quando o bloco fecha, ainda no meio
// do stream — os cards e a ordem do histórico continuam os de sempre).
// Fila do ClearChat: no limite das tools (o mesmo ponto em que os outros provedores a recebem),
// as mensagens que chegaram durante o turno vão ao stdin; o CLI as toma antes da próxima chamada
// ao modelo (ou abre um turno seguinte com elas) e só então elas entram no histórico.
// Compactação no meio do turno: no mesmo limite (todas as tools da resposta com o resultado já no
// histórico), `cutAtBoundary` pode cortar o turno — o CLI morre antes da próxima chamada ao modelo
// e o runner compacta e continua com um turno novo (o histórico compactado, importado).
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { applyAnthropicEvent } from '../agent/adapters/anthropic'
import { markReasoning, newAccumulator, type StreamAccumulator } from '../agent/llm'
import { mcpBridge, type BridgeTool, type McpBridge } from './bridge'
import { ENGINE_CONTINUE_TEXT } from '@shared/modelNotices'
import {
  CLAUDE_TOOL_PREFIX,
  claudeArgs,
  claudeProjectsDir,
  claudeSessionLines,
  fromClaudeToolName,
  runClaude,
  stdinUserMessage,
  type ClaudeBlock,
  type ClaudeMessage,
  type ClaudeRateLimit,
  type ClaudeResult,
  type ClaudeStdin
} from './claudeCode'

export interface ClaudeTurnInput {
  bin: string
  env: Record<string, string>
  /** Pasta de trabalho do motor (do ClearChat; vazia). */
  cwd: string
  /** Versão do `claude` (vai no envelope da sessão importada). */
  version: string
  /** Body da request (Messages API): system, messages, tools, output_config. */
  body: Record<string, unknown>
  model: string
  effort?: string | null
  /** Sessão nativa a retomar (cursor válido); null = importar o histórico. */
  resume: string | null
  /** Chamada avulsa (compactação, título, juiz…): a sessão é apagada no fim. */
  ephemeral?: boolean
  /** Pastas da Read nativa (no lugar da `read_file`); ausente = sem tools nativas. */
  readDirs?: string[]
}

export interface ClaudeTurnDeps {
  signal: AbortSignal
  onDraft: (acc: StreamAccumulator) => void
  /** Uma resposta do modelo fechou: grava a mensagem do assistente (tool calls já sem o prefixo). */
  onCommit: (acc: StreamAccumulator, t0: number) => void
  /** Executa a tool do ClearChat (aprovação, cards) e grava o resultado no histórico. */
  runTool: (
    callId: string,
    name: string,
    args: string,
    signal: AbortSignal
  ) => Promise<CallToolResult>
  onRateLimit?: (r: ClaudeRateLimit) => void
  /**
   * Resultado de uma tool que o próprio motor rodou (a Read nativa) — vai ao histórico. `blocks` =
   * o conteúdo como veio (Messages API: texto, imagem, documento) para guardar a mídia como anexo.
   */
  onToolResult?: (
    callId: string,
    name: string,
    text: string,
    isError: boolean,
    blocks?: Record<string, unknown>[]
  ) => void
  bridge?: McpBridge
  /**
   * Fila do ClearChat no limite das tools: as mensagens que chegaram durante o turno (tiradas da
   * fila), já no formato da Messages API. Vão ao stdin do CLI.
   */
  takeQueued?: () => EngineQueued[]
  /** O CLI tomou a mensagem (vai na próxima chamada ao modelo): grava no histórico. */
  onQueuedTaken?: (id: string) => void
  /** Mensagens entregues ao CLI que ele não tomou (erro, cancelamento, recusa): voltam à fila. */
  onQueuedReturned?: (ids: string[]) => void
  /**
   * Limite de passo (todas as tools da última resposta com o resultado já no histórico, antes da
   * próxima chamada ao modelo): true = encerra o turno do CLI aqui (compactação pendente) — o
   * resultado da tool não volta a ele e o turno devolve 'yielded'. Chamada de forma síncrona.
   */
  cutAtBoundary?: () => boolean
}

/** Mensagem da fila do ClearChat a entregar no meio do turno. */
export interface EngineQueued {
  id: string
  content: ClaudeBlock[]
}

/**
 * Espera pelo 'queued' do CLI antes de devolver o resultado da tool (assim a mensagem já está na
 * fila dele quando ele decide a próxima chamada ao modelo). Sem o aviso, segue depois disso.
 */
const QUEUED_ACK_MS = 1500

/**
 * Corte no limite de passo: a chamada da ponte segura o resultado até o CLI morrer (a conexão cai)
 * — ele nunca o vê nem começa outra chamada ao modelo. Teto da espera.
 */
const CUT_WAIT_MS = 5000

export type ClaudeTurnResult =
  | { kind: 'final'; text: string; sessionId: string }
  | { kind: 'error'; error: string }
  | { kind: 'aborted'; partial: string }
  /**
   * Cortado no limite de passo (`cutAtBoundary`): o histórico do ClearChat está consistente (cada
   * tool call com o resultado); a sessão nativa (`sessionId`) ficou sem eles e não serve mais.
   */
  | { kind: 'yielded'; sessionId: string }

const textOf = (blocks: unknown): string =>
  Array.isArray(blocks)
    ? blocks
        .map((b) =>
          b && typeof b === 'object' && (b as { type?: string }).type === 'text'
            ? String((b as { text?: unknown }).text ?? '')
            : ''
        )
        .filter(Boolean)
        .join('\n\n')
    : typeof blocks === 'string'
      ? blocks
      : ''

/**
 * Última mensagem (Messages API) com resultados de tool → `results` (vão para a sessão importada,
 * logo depois das chamadas) e `input` (o stdin: o que é do usuário — numa troca de modelo no meio do
 * turno, o aviso da 1.23.0, que vem como texto do usuário depois dos `tool_result`). Só resultados
 * ("Tentar de novo" depois de um erro entre chamadas) → `ENGINE_CONTINUE_TEXT`. null = sem
 * resultados (tudo vai pelo stdin, como antes).
 */
export function engineTail(
  input: ClaudeBlock[]
): { results: ClaudeBlock[]; input: ClaudeBlock[] } | null {
  const results = input.filter((b) => b.type === 'tool_result')
  if (!results.length) return null
  const rest = input.filter((b) => b.type !== 'tool_result')
  return { results, input: rest.length ? rest : [{ type: 'text', text: ENGINE_CONTINUE_TEXT }] }
}

/** Tools da request (formato Messages API) → tools da ponte (nome do ClearChat). */
export function bridgeToolsFrom(body: Record<string, unknown>): BridgeTool[] {
  const tools = Array.isArray(body.tools) ? (body.tools as Record<string, unknown>[]) : []
  return tools
    .filter(
      (t) => typeof t.name === 'string' && t.input_schema && typeof t.input_schema === 'object'
    )
    .map((t) => ({
      name: t.name as string,
      description: typeof t.description === 'string' ? t.description : '',
      inputSchema: t.input_schema as Record<string, unknown>
    }))
}

/** Espera de cada tool call pela gravação da mensagem que a contém. */
class CommitGate {
  readonly #done = new Set<string>()
  readonly #waiting = new Map<string, (ok: boolean) => void>()
  commit(ids: string[]): void {
    for (const id of ids) {
      this.#done.add(id)
      this.#waiting.get(id)?.(true)
      this.#waiting.delete(id)
    }
  }
  wait(id: string): Promise<boolean> {
    if (this.#done.has(id)) return Promise.resolve(true)
    return new Promise((r) => this.#waiting.set(id, r))
  }
  /** Fim do turno: quem ainda esperava desiste. */
  close(): void {
    for (const r of this.#waiting.values()) r(false)
    this.#waiting.clear()
  }
}

/** Até a conexão da chamada à ponte cair (o CLI morreu) — no máximo `CUT_WAIT_MS`. */
function untilGone(sig: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (sig.aborted) return resolve()
    const timer = setTimeout(resolve, CUT_WAIT_MS)
    timer.unref?.()
    sig.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true }
    )
  })
}

/** Sessões nativas de turnos em andamento neste processo (a varredura de órfãs nunca as apaga). */
const activeNative = new Set<string>()
export const activeClaudeSessions = (): ReadonlySet<string> => activeNative

export async function runClaudeTurn(
  i: ClaudeTurnInput,
  d: ClaudeTurnDeps
): Promise<ClaudeTurnResult> {
  const messages = (Array.isArray(i.body.messages) ? i.body.messages : []) as ClaudeMessage[]
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'user')
    return {
      kind: 'error',
      error: 'Nada para enviar ao Claude Code (a conversa não termina com uma mensagem sua).'
    }

  mkdirSync(i.cwd, { recursive: true })
  const promptDir = join(i.cwd, '.prompts')
  mkdirSync(promptDir, { recursive: true })
  const promptFile = join(promptDir, `${randomUUID()}.txt`)
  writeFileSync(promptFile, textOf(i.body.system), { mode: 0o600 })

  let resume = i.resume
  let sessionId: string | null = null
  let input = last.content
  if (!resume) {
    const id = randomUUID()
    const history = messages.slice(0, -1)
    // resultados de tool na última mensagem (o pedido de resumo da compactação no meio do turno, uma
    // mensagem depois de parar com tools em andamento, a troca para o Claude Code ENTRE uma chamada e
    // outra, "Tentar de novo" depois de um erro entre chamadas): SEMPRE na sessão importada, logo
    // depois das chamadas — o stdin leva só o que é do usuário. Antes, uma última mensagem só com
    // resultados ia inteira pelo stdin: o CLI fechava os tool_use sem resultado da sessão com
    // "[Tool call interrupted…]" e os nossos viravam uma mensagem órfã (2026-12-07)
    const tail = engineTail(input)
    if (tail) {
      history.push({ role: 'user', content: tail.results })
      input = tail.input
    }
    if (history.length) {
      const dir = claudeProjectsDir(i.cwd, i.env)
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, `${id}.jsonl`),
        claudeSessionLines({ sessionId: id, cwd: i.cwd, version: i.version, messages: history }),
        { mode: 0o600 }
      )
      resume = id
    } else sessionId = id
  }

  const gate = new CommitGate()
  const stdin: ClaudeStdin = {}
  /** Tool calls da ponte da última resposta ainda sem resultado (a fila vai quando zera). */
  const toolsLeft = new Set<string>()
  /** Mensagens da fila entregues ao CLI: id → estado. */
  const forwarded = new Map<string, 'sent' | 'queued' | 'taken' | 'done' | 'returned'>()
  const acks = new Map<string, () => void>()
  /** O CLI emite `command_lifecycle` (sem isso, a mensagem entra no histórico no message_start). */
  let lifecycle = false
  /** Entre turnos do CLI (depois de um `result` com mensagem nossa ainda na fila dele). */
  let between = false
  /** Tool calls NATIVAS da última resposta ainda sem resultado no histórico (o limite espera). */
  const nativeLeft = new Set<string>()
  /** Corte no limite de passo: o processo morre e o que ele ainda mandar é ignorado. */
  const cutCtl = new AbortController()
  let cut = false
  /** Limite de passo: corta aqui se o runner pedir (compactação pendente). */
  const boundary = (): boolean => {
    if (cut || d.signal.aborted || toolsLeft.size || nativeLeft.size) return false
    if (!d.cutAtBoundary?.()) return false
    cut = true
    cutCtl.abort()
    return true
  }
  const open = (): string[] =>
    [...forwarded].filter(([, st]) => st === 'sent' || st === 'queued').map(([id]) => id)
  const take = (id: string): void => {
    const st = forwarded.get(id)
    if (st !== 'sent' && st !== 'queued') return
    forwarded.set(id, 'taken')
    acks.get(id)?.()
    acks.delete(id)
    d.onQueuedTaken?.(id)
  }
  const giveBack = (ids: string[]): void => {
    const back = ids.filter((id) => {
      const st = forwarded.get(id)
      return st === 'sent' || st === 'queued'
    })
    if (!back.length) return
    for (const id of back) {
      forwarded.set(id, 'returned')
      acks.get(id)?.()
      acks.delete(id)
    }
    d.onQueuedReturned?.(back)
  }
  const forwardQueue = async (): Promise<void> => {
    if (!d.takeQueued || !stdin.write || d.signal.aborted) return
    const items = d.takeQueued()
    if (!items.length) return
    const waits: Promise<void>[] = []
    for (const it of items) {
      forwarded.set(it.id, 'sent')
      if (!stdin.write(stdinUserMessage(it.content, it.id))) {
        giveBack([it.id])
        continue
      }
      waits.push(new Promise<void>((r) => acks.set(it.id, r)))
    }
    if (!waits.length) return
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.all(waits),
      new Promise<void>((r) => {
        timer = setTimeout(r, QUEUED_ACK_MS)
      })
    ])
    clearTimeout(timer)
  }
  let chain: Promise<unknown> = Promise.resolve()
  const tools = bridgeToolsFrom(i.body)
  const bridge = d.bridge ?? mcpBridge
  const reg = tools.length
    ? await bridge.register({
        tools: () => tools,
        call: async (c, sig) => {
          const id = String(c.meta['claudecode/toolUseId'] ?? '')
          const signal = AbortSignal.any([sig, d.signal])
          if (!id || !(await gate.wait(id)) || signal.aborted)
            return {
              content: [{ type: 'text', text: 'Erro: chamada cancelada (o turno terminou).' }],
              isError: true
            }
          // uma de cada vez, na ordem (como no runner)
          const run = chain.then(() =>
            d.runTool(id, fromClaudeToolName(c.name), JSON.stringify(c.args), signal)
          )
          chain = run.catch(() => undefined)
          let ok = false
          try {
            const out = await run
            ok = true
            return out
          } finally {
            // a última tool da resposta terminou (resultado já no histórico): limite de passo —
            // corta o turno aqui (compactação pendente: o resultado só volta depois que o CLI
            // morreu) ou a fila do ClearChat vai junto com o resultado
            toolsLeft.delete(id)
            if (!toolsLeft.size) {
              if (ok && boundary()) await untilGone(sig)
              else await forwardQueue().catch(() => undefined)
            }
          }
        }
      })
    : null

  let acc: StreamAccumulator | null = null
  let t0 = Date.now()
  let lastText = ''
  /** Tool calls de tools NATIVAS do Claude Code (o Read): id → nome (registradas ao abrir o bloco). */
  const builtin = new Map<string, string>()
  /** Ids de todas as chamadas a tools nativas (o `builtin` esvazia quando o resultado chega). */
  const nativeIds = new Set<string>()
  /** Ids já gravados no histórico (mensagem do assistente commitada). */
  const committed = new Set<string>()
  /** Resultados de tools nativas que chegaram antes da mensagem que as chamou ser gravada. */
  const early = new Map<
    string,
    { name: string; text: string; isError: boolean; blocks?: Record<string, unknown>[] }
  >()
  // turno em andamento: a varredura de sessões órfãs (janitor) não toca nesta sessão nativa
  const activeId = resume ?? sessionId
  if (activeId) activeNative.add(activeId)
  try {
    const r = await runClaude(
      {
        bin: i.bin,
        args: claudeArgs({
          model: i.model,
          effort: i.effort,
          systemPromptFile: promptFile,
          resume,
          sessionId,
          mcp: reg ? { url: reg.url, headers: reg.headers } : null,
          read: i.readDirs?.length
            ? { projectsDir: claudeProjectsDir(i.cwd, i.env), dirs: i.readDirs }
            : null
        }),
        env: i.env,
        cwd: i.cwd
      },
      [stdinUserMessage(input)],
      {
        onStreamEvent: (ev) => {
          if (cut) return
          if (ev.type === 'message_start') {
            // CLI sem `command_lifecycle`: o que foi entregue entra nesta chamada (ou já entrou)
            if (!lifecycle) for (const id of open()) take(id)
            between = false
            acc = newAccumulator()
            t0 = Date.now()
          }
          if (!acc) return
          const block =
            ev.type === 'content_block_start'
              ? ((ev.content_block ?? {}) as { type?: string; id?: string; name?: string })
              : null
          // tool NATIVA do CLI (o Read): pelo nome cru do bloco, que a ponte prefixa
          if (
            block?.type === 'tool_use' &&
            block.id &&
            block.name &&
            !block.name.startsWith(CLAUDE_TOOL_PREFIX)
          ) {
            builtin.set(block.id, block.name)
            nativeIds.add(block.id)
          }
          applyAnthropicEvent(acc, ev)
          // a tool da ponte perde o prefixo assim que o bloco abre (uma vez só — uma tool do app
          // pode começar com o mesmo prefixo): o rascunho (e o stream ao vivo, §11) e a mensagem
          // gravada levam o nome do app
          if (block?.type === 'tool_use') {
            const t = acc.toolCalls.at(-1)
            if (t) t.name = fromClaudeToolName(t.name)
          }
          markReasoning(acc, Date.now())
          if (ev.type === 'message_stop') {
            const a = acc
            acc = null
            a.completed = true
            if (a.content) lastText = a.content
            d.onCommit(a, t0)
            const ids = a.toolCalls.filter(Boolean).map((t) => t.id)
            for (const id of ids) committed.add(id)
            toolsLeft.clear()
            nativeLeft.clear()
            for (const id of ids)
              if (!nativeIds.has(id)) toolsLeft.add(id)
              else if (!early.has(id)) nativeLeft.add(id)
            gate.commit(ids)
            // resultados de tools nativas que chegaram antes (o Claude Code roda a tool no meio
            // do stream): entram agora, depois da mensagem que as chamou
            for (const id of ids) {
              const r = early.get(id)
              if (!r) continue
              early.delete(id)
              d.onToolResult?.(id, r.name, r.text, r.isError, r.blocks)
            }
            // só tools nativas, todas já com resultado: o limite de passo é agora
            if (ids.length) boundary()
          } else d.onDraft(acc)
        },
        onRateLimit: d.onRateLimit,
        onCommandLifecycle: (id, state) => {
          const st = forwarded.get(id)
          if (!st || cut) return
          lifecycle = true
          if (state === 'queued') {
            if (st === 'sent') forwarded.set(id, 'queued')
            acks.get(id)?.()
            acks.delete(id)
          } else if (state === 'started') take(id)
          else if (state === 'completed') {
            take(id)
            forwarded.set(id, 'done')
          } else if (state === 'cancelled' || state === 'discarded' || state === 'refused') {
            giveBack([id])
            // esperando o turno seguinte só por ela: não vem mais
            if (between && !open().length) stdin.end?.()
          }
        },
        onResult: (res: ClaudeResult) => {
          if (cut) return 'stop'
          const left = open()
          if (!left.length) return 'close'
          // erro/cancelamento: o que ele não tomou volta à fila do ClearChat (e não roda mais lá)
          if (!res.ok || d.signal.aborted) {
            giveBack(left)
            return 'stop'
          }
          between = true
          return 'wait'
        },
        onUserMessage: (msg) => {
          if (cut) return
          const blocks = Array.isArray(msg.content)
            ? (msg.content as Record<string, unknown>[])
            : []
          let landed = false
          for (const b of blocks) {
            const id = typeof b.tool_use_id === 'string' ? b.tool_use_id : ''
            const name = builtin.get(id)
            if (b.type !== 'tool_result' || !name) continue
            builtin.delete(id)
            const text = builtinResultText(name, b)
            const blocks = Array.isArray(b.content)
              ? (b.content as Record<string, unknown>[])
              : undefined
            if (committed.has(id)) {
              d.onToolResult?.(id, name, text, b.is_error === true, blocks)
              landed = nativeLeft.delete(id) || landed
            } else early.set(id, { name, text, isError: b.is_error === true, blocks })
          }
          // a última tool (nativa) da resposta terminou: limite de passo — o CLI já segue para a
          // próxima chamada (não dá para segurá-lo), então o corte, se houver, é imediato
          if (landed) boundary()
        }
      },
      AbortSignal.any([d.signal, cutCtl.signal]),
      stdin
    )
    // cortado no limite de passo (Parar/⚡ ao mesmo tempo vence: 'aborted')
    if (cut && !d.signal.aborted) return { kind: 'yielded', sessionId: resume ?? sessionId ?? '' }
    if (r.aborted || d.signal.aborted)
      return { kind: 'aborted', partial: (acc as StreamAccumulator | null)?.content ?? '' }
    if (!r.ok) return { kind: 'error', error: friendlyError(r.error ?? 'erro desconhecido') }
    return {
      kind: 'final',
      text: lastText || r.text || '',
      sessionId: r.sessionId ?? resume ?? sessionId ?? ''
    }
  } finally {
    // entregue e não tomado (processo morto, cancelado, saiu antes): volta à fila do ClearChat
    giveBack(open())
    gate.close()
    reg?.dispose()
    rmSync(promptFile, { force: true })
    const id = resume ?? sessionId
    if (id) activeNative.delete(id)
    if (i.ephemeral && id)
      rmSync(join(claudeProjectsDir(i.cwd, i.env), `${id}.jsonl`), { force: true })
  }
}

/**
 * Resultado de uma tool nativa do Claude Code para o histórico do ClearChat: o texto como veio; um
 * PDF/imagem lido pelo Read vira nota (o arquivo já está no resultado da tool do ClearChat que o
 * devolveu — outros provedores o recebem por lá).
 */
export function builtinResultText(name: string, b: Record<string, unknown>): string {
  const c = b.content
  if (typeof c === 'string') return c.slice(0, 20_000)
  const parts = Array.isArray(c) ? (c as Record<string, unknown>[]) : []
  const out: string[] = []
  for (const p of parts) {
    if (p.type === 'text' && typeof p.text === 'string') out.push(p.text)
    else if (p.type === 'document' || p.type === 'image')
      out.push(
        `[${p.type === 'document' ? 'documento' : 'imagem'} aberto pelo ${name} do Claude Code — o arquivo é o do resultado da ferramenta anterior]`
      )
  }
  return out.join('\n').slice(0, 20_000) || `[${name} do Claude Code: sem saída de texto]`
}

/** Mensagens do Claude Code → texto para o chat. */
export function friendlyError(e: string): string {
  if (/usage limit|rate limit|limit reached/i.test(e))
    return `Limite da assinatura Claude atingido: ${e}`
  if (/not logged in|please run \/login|invalid api key|authentication/i.test(e))
    return `O Claude Code não está logado neste computador — rode \`claude\` no terminal e faça o login. (${e})`
  return `Claude Code: ${e}`
}
