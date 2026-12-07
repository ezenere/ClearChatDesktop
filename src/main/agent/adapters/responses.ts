// Responses API (ChatGPT pela assinatura — provider kind 'chatgpt'). Os construtores de request do
// app montam o corpo de Chat Completions; aqui ele vira o da Responses na própria montagem (a prévia
// mostra o que vai de fato) e o SSE da Responses vira o `StreamAccumulator`. Regras da rota do plano
// (developers.openai.com/siwc/token-sharing-open-source/preview-limitations, 2026-12-01):
//   - `store: false` e `stream: true` sempre; o histórico inteiro vai em `input` (sem
//     `previous_response_id`); system → `instructions` (item com role system é recusado);
//   - sem `temperature`, `top_p`, `max_output_tokens`, `metadata`… (omitidos — sem tetos escondidos);
//   - tools agrupadas num namespace (`CHATGPT_NAMESPACE`); as chamadas voltam com `namespace`, que
//     precisa ir junto no reenvio;
//   - raciocínio: `include: ["reasoning.encrypted_content"]` — com store:false o raciocínio de um
//     passo com tools só continua no passo seguinte se o item cifrado voltar no `input`. Fica em
//     memória (por chamada de tool e modelo; não sincroniza nem vai para o banco).
// 2026-12-07 (uso real: o raciocínio do gpt-6.x vinha só com os títulos; um limite do plano virou
// "erro desconhecido"): pede o resumo `detailed` (o mais completo; se a rota recusar para um modelo,
// `auto` daí em diante — `summaryRejected`), o texto e o raciocínio são montados por pedaço (item +
// índice) e conferidos com os eventos `.done`/`output_item.done` (delta faltando não some), o item
// de raciocínio abre/fecha o relógio do "Pensando…" mesmo sem resumo, e os erros vêm de qualquer
// formato (`chatgptErrorInfo`) como `ChatgptStreamError` (status numérico: nunca vira "falha de
// conexão"). `codex.rate_limits` → cota (`takeResponsesQuota`).
import {
  CHATGPT_NAMESPACE,
  chatgptErrorInfo,
  chatgptErrorMessage,
  chatgptLimitKind,
  chatgptQuotaFromEvent,
  type ChatgptErrorInfo
} from '@shared/chatgpt'
import type { EngineQuotaWindow } from '@shared/types'
import type { StreamAccumulator } from '../llm'
import type { BuiltRequest } from '../request'

export const responsesUrl = (baseUrl: string): string => `${baseUrl.replace(/\/+$/, '')}/responses`

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

// ---------------- raciocínio cifrado (memória) ----------------

const REASONING_MAX = 500
/** call_id da 1ª chamada de tool de uma resposta → os itens de raciocínio dela. */
const reasoningByCall = new Map<string, { model: string; items: Obj[] }>()

function rememberReasoning(callId: string, model: string, items: Obj[]): void {
  if (!items.length) return
  reasoningByCall.set(callId, { model, items })
  while (reasoningByCall.size > REASONING_MAX) {
    const first = reasoningByCall.keys().next().value
    if (first === undefined) break
    reasoningByCall.delete(first)
  }
}

/** Testes: esquece o raciocínio guardado (e os modelos que recusaram o resumo `detailed`). */
export function clearResponsesReasoning(): void {
  reasoningByCall.clear()
  summaryAuto.clear()
}

// ---------------- resumo do raciocínio ----------------

/**
 * Resumo pedido: `detailed`, o mais completo (com `auto` o gpt-6.x mandava só os títulos —
 * a referência diz que `auto` "equivale a detailed para a maioria", não para todos). O Codex CLI
 * manda o `model_reasoning_summary` configurado (auto|concise|detailed) quando o modelo aceita o
 * parâmetro. Modelo que recusou `detailed` (HTTP 400 citando o resumo) → `auto` daí em diante
 * (memória do processo).
 */
const summaryAuto = new Set<string>()
export const reasoningSummaryFor = (model: string): 'detailed' | 'auto' =>
  summaryAuto.has(model) ? 'auto' : 'detailed'

