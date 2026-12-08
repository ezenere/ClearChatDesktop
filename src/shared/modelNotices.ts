// Avisos derivados da 1.23.0 (protocolo §4.3.8 — pedido do usuário 2026-12-07: "coloque também uma
// mensagem no contexto falando para qual modelo/provedor foi trocado … O mesmo quando o modelo falha
// por crédito"). Como o aviso de interrupção (@shared/interrupted), existem SÓ na cópia enviada ao
// modelo — o conteúdo gravado não muda — e vão como TEXTO numa mensagem do usuário (role `system`
// no meio da conversa não é aceito por vários provedores, ex.: Anthropic):
//   - troca de modelo: `[Troca de modelo: agora responde … pelo provedor "…"; antes era …]` em cada
//     ponto de troca (o mesmo do separador "Agora: …" — `modelSwitchIds`) e na chamada em curso,
//     logo antes da resposta do modelo novo (começo da mensagem do usuário anterior; numa troca no
//     meio do turno, uma mensagem do usuário NOVA logo depois dos resultados de tool — nunca dentro
//     deles: texto dentro de uma saída de tool pode ser imitado pelo que a tool leu);
//   - falha do provedor: `[Sem crédito no provedor …]` / `[Limite de uso atingido no provedor …]` no
//     começo da 1ª mensagem do usuário depois de cada mensagem de erro com `meta.failure`.
// Ordem na mesma mensagem: falhas, interrupção, troca, notas da chamada de voz, conteúdo (o arquivo
// selecionado continua no fim). PURO: o main (`sentMessages`) e o celular (vendorado) usam o mesmo.
// Ver SPEC.md → "Runner → Avisos de troca de modelo e de falha do provedor".
import type { ContentPart, MessageMeta, ProviderFailure, StoredMessage } from './types'
import { isDisplayOnly } from './context'
import { isEmptyInterrupted } from './interrupted'
import { modelSwitchIds, sameModelPair, type ModelPair } from './models'
import { hostZone, zonedParts } from './providerFailure'

type Msg = Pick<StoredMessage, 'id' | 'message' | 'meta'>

// ---------------- textos ----------------

/** `<modelo>` dos avisos: `modelName (model)` quando há nome diferente do id, senão só o id. */
export function modelRefText(model: string | null | undefined, name?: string | null): string {
  const id = (model ?? '').trim()
  const n = (name ?? '').trim()
  if (n && n !== id) return id ? `${n} (${id})` : n
  return id
}

const viaProvider = (p: string | null | undefined): string =>
  p?.trim() ? ` pelo provedor "${p.trim()}"` : ''

/**
 * Texto EXATO do aviso de troca (§4.3.8). Sem `providerName` de um lado, a parte `pelo provedor "…"`
 * dele sai. `requested` = o id PEDIDO de uma resposta gravada (o host lembra; o `model` gravado é o
 * que o provedor respondeu — `haiku` → `claude-haiku-…` —, e o id que se usa para escolher é o pedido).
 */
export function modelSwitchNotice(
  prev: ModelPair,
  next: ModelPair,
  requested: RequestedId = () => undefined,
  /** `next` é a chamada em curso: o `model` dela já é o id pedido. */
  nextIsCall = false
): string {
  const ref = (p: ModelPair, call = false): string =>
    modelRefText((call ? undefined : requested(p)) ?? p.model, p.modelName)
  return `[Troca de modelo: agora responde ${ref(next, nextIsCall)}${viaProvider(next.providerName)}; antes era ${ref(prev)}${viaProvider(prev.providerName)}.]`
}

/** O id pedido de uma resposta gravada (memória do host); undefined = o `model` gravado. */
export type RequestedId = (pair: ModelPair) => string | undefined

/**
 * Texto que retoma um turno do motor de assinatura cuja request termina em resultados de tool
 * ("Tentar de novo" depois de um erro entre chamadas): o CLI só roda com uma mensagem do usuário. É
 * o texto que o próprio Claude Code 2.1.337 usa ao retomar um turno cortado
 * (`CLAUDE_CODE_RESUME_PROMPT`, padrão lido do binário). Numa troca de modelo no meio do turno a
 * mensagem do aviso (`withModelSwitchNotices`) já é a mensagem do usuário que retoma.
 */
export const ENGINE_CONTINUE_TEXT = 'Continue from where you left off.'

