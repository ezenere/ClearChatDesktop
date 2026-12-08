// check_subagents (pedido do usuário 2026-12-07): por padrão só os subagentes ATIVOS — os que ainda
// trabalham ou esperam alguém; um resultado não entregue chega como mensagem logo depois da própria
// chamada, então não precisa aparecer — e, em cada um, as últimas ações (tool + o argumento que diz o
// que ela faz) em vez de "resultado de tool (N caracteres)". `all: true` lista todos. Puro: o main
// usa (src/main/agent/runner.ts → runCheckSubagents) e o celular pode vendorar.
import type { SessionStatus } from './types'

/** Estados de um subagente que ainda está trabalhando ou esperando (aprovação, resposta, rede, filhos). */
export const ACTIVE_SUBAGENT_STATUS: ReadonlySet<SessionStatus> = new Set<SessionStatus>([
  'running',
  'awaiting_approval',
  'awaiting_input',
  'awaiting_retry',
  'waiting'
])

/** Ativo = rodando agora (`running`, mesmo que o status gravado ainda não tenha mudado) ou esperando. */
export const isActiveSubagent = (status: SessionStatus, running: boolean): boolean =>
  running || ACTIVE_SUBAGENT_STATUS.has(status)

/** Argumentos que dizem o que a chamada faz, na ordem de preferência. */
const KEY_ARGS = [
  'command',
  'path',
  'file_path',
  'pattern',
  'glob',
  'query',
  'url',
  'title',
  'task',
  'message',
  'name',
  'names',
  'id',
  'ids'
]

const ARG_MAX = 70
const TEXT_MAX = 90

const oneLine = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** `shell "npm run test:unit"` — a tool e o argumento principal (cortado); sem argumento útil, só o nome. */
export function actionSummary(name: string, rawArgs: string | undefined): string {
  let args: unknown = null
  try {
    args = rawArgs ? JSON.parse(rawArgs) : null
  } catch {
    /* argumentos que não são JSON: só o nome */
  }
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const o = args as Record<string, unknown>
    for (const k of KEY_ARGS) {
      const v = o[k]
      if (typeof v === 'string' && v.trim()) return `${name} "${oneLine(v, ARG_MAX)}"`
      if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string'))
        return `${name} "${oneLine(v.join(', '), ARG_MAX)}"`
    }
  }
  return name
}

/** O mínimo de uma mensagem gravada que `recentActions` lê (StoredMessage satisfaz). */
export interface ActionSource {
  message: {
    role: string
    content?: unknown
    tool_calls?: { function: { name: string; arguments?: string } }[]
  }
  meta: { kind?: string; error?: string }
}

const textOf = (c: unknown): string => {
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c
    .map((p) => (p && typeof p === 'object' && typeof p.text === 'string' ? p.text : ''))
    .join(' ')
}

/**
 * Últimas `max` ações da sessão, da mais antiga para a mais nova: cada tool chamada (`actionSummary`),
 * o texto de uma resposta (`texto "…"`) e um erro do turno (`erro: …`). Vazia = ainda sem nada.
 */
export function recentActions(msgs: readonly ActionSource[], max = 4): string[] {
  const out: string[] = []
  for (let i = msgs.length - 1; i >= 0 && out.length < max; i--) {
    const m = msgs[i]
    if (m.meta.kind === 'error') {
      out.push(`erro: ${oneLine(m.meta.error ?? textOf(m.message.content), TEXT_MAX)}`)
      continue
    }
    if (m.message.role !== 'assistant') continue
    const calls = m.message.tool_calls ?? []
    for (let j = calls.length - 1; j >= 0 && out.length < max; j--)
      out.push(actionSummary(calls[j].function.name, calls[j].function.arguments))
    const text = textOf(m.message.content).trim()
    if (text && out.length < max) out.push(`texto "${oneLine(text, TEXT_MAX)}"`)
  }
  return out.reverse()
}