/** HTTP 400 recusando o resumo do raciocínio (param `reasoning.summary` ou o texto fala dele)? */
export function summaryRejected(status: number, body: string): boolean {
  if (status !== 400) return false
  let info: ChatgptErrorInfo
  try {
    info = chatgptErrorInfo(JSON.parse(body))
  } catch {
    info = chatgptErrorInfo(body)
  }
  return /summary/i.test(`${info.param ?? ''} ${info.message ?? ''}`)
}

/**
 * Corpo com `reasoning.summary: "detailed"` recusado → o mesmo com `auto` (e o modelo lembra). null =
 * o corpo não pedia `detailed` (nada a refazer).
 */
export function withAutoSummary(body: Obj): Obj | null {
  const r = isObj(body.reasoning) ? body.reasoning : null
  if (!r || r.summary !== 'detailed') return null
  if (typeof body.model === 'string') summaryAuto.add(body.model)
  return { ...body, reasoning: { ...r, summary: 'auto' } }
}

// ---------------- erros ----------------

/**
 * Erro da rota do plano no stream (`error`/`response.failed`). `status` numérico (429 no limite,
 * 500 nos outros) — `isConnectionFailure` nunca o trata como falha de rede (sem card de "tentar de
 * novo", sem repetição automática).
 */
export class ChatgptStreamError extends Error {
  status: number
  info: ChatgptErrorInfo
  limit: 'usage' | 'rate' | null
  /** O evento cru (sem o histórico/instruções), para o log de depuração. */
  raw: string
  constructor(message: string, info: ChatgptErrorInfo, raw: string) {
    super(message)
    this.info = info
    this.limit = chatgptLimitKind(info)
    this.status = this.limit ? 429 : 500
    this.raw = raw
  }
}

/** O que do evento de erro vale mostrar/registrar: sem `type`/`sequence_number` nem o pedido ecoado. */
function errorPayload(ev: Obj): string {
  if (ev.type === 'response.failed') {
    const r = isObj(ev.response) ? ev.response : {}
    const keep: Obj = {}
    for (const k of ['id', 'status', 'error', 'incomplete_details', 'status_details'])
      if (r[k] != null) keep[k] = r[k]
    return Object.keys(keep).length ? JSON.stringify(keep) : ''
  }
  const rest: Obj = {}
  for (const [k, v] of Object.entries(ev)) if (k !== 'type' && k !== 'sequence_number') rest[k] = v
  return Object.keys(rest).length ? JSON.stringify(rest) : ''
}

function streamError(ev: Obj): ChatgptStreamError {
  const info = chatgptErrorInfo(ev)
  const raw = errorPayload(ev)
  // `response.failed` só com id/status ("failed"): não é texto útil para o chat (vai para o log)
  const r = isObj(ev.response) ? ev.response : {}
  const bare =
    ev.type === 'response.failed' &&
    r.error == null &&
    r.incomplete_details == null &&
    r.status_details == null
  return new ChatgptStreamError(
    chatgptErrorMessage(info, { event: String(ev.type), ...(bare ? {} : { raw }) }),
    info,
    `${String(ev.type)} ${raw}`.trim()
  )
}

// ---------------- corpo ----------------

const textOf = (c: unknown): string =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c
          .filter((p) => isObj(p) && p.type === 'text' && typeof p.text === 'string')
          .map((p) => (p as { text: string }).text)
          .join('\n')
      : ''

/** Partes de uma mensagem do usuário (Chat Completions) → conteúdo da Responses. */
function userContent(c: unknown): Obj[] {
  if (typeof c === 'string') return [{ type: 'input_text', text: c }]
  if (!Array.isArray(c)) return []
  const out: Obj[] = []
  for (const p of c) {
    if (!isObj(p)) continue
    if (p.type === 'text' && typeof p.text === 'string')
      out.push({ type: 'input_text', text: p.text })
    else if (p.type === 'image_url') {
      const url = isObj(p.image_url) ? p.image_url.url : undefined
      if (typeof url === 'string') out.push({ type: 'input_image', image_url: url })
    } else if (p.type === 'file' && isObj(p.file)) {
      const f = p.file
      if (typeof f.file_data === 'string')
        out.push({
          type: 'input_file',
          ...(typeof f.filename === 'string' ? { filename: f.filename } : {}),
          file_data: f.file_data
        })
    } else if (p.type === 'input_audio') out.push({ type: 'input_text', text: '[áudio omitido]' })
  }
  return out
}