/** "21:50 de 07/12/2026 (America/Sao_Paulo)" — a hora no fuso do host. */
export function formatResetAt(at: number, timeZone = hostZone()): string {
  let tz = timeZone
  let p
  try {
    p = zonedParts(at, tz)
  } catch {
    tz = 'UTC'
    p = zonedParts(at, tz)
  }
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${two(p.hour)}:${two(p.minute)} de ${two(p.day)}/${two(p.month)}/${p.year} (${tz})`
}

/**
 * Texto EXATO do aviso de falha (§4.3.8) da mensagem de erro com `failure`; null = sem `failure`.
 * Sem `providerName` (outro escritor), a parte ` no provedor "…"` sai; sem `model`, "a chamada falhou".
 */
export function failureNoticeText(
  meta: Pick<MessageMeta, 'failure' | 'model' | 'modelName' | 'providerName'> | null | undefined,
  timeZone?: string
): string | null {
  const f = meta?.failure
  if (!f || (f.kind !== 'credit' && f.kind !== 'limit')) return null
  const provider = meta.providerName?.trim() ? ` no provedor "${meta.providerName.trim()}"` : ''
  const model = modelRefText(meta.model, meta.modelName)
  const call = model ? `a chamada a ${model} falhou` : 'a chamada falhou'
  if (f.kind === 'credit') return `[Sem crédito${provider}: ${call}.]`
  const window = f.window?.trim() ? ` (janela de ${f.window.trim()})` : ''
  const back =
    typeof f.resetsAt === 'number' && Number.isFinite(f.resetsAt)
      ? `; o limite volta às ${formatResetAt(f.resetsAt, timeZone)}`
      : ''
  return `[Limite de uso atingido${provider}${window}: ${call}${back}.]`
}

/** A frase para a tela e para o resultado do `delegate_task`: o aviso sem os colchetes. */
export function failurePhrase(
  meta: Pick<MessageMeta, 'failure' | 'model' | 'modelName' | 'providerName'> | null | undefined,
  timeZone?: string
): string | null {
  const t = failureNoticeText(meta, timeZone)
  return t ? t.slice(1, -1) : null
}

// ---------------- onde vão ----------------

/** Mensagem que vai à API (fora as só de exibição e o marcador/resposta vazia da interrupção). */
const isSent = (m: Msg): boolean => !isDisplayOnly(m.meta) && !isEmptyInterrupted(m)

/**
 * O lugar do aviso de troca de uma resposta em `i` (ou da chamada em curso, `i` = fim): a mensagem
 * enviada imediatamente antes dela — do usuário (o aviso no começo dela) ou o último resultado de
 * tool (o aviso numa mensagem do usuário NOVA logo depois dos resultados). Outra resposta logo
 * antes: sem lugar.
 */
function switchSlot(
  path: readonly StoredMessage[],
  i: number
): { at: 'start'; msg: StoredMessage } | { at: 'after-tools'; msg: StoredMessage } | null {
  for (let j = i - 1; j >= 0; j--) {
    const m = path[j]
    if (!isSent(m)) continue
    if (m.message.role === 'user') return { at: 'start', msg: m }
    if (m.message.role === 'tool') return { at: 'after-tools', msg: m }
    return null
  }
  return null
}

/** Sufixo do id da mensagem do aviso depois dos resultados de tool (só na cópia). */
export const SWITCH_MESSAGE_SUFFIX = ':troca-de-modelo'

/**
 * A mensagem do usuário (só na cópia, `synthetic`) com o aviso de troca no meio do turno, logo depois
 * do último resultado de tool `tool`. Id derivado do resultado: o mesmo antes (chamada em curso) e
 * depois de a resposta ser gravada — o prefixo do cache não muda. Nos conversores ela vira texto do
 * usuário depois dos resultados: Anthropic = bloco de texto depois dos `tool_result` na mesma
 * mensagem; Chat Completions = mensagem `user` depois das `tool`; Responses = mensagem do usuário
 * depois dos `function_call_output`; motores de assinatura = a mensagem nova do turno.
 */
export function switchMessage(tool: StoredMessage, text: string): StoredMessage {
  return {
    id: `${tool.id}${SWITCH_MESSAGE_SUFFIX}`,
    sessionId: tool.sessionId,
    seq: tool.seq,
    message: { role: 'user', content: text },
    meta: { synthetic: true },
    createdAt: tool.createdAt
  }
}

/** Mesma comparação do separador (`modelSwitchIds`): a resposta comparável mais recente do caminho. */
function lastComparable(path: readonly Msg[]): Msg | null {
  for (let i = path.length - 1; i >= 0; i--) if (comparableReply(path[i])) return path[i]
  return null
}

/** Espelho de `comparable` em @shared/models (resposta da conversa que diz quem respondeu). */
function comparableReply(m: Msg): boolean {
  const a = m.message
  if (a.role !== 'assistant' || !m.meta?.model) return false
  if (isDisplayOnly(m.meta) || m.meta.synthetic) return false
  if (m.meta.kind === 'compaction' || m.meta.kind === 'interrupt-notice') return false
  const c: unknown = a.content
  const text = typeof c === 'string' ? !!c.trim() : Array.isArray(c) && c.length > 0
  return text || !!a.tool_calls?.length
}

const tokens = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[-/.:_@\s]+/)
    .filter(Boolean)

/**
 * A chamada em curso é do mesmo par da resposta anterior? Nomes quando os dois têm; senão o id
 * PEDIDO da anterior (o host lembra — `requested`) contra o pedido agora; sem ele, o id gravado
 * (o respondido) contra o pedido, aceitando o pedido como trecho do respondido (apelido/snapshot:
 * `opus` → `claude-opus-5-5`, `gpt-4o` → `gpt-4o-2024-08-06`). Provedor só quando os dois têm.
 */
export function sameCallPair(
  prev: ModelPair,
  current: ModelPair,
  requested?: RequestedId
): boolean {
  if (prev.providerName && current.providerName && prev.providerName !== current.providerName)
    return false
  if (prev.modelName && current.modelName) return prev.modelName === current.modelName
  const asked = requested?.(prev)
  if (asked) return asked === current.model
  if (sameModelPair(prev, current)) return true
  const a = tokens(prev.model ?? '')
  const b = tokens(current.model ?? '')
  if (!b.length || b.length > a.length) return false
  for (let i = 0; i + b.length <= a.length; i++) if (b.every((t, k) => a[i + k] === t)) return true
  return false
}

/**
 * Lugar de um aviso de troca: no começo da mensagem do usuário `id`; ou, depois do resultado de tool
 * `tool`, numa mensagem nova inserida antes da resposta `before` (null = no fim: a chamada em curso).
 */
export type SwitchTarget =
  | { at: 'start'; text: string }
  | { at: 'after-tools'; text: string; tool: StoredMessage; before: string | null }

export interface SwitchNoticeOptions {
  /** O par da chamada em curso (o id PEDIDO); ausente = sem aviso da chamada em curso. */
  current?: ModelPair | null
  /** O id pedido de uma resposta gravada (memória do host). */
  requested?: RequestedId
}

/**
 * Onde vai cada aviso de troca (id da mensagem → texto e lugar). `path` = o caminho inteiro da
 * sessão (compactadas e só de exibição inclusive — a comparação é a do separador); só valem os
 * lugares que ainda vão na request (quem aplica filtra pela cópia). Troca antes da fronteira de
 * compactação: o lugar ficou antes dela → nada.
 */
export function modelSwitchTargets(
  path: readonly StoredMessage[],
  opts: SwitchNoticeOptions = {}
): Map<string, SwitchTarget> {
  const out = new Map<string, SwitchTarget>()
  const put = (slot: ReturnType<typeof switchSlot>, text: string, before: string | null): void => {
    if (!slot || out.has(slot.msg.id)) return
    out.set(
      slot.msg.id,
      slot.at === 'start'
        ? { at: 'start', text }
        : { at: 'after-tools', text, tool: slot.msg, before }
    )
  }
  const switches = modelSwitchIds(path)
  let prev: Msg | null = null
  path.forEach((m, i) => {
    if (!comparableReply(m)) return
    if (prev && switches.has(m.id))
      put(switchSlot(path, i), modelSwitchNotice(prev.meta, m.meta, opts.requested), m.id)
    prev = m
  })
  const cur = opts.current
  if (cur?.model) {
    const last = lastComparable(path)
    if (last && !sameCallPair(last.meta, cur, opts.requested))
      put(
        switchSlot(path, path.length),
        modelSwitchNotice(last.meta, cur, opts.requested, true),
        null
      )
  }
  return out
}

/**
 * Onde vão os avisos de falha (id da 1ª mensagem do usuário depois de cada erro com `failure` →
 * textos, na ordem). A fronteira de compactação não leva: o aviso passa para a mensagem seguinte;
 * outra resposta no meio NÃO anula. Erro no fim: sem lugar (vai na próxima mensagem).
 */
export function failureTargets(path: readonly Msg[], timeZone?: string): Map<string, string[]> {
  const out = new Map<string, string[]>()
  let pending: string[] = []
  for (const m of path) {
    if (m.meta?.kind === 'error') {
      const t = failureNoticeText(m.meta, timeZone)
      if (t) pending.push(t)
      continue
    }
    if (!pending.length || m.message.role !== 'user') continue
    if (isDisplayOnly(m.meta) || m.meta?.kind === 'compaction') continue
    out.set(m.id, pending)
    pending = []
  }
  return out
}

/** Avisos de falha que ainda não têm mensagem onde ir (o caminho termina depois do erro). */
export function failureNoticesAhead(path: readonly Msg[], timeZone?: string): string[] {
  let pending: string[] = []
  for (const m of path) {
    if (m.meta?.kind === 'error') {
      const t = failureNoticeText(m.meta, timeZone)
      if (t) pending.push(t)
    } else if (m.message.role === 'user' && !isDisplayOnly(m.meta) && m.meta?.kind !== 'compaction')
      pending = []
  }
  return pending
}

// ---------------- aplicar na cópia ----------------

/** Avisos no começo do conteúdo de uma mensagem do usuário (cópia): parts separadas ou + linha em branco. */
export function prefixNotices(m: StoredMessage, notices: readonly string[]): StoredMessage {
  if (!notices.length || m.message.role !== 'user') return m
  const c = m.message.content
  const content: string | ContentPart[] =
    typeof c === 'string' || c == null
      ? [...notices, ...(c ? [c] : [])].join('\n\n')
      : [...notices.map((text) => ({ type: 'text' as const, text })), ...c]
  return { ...m, message: { ...m.message, content } }
}

/**
 * Aplica os avisos de troca na cópia `messages` (o trecho que vai — ainda com as só de exibição):
 * no começo da mensagem do usuário, ou numa mensagem do usuário NOVA (`switchMessage`) logo antes da
 * resposta do modelo novo, depois dos resultados de tool e do que só se mostra entre eles e ela (um
 * erro, por exemplo — o aviso de falha dele também cai nela); na chamada em curso, no fim. Nunca
 * dentro de um resultado de tool. Lugar ou resultado fora da cópia (antes da fronteira de
 * compactação): nada. Mesma referência quando nada muda.
 */
export function withModelSwitchNotices(
  messages: StoredMessage[],
  path: readonly StoredMessage[],
  opts: SwitchNoticeOptions = {}
): StoredMessage[] {
  const targets = modelSwitchTargets(path, opts)
  if (!targets.size) return messages
  const present = new Set(messages.map((m) => m.id))
  const before = new Map<string, StoredMessage>()
  let atEnd: StoredMessage | null = null
  for (const t of targets.values()) {
    if (t.at !== 'after-tools' || !present.has(t.tool.id)) continue
    const msg = switchMessage(t.tool, t.text)
    if (t.before) before.set(t.before, msg)
    else atEnd = msg
  }
  let changed = false
  const out: StoredMessage[] = []
  for (const m of messages) {
    const ins = before.get(m.id)
    if (ins) {
      out.push(ins)
      changed = true
    }
    const t = targets.get(m.id)
    if (t?.at === 'start') {
      out.push(prefixNotices(m, [t.text]))
      changed = true
    } else out.push(m)
  }
  if (atEnd) {
    out.push(atEnd)
    changed = true
  }
  return changed ? out : messages
}

/** Aplica os avisos de falha na cópia — por último, para ficarem antes de todos os outros. */
export function withFailureNotices(
  messages: StoredMessage[],
  path: readonly Msg[],
  timeZone?: string
): StoredMessage[] {
  const targets = failureTargets(path, timeZone)
  if (!targets.size) return messages
  let changed = false
  const out = messages.map((m) => {
    const t = targets.get(m.id)
    if (!t) return m
    changed = true
    return prefixNotices(m, t)
  })
  return changed ? out : messages
}

/** Re-exporta o tipo para quem só importa daqui. */
export type { ModelPair, ProviderFailure }
