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
import { CHATGPT_NAMESPACE, chatgptErrorText } from '@shared/chatgpt'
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

/** Testes: esquece o raciocínio guardado. */
export function clearResponsesReasoning(): void {
  reasoningByCall.clear()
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
    body.reasoning = { ...(effort ? { effort } : {}), summary: 'auto' }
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

interface StreamState {
  /** id do item function_call → índice em acc.toolCalls. */
  calls: Map<string, number>
  reasoning: Obj[]
  ended: boolean
}
const states = new WeakMap<StreamAccumulator, StreamState>()
const stateOf = (acc: StreamAccumulator): StreamState => {
  let s = states.get(acc)
  if (!s) {
    s = { calls: new Map(), reasoning: [], ended: false }
    states.set(acc, s)
  }
  return s
}

/** O stream chegou ao fim (`response.completed`/`response.incomplete`)? */
export const responsesEnded = (acc: StreamAccumulator): boolean => stateOf(acc).ended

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

/** Aplica um evento SSE da Responses ao acumulador. Erros do stream viram exceção legível. */
export function applyResponsesEvent(acc: StreamAccumulator, ev: Obj): void {
  const s = stateOf(acc)
  switch (ev.type) {
    case 'response.created':
    case 'response.in_progress': {
      const r = isObj(ev.response) ? ev.response : {}
      if (typeof r.model === 'string') acc.model = r.model
      return
    }
    case 'response.output_item.added': {
      const item = isObj(ev.item) ? ev.item : {}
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
        }
      } else if (item.type === 'reasoning' && typeof item.encrypted_content === 'string')
        s.reasoning.push(item)
      return
    }
    case 'response.output_text.delta':
      if (typeof ev.delta === 'string') acc.content += ev.delta
      return
    case 'response.reasoning_summary_part.added':
      if (acc.reasoning && !acc.reasoning.endsWith('\n\n')) acc.reasoning += '\n\n'
      return
    case 'response.reasoning_summary_text.delta':
    case 'response.reasoning_text.delta':
      if (typeof ev.delta === 'string') acc.reasoning += ev.delta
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
    case 'response.failed': {
      const r = isObj(ev.response) ? ev.response : {}
      const e = isObj(r.error) ? r.error : {}
      throw new Error(
        chatgptErrorText(
          typeof e.code === 'string' ? e.code : undefined,
          typeof e.message === 'string' ? e.message : undefined,
          typeof e.param === 'string' ? e.param : undefined
        )
      )
    }
    case 'error':
      throw new Error(
        chatgptErrorText(
          typeof ev.code === 'string' ? ev.code : undefined,
          typeof ev.message === 'string' ? ev.message : undefined,
          typeof ev.param === 'string' ? ev.param : undefined
        )
      )
  }
}

/** Corpo de erro HTTP da rota do plano → texto (código conhecido) ou null (o genérico serve). */
export function responsesHttpError(status: number, body: string): string | null {
  try {
    const j = JSON.parse(body) as { error?: Obj; detail?: unknown }
    const e = isObj(j.error) ? j.error : null
    if (e && typeof e.code === 'string')
      return chatgptErrorText(
        e.code,
        typeof e.message === 'string' ? e.message : undefined,
        typeof e.param === 'string' ? e.param : undefined
      )
    if (typeof j.detail === 'string') {
      if (status === 401)
        return `O ChatGPT não aceitou o login (${j.detail}). Confira a conta em Configurações → Provedores.`
      if (status === 403) return `O ChatGPT bloqueou o pedido (${j.detail}).`
      if (status === 503)
        return `ChatGPT indisponível agora (${j.detail}) — tente de novo em instantes.`
    }
  } catch {
    /* não é JSON */
  }
  return null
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