/** Parâmetros do Chat Completions que a rota do plano não aceita (omitidos, com nota). */
const DROPPED = [
  'temperature',
  'top_p',
  'top_k',
  'max_tokens',
  'max_completion_tokens',
  'frequency_penalty',
  'presence_penalty',
  'repetition_penalty',
  'seed',
  'stop',
  'logit_bias',
  'min_p',
  'top_a'
]

export interface ResponsesBodyOptions {
  /** O modelo raciocina (lista de esforços no /models, ou esforço escolhido): pede resumo e o cifrado. */
  reasoning?: boolean
}

/**
 * Corpo de Chat Completions → corpo da Responses (rota do plano). Devolve também as notas do que
 * foi omitido ou convertido (a prévia mostra).
 */
export function toResponsesBody(
  chat: Obj,
  opts: ResponsesBodyOptions = {}
): { body: Obj; notes: string[] } {
  const notes: string[] = []
  const model = String(chat.model ?? '')
  const messages = Array.isArray(chat.messages) ? (chat.messages as Obj[]) : []
  const tools = Array.isArray(chat.tools) ? (chat.tools as Obj[]) : []
  const declared = new Set(
    tools
      .map((t) => (isObj(t.function) ? t.function.name : t.name))
      .filter((n): n is string => typeof n === 'string')
  )
  const system: string[] = []
  const input: Obj[] = []
  // chamadas a tools que não vão nesta request (o servidor recusaria): viram texto, com o resultado
  const asText = new Set<string>()
  for (const m of messages) {
    if (m.role === 'system') {
      const t = textOf(m.content)
      if (t) system.push(t)
    } else if (m.role === 'user') {
      const content = userContent(m.content)
      if (content.length) input.push({ type: 'message', role: 'user', content })
    } else if (m.role === 'assistant') {
      const t = textOf(m.content)
      const calls = Array.isArray(m.tool_calls) ? (m.tool_calls as Obj[]) : []
      const textual: string[] = []
      const wire: Obj[] = []
      for (const c of calls) {
        const fn = isObj(c.function) ? c.function : {}
        const name = String(fn.name ?? '')
        const args = typeof fn.arguments === 'string' ? fn.arguments : '{}'
        const id = String(c.id ?? '')
        if (!declared.has(name)) {
          asText.add(id)
          textual.push(`→ chamou ${name}(${args})`)
          continue
        }
        wire.push({
          type: 'function_call',
          call_id: id,
          name,
          namespace: CHATGPT_NAMESPACE,
          arguments: args
        })
      }
      // o raciocínio cifrado que levou a estas chamadas (mesmo modelo) vem antes, como na saída
      const first = wire[0]?.call_id as string | undefined
      const r = first ? reasoningByCall.get(first) : undefined
      if (r && r.model === model) input.push(...r.items)
      const shown = [t, ...textual].filter(Boolean).join('\n')
      if (shown)
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: shown }]
        })
      input.push(...wire)
    } else if (m.role === 'tool') {
      const id = String(m.tool_call_id ?? '')
      const out = textOf(m.content) || '(sem saída)'
      if (asText.has(id))
        input.push({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: `[resultado da chamada acima]\n${out}` }]
        })
      else input.push({ type: 'function_call_output', call_id: id, output: out })
    }
  }
  if (asText.size)
    notes.push(
      `${asText.size} chamada${asText.size === 1 ? '' : 's'} de tool${asText.size === 1 ? '' : 's'} que não vão nesta request foram como texto (a rota do plano recusa chamadas a tools não declaradas).`
    )
  const body: Obj = { model }
  if (system.length) body.instructions = system.join('\n\n')
  body.input = input
  if (tools.length)
    body.tools = [
      {
        type: 'namespace',
        name: CHATGPT_NAMESPACE,
        description: 'Ferramentas disponíveis nesta conversa.',
        tools: tools.map((t) => {
          const fn = isObj(t.function) ? t.function : t
          return {
            type: 'function',
            name: fn.name,
            ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
            parameters: isObj(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
            strict: false
          }
        })
      }
    ]
  if (chat.tool_choice === 'none' || chat.tool_choice === 'auto' || chat.tool_choice === 'required')
    body.tool_choice = chat.tool_choice
  const effort =
    typeof chat.reasoning_effort === 'string'
      ? chat.reasoning_effort
      : isObj(chat.reasoning) && typeof chat.reasoning.effort === 'string'
        ? chat.reasoning.effort
        : undefined
  if (effort || opts.reasoning) {
    body.reasoning = { ...(effort ? { effort } : {}), summary: reasoningSummaryFor(model) }
    body.include = ['reasoning.encrypted_content']
  }
  body.store = false
  body.stream = true
  const dropped = DROPPED.filter((k) => chat[k] !== undefined)
  if (dropped.length)
    notes.push(
      `${dropped.join(', ')} omitido${dropped.length === 1 ? '' : 's'}: a assinatura ChatGPT não aceita.`
    )
  return { body, notes }
}

