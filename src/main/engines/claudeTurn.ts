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
import { mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { applyAnthropicEvent } from '../agent/adapters/anthropic'
import { markReasoning, newAccumulator, type StreamAccumulator } from '../agent/llm'
import { mcpBridge, type BridgeTool, type McpBridge } from './bridge'
import {
  claudeArgs,
  claudeProjectsDir,
  claudeSessionLines,
  fromClaudeToolName,
  runClaude,
  stdinUserMessage,
  type ClaudeMessage,
  type ClaudeRateLimit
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
  bridge?: McpBridge
}

export type ClaudeTurnResult =
  | { kind: 'final'; text: string; sessionId: string }
  | { kind: 'error'; error: string }
  | { kind: 'aborted'; partial: string }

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
  if (!resume) {
    const id = randomUUID()
    const history = messages.slice(0, -1)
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
          return run
        }
      })
    : null

  let acc: StreamAccumulator | null = null
  let t0 = Date.now()
  let lastText = ''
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
          mcp: reg ? { url: reg.url, headers: reg.headers } : null
        }),
        env: i.env,
        cwd: i.cwd
      },
      [stdinUserMessage(last.content)],
      {
        onStreamEvent: (ev) => {
          if (ev.type === 'message_start') {
            acc = newAccumulator()
            t0 = Date.now()
          }
          if (!acc) return
          applyAnthropicEvent(acc, ev)
          markReasoning(acc, Date.now())
          if (ev.type === 'message_stop') {
            const a = acc
            acc = null
            a.completed = true
            for (const t of a.toolCalls) if (t) t.name = fromClaudeToolName(t.name)
            if (a.content) lastText = a.content
            d.onCommit(a, t0)
            gate.commit(a.toolCalls.filter(Boolean).map((t) => t.id))
          } else d.onDraft(acc)
        },
        onRateLimit: d.onRateLimit
      },
      d.signal
    )
    if (r.aborted || d.signal.aborted)
      return { kind: 'aborted', partial: (acc as StreamAccumulator | null)?.content ?? '' }
    if (!r.ok) return { kind: 'error', error: friendlyError(r.error ?? 'erro desconhecido') }
    return {
      kind: 'final',
      text: lastText || r.text || '',
      sessionId: r.sessionId ?? resume ?? sessionId ?? ''
    }
  } finally {
    gate.close()
    reg?.dispose()
    rmSync(promptFile, { force: true })
    const id = resume ?? sessionId
    if (i.ephemeral && id)
      rmSync(join(claudeProjectsDir(i.cwd, i.env), `${id}.jsonl`), { force: true })
  }
}

/** Mensagens do Claude Code → texto para o chat. */
export function friendlyError(e: string): string {
  if (/usage limit|rate limit|limit reached/i.test(e))
    return `Limite da assinatura Claude atingido: ${e}`
  if (/not logged in|please run \/login|invalid api key|authentication/i.test(e))
    return `O Claude Code não está logado neste computador — rode \`claude\` no terminal e faça o login. (${e})`
  return `Claude Code: ${e}`
}