// ---------------- stream ----------------

/**
 * Pedaços de texto do stream (por item + índice), na ordem em que apareceram; o acumulado
 * (`acc.content`/`acc.reasoning`) é a junção — "\n\n" entre itens diferentes (no raciocínio, entre
 * todos os pedaços), nada entre partes do mesmo item. O delta no último pedaço só concatena; um
 * `.done` com o texto completo diferente do que chegou por delta substitui o pedaço e remonta.
 */
interface Parts {
  order: string[]
  text: Map<string, string>
  item: Map<string, string>
  /** Item do último pedaço com texto (o separador do próximo). */
  lastItem?: string
}
const newParts = (): Parts => ({ order: [], text: new Map(), item: new Map() })

function joinParts(p: Parts, always: boolean): string {
  let out = ''
  p.lastItem = undefined
  for (const k of p.order) {
    const t = p.text.get(k) ?? ''
    if (!t) continue
    const it = p.item.get(k) ?? ''
    if (out && (always || it !== p.lastItem)) out += '\n\n'
    out += t
    p.lastItem = it
  }
  return out
}

/** Delta (`append`) ou texto completo (`set`) no pedaço `key`; devolve o acumulado novo. */
function putPart(
  p: Parts,
  cur: string,
  key: string,
  item: string,
  text: string,
  mode: 'append' | 'set',
  always: boolean
): string {
  if (!p.text.has(key)) {
    p.order.push(key)
    p.text.set(key, '')
    p.item.set(key, item)
  }
  const prev = p.text.get(key) ?? ''
  const next = mode === 'append' ? prev + text : text
  if (next === prev) return cur
  p.text.set(key, next)
  if (p.order[p.order.length - 1] === key && next.startsWith(prev)) {
    const sep = !prev && cur && (always || p.lastItem !== item) ? '\n\n' : ''
    p.lastItem = item
    return cur + sep + next.slice(prev.length)
  }
  return joinParts(p, always)
}

interface StreamState {
  /** id do item function_call → índice em acc.toolCalls. */
  calls: Map<string, number>
  reasoning: Obj[]
  ended: boolean
  content: Parts
  thoughts: Parts
  /** Pedaço do resumo em andamento (eventos sem item_id/summary_index). */
  curSummary?: string
  anon: number
  /** Janelas de cota que chegaram no stream (`codex.rate_limits`), ainda não entregues. */
  quota?: EngineQuotaWindow[]
  /** Sinais para o log de depuração (ex.: retenção da saída por segurança), ainda não entregues. */
  signals: string[]
}
const states = new WeakMap<StreamAccumulator, StreamState>()
const stateOf = (acc: StreamAccumulator): StreamState => {
  let s = states.get(acc)
  if (!s) {
    s = {
      calls: new Map(),
      reasoning: [],
      ended: false,
      content: newParts(),
      thoughts: newParts(),
      anon: 0,
      signals: []
    }
    states.set(acc, s)
  }
  return s
}

/** O stream chegou ao fim (`response.completed`/`response.incomplete`)? */
export const responsesEnded = (acc: StreamAccumulator): boolean => stateOf(acc).ended

/** Janelas de cota vindas no stream desde a última chamada (e esquece). */
export function takeResponsesQuota(acc: StreamAccumulator): EngineQuotaWindow[] | undefined {
  const s = stateOf(acc)
  const q = s.quota
  s.quota = undefined
  return q
}

/** Sinais do stream para o log de depuração desde a última chamada (e esquece). */
export function takeResponsesSignals(acc: StreamAccumulator): string[] {
  const s = stateOf(acc)
  return s.signals.splice(0)
}

const idOf = (v: unknown): string =>
  typeof v === 'string' || typeof v === 'number' ? String(v) : ''

function addContent(
  acc: StreamAccumulator,
  s: StreamState,
  ev: Obj,
  text: unknown,
  mode: 'append' | 'set',
  kind = 'msg'
): void {
  if (typeof text !== 'string' || (mode === 'set' && !text)) return
  const item = idOf(ev.item_id)
  const key = `${kind}:${item}:${idOf(ev.content_index) || '0'}`
  acc.content = putPart(s.content, acc.content, key, item, text, mode, false)
}

function summaryKey(s: StreamState, ev: Obj, fresh: boolean): string {
  const item = idOf(ev.item_id)
  const idx = idOf(ev.summary_index)
  if (item && idx) s.curSummary = `sum:${item}:${idx}`
  else if (fresh || !s.curSummary) s.curSummary = `sum::anon${s.anon++}`
  return s.curSummary
}

function addSummary(
  acc: StreamAccumulator,
  s: StreamState,
  ev: Obj,
  text: unknown,
  mode: 'append' | 'set'
): void {
  if (typeof text !== 'string' || (mode === 'set' && !text)) return
  const key = summaryKey(s, ev, false)
  s.curSummary = key
  acc.reasoning = putPart(s.thoughts, acc.reasoning, key, idOf(ev.item_id), text, mode, true)
}

function addRawReasoning(
  acc: StreamAccumulator,
  s: StreamState,
  ev: Obj,
  text: unknown,
  mode: 'append' | 'set'
): void {
  if (typeof text !== 'string' || (mode === 'set' && !text)) return
  const item = idOf(ev.item_id)
  const key = `raw:${item}:${idOf(ev.content_index) || '0'}`
  acc.reasoning = putPart(s.thoughts, acc.reasoning, key, item, text, mode, true)
}

/** Texto das partes de um item terminado (`output_item.done`) que o delta pode não ter trazido. */
function settleItem(acc: StreamAccumulator, s: StreamState, item: Obj): void {
  const id = idOf(item.id)
  const parts = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter(isObj) : [])
  if (item.type === 'message')
    parts(item.content).forEach((c, i) => {
      if (c.type === 'output_text')
        addContent(acc, s, { item_id: id, content_index: i }, c.text, 'set')
      else if (c.type === 'refusal')
        addContent(acc, s, { item_id: id, content_index: i }, c.refusal, 'set', 'ref')
    })
  else if (item.type === 'reasoning') {
    parts(item.summary).forEach((c, i) =>
      addSummary(acc, s, { item_id: id, summary_index: i }, c.text, 'set')
    )
    parts(item.content).forEach((c, i) =>
      addRawReasoning(acc, s, { item_id: id, content_index: i }, c.text, 'set')
    )
  }
}

/** Nome como o app conhece: sem o namespace, se vier junto. */
const bareName = (n: unknown): string => {
  const s = typeof n === 'string' ? n : ''
  return s.startsWith(`${CHATGPT_NAMESPACE}.`) ? s.slice(CHATGPT_NAMESPACE.length + 1) : s
}

function usageOf(u: unknown): StreamAccumulator['usage'] {
  if (!isObj(u)) return undefined
  const n = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined
  const inD = isObj(u.input_tokens_details) ? u.input_tokens_details : {}
  const outD = isObj(u.output_tokens_details) ? u.output_tokens_details : {}
  const cached = n(inD.cached_tokens)
  const reasoning = n(outD.reasoning_tokens)
  return {
    promptTokens: n(u.input_tokens) ?? 0,
    completionTokens: n(u.output_tokens) ?? 0,
    ...(cached ? { cachedTokens: cached } : {}),
    ...(reasoning ? { reasoningTokens: reasoning } : {})
  }
}

function finish(acc: StreamAccumulator, s: StreamState, response: unknown): void {
  const r = isObj(response) ? response : {}
  const usage = usageOf(r.usage)
  if (usage) acc.usage = usage
  if (typeof r.model === 'string') acc.model = r.model
  for (const t of acc.toolCalls) if (t?.name) t.complete = true
  const firstCall = acc.toolCalls.find((t) => t?.id)?.id
  if (firstCall) rememberReasoning(firstCall, acc.model ?? String(r.model ?? ''), s.reasoning)
  s.ended = true
}

/** Aplica um evento SSE da Responses ao acumulador. Erros do stream viram `ChatgptStreamError`. */
export function applyResponsesEvent(acc: StreamAccumulator, ev: Obj): void {
  const s = stateOf(acc)
  // retenção da saída por segurança (o Codex mostra um aviso): só registra para o diagnóstico
  if (
    ev.safety_buffering != null ||
    (ev.type === 'response.metadata' &&
      isObj(ev.metadata) &&
      ev.metadata.type === 'safety_buffering')
  )
    s.signals.push(
      `safety_buffering ${JSON.stringify(ev.safety_buffering ?? ev.metadata).slice(0, 300)}`
    )
  switch (ev.type) {
    case 'response.created':
    case 'response.in_progress': {
      const r = isObj(ev.response) ? ev.response : {}
      if (typeof r.model === 'string') acc.model = r.model
      return
    }
    case 'codex.rate_limits': {
      const w = chatgptQuotaFromEvent(ev)
      if (w.length) s.quota = w
      return
    }
    case 'response.output_item.added': {
      const item = isObj(ev.item) ? ev.item : {}
      // o modelo começou a raciocinar: o relógio do "Pensando…" anda mesmo sem resumo
      if (item.type === 'reasoning' && acc.thinking !== 'closed') acc.thinking = 'open'
      if (item.type === 'function_call') {
        // uma chamada começou: as anteriores fecharam
        for (const t of acc.toolCalls) if (t?.name) t.complete = true
        acc.toolCalls.push({
          id: String(item.call_id ?? ''),
          name: bareName(item.name),
          arguments: typeof item.arguments === 'string' ? item.arguments : ''
        })
        s.calls.set(
          String(item.id ?? item.call_id ?? acc.toolCalls.length),
          acc.toolCalls.length - 1
        )
      }
      return
    }
    case 'response.function_call_arguments.delta': {
      const i = s.calls.get(String(ev.item_id ?? ''))
      if (i !== undefined && typeof ev.delta === 'string') acc.toolCalls[i].arguments += ev.delta
      return
    }
    case 'response.function_call_arguments.done': {
      const i = s.calls.get(String(ev.item_id ?? ''))
      if (i === undefined) return
      if (typeof ev.arguments === 'string') acc.toolCalls[i].arguments = ev.arguments
      acc.toolCalls[i].complete = true
      return
    }
    case 'response.output_item.done': {
      const item = isObj(ev.item) ? ev.item : {}
      if (item.type === 'function_call') {
        const i = s.calls.get(String(item.id ?? item.call_id ?? ''))
        if (i !== undefined) {
          const t = acc.toolCalls[i]
          if (typeof item.arguments === 'string') t.arguments = item.arguments
          if (typeof item.call_id === 'string' && item.call_id) t.id = item.call_id
          t.complete = true
        } else if (typeof item.name === 'string' && item.name) {
          // a chamada chegou só pronta (sem `output_item.added`): não se perde
          for (const t of acc.toolCalls) if (t?.name) t.complete = true
          acc.toolCalls.push({
            id: String(item.call_id ?? ''),
            name: bareName(item.name),
            arguments: typeof item.arguments === 'string' ? item.arguments : '',
            complete: true
          })
          s.calls.set(
            String(item.id ?? item.call_id ?? acc.toolCalls.length),
            acc.toolCalls.length - 1
          )
        }
      } else if (item.type === 'reasoning') {
        if (typeof item.encrypted_content === 'string') s.reasoning.push(item)
        if (acc.thinking === 'open') acc.thinking = 'closed'
        settleItem(acc, s, item)
      } else if (item.type === 'message') settleItem(acc, s, item)
      return
    }
    case 'response.output_text.delta':
      addContent(acc, s, ev, ev.delta, 'append')
      return
    case 'response.output_text.done':
      addContent(acc, s, ev, ev.text, 'set')
      return
    case 'response.content_part.done': {
      const part = isObj(ev.part) ? ev.part : {}
      if (part.type === 'output_text') addContent(acc, s, ev, part.text, 'set')
      return
    }
    case 'response.refusal.delta':
      addContent(acc, s, ev, ev.delta, 'append', 'ref')
      return
    case 'response.refusal.done':
      addContent(acc, s, ev, ev.refusal, 'set', 'ref')
      return
    case 'response.reasoning_summary_part.added': {
      // pedaço novo do resumo (registrado vazio: o separador entra com o 1º texto)
      const key = summaryKey(s, ev, true)
      acc.reasoning = putPart(s.thoughts, acc.reasoning, key, idOf(ev.item_id), '', 'append', true)
      return
    }
    case 'response.reasoning_summary_text.delta':
      addSummary(acc, s, ev, ev.delta, 'append')
      return
    case 'response.reasoning_summary_text.done':
      addSummary(acc, s, ev, ev.text, 'set')
      return
    case 'response.reasoning_summary_part.done':
      addSummary(acc, s, ev, isObj(ev.part) ? ev.part.text : undefined, 'set')
      return
    case 'response.reasoning_text.delta':
      addRawReasoning(acc, s, ev, ev.delta, 'append')
      return
    case 'response.reasoning_text.done':
      addRawReasoning(acc, s, ev, ev.text, 'set')
      return
    case 'response.completed':
      finish(acc, s, ev.response)
      acc.finishReason = acc.toolCalls.length ? 'tool_calls' : 'stop'
      return
    case 'response.incomplete': {
      finish(acc, s, ev.response)
      const r = isObj(ev.response) ? ev.response : {}
      const reason = isObj(r.incomplete_details) ? r.incomplete_details.reason : undefined
      acc.finishReason = reason === 'max_output_tokens' ? 'length' : String(reason ?? 'length')
      return
    }
    case 'response.failed':
    case 'error':
      throw streamError(ev)
  }
}

/** `Retry-After` (segundos ou data HTTP) → epoch ms. */
function retryAfterAt(v: string | null | undefined, now: number): number | undefined {
  if (!v?.trim()) return undefined
  const s = Number(v)
  if (Number.isFinite(s) && s >= 0) return now + s * 1000
  const t = Date.parse(v)
  return Number.isFinite(t) ? t : undefined
}

/**
 * Erro HTTP da rota do plano → texto pt-BR + o que foi lido (limite, quando volta). Qualquer corpo:
 * JSON com `error`/`detail` (o Codex lê também `detail.code`) ou texto cru (encurtado no texto).
 */
export function responsesHttpError(
  status: number,
  body: string,
  retryAfter?: string | null,
  now = Date.now()
): { text: string; info: ChatgptErrorInfo; limit: 'usage' | 'rate' | null } {
  let parsed: unknown = body
  try {
    parsed = JSON.parse(body)
  } catch {
    /* texto cru */
  }
  const info = chatgptErrorInfo(parsed, now)
  if (info.resetsAt == null) {
    const at = retryAfterAt(retryAfter, now)
    if (at != null) info.resetsAt = at
  }
  return {
    text: chatgptErrorMessage(info, { status, raw: body, now }),
    info,
    limit: chatgptLimitKind(info, status)
  }
}

/**
 * Request de Chat Completions (montada pelos construtores do app) → a da assinatura ChatGPT: corpo
 * da Responses, URL `{baseUrl}/responses` e o provedor do login (o token entra no envio).
 */
export function asChatgptRequest(
  req: BuiltRequest,
  provider: { id: string; baseUrl: string },
  opts: ResponsesBodyOptions = {}
): BuiltRequest {
  const { body, notes } = toResponsesBody(req.body, opts)
  return {
    ...req,
    url: responsesUrl(provider.baseUrl),
    headers: { 'Content-Type': 'application/json' },
    body,
    api: 'responses',
    chatgptProviderId: provider.id,
    notes: [
      ...(req.notes ?? []),
      ...notes,
      'Assinatura ChatGPT: o token do login deste computador vai no header Authorization só na hora do envio.'
    ]
  }
}
