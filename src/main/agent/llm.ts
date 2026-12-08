// Cliente SSE streaming: POST {baseUrl}/chat/completions (OpenAI-compatible) ou, com
// BuiltRequest.kind === 'anthropic' / api === 'messages' (Messages API do OpenRouter, busca nativa
// de tools), POST {baseUrl}/messages (SSE nativo — adapters/anthropic.ts).
import type { ProviderFailure, StreamDraft, Usage } from '@shared/types'
import { classifyProviderFailure } from '@shared/providerFailure'
import { engineElsewhereText, isEngineKind } from '@shared/providerKinds'
import { chatgptQuotaFromHeaders, redactSecrets, type ChatgptQuotaUpdate } from '@shared/chatgpt'
import type { BuiltRequest } from './request'
import { applyAnthropicEvent, applyAnthropicMessage } from './adapters/anthropic'
import {
  applyResponsesEvent,
  ChatgptStreamError,
  responsesEnded,
  responsesHttpError,
  summaryRejected,
  takeResponsesQuota,
  takeResponsesSignals,
  withAutoSummary
} from './adapters/responses'

export interface AccToolCall {
  id: string
  name: string
  arguments: string
  /**
   * Os argumentos FECHARAM no stream (Messages API: `content_block_stop` do bloco; Chat Completions:
   * a chamada seguinte começou) — a execução antecipada (@shared/earlyTools) pode começar.
   */
  complete?: boolean
}

/** Acumulador do stream (mantido pelo chamador para recuperar o parcial em caso de abort). */
export interface StreamAccumulator {
  content: string
  reasoning: string
  toolCalls: AccToolCall[]
  usage?: Usage
  finishReason?: string
  model?: string
  /** true quando o stream terminou normalmente ([DONE] ou fim do body). */
  completed: boolean
  /** 1º delta de raciocínio (epoch ms) — ver markReasoning. */
  reasoningStartedAt?: number
  /** 1º delta de conteúdo/tool call depois do raciocínio. */
  reasoningEndedAt?: number
  /**
   * Messages API: os blocos da resposta na ordem, como o provedor mandou (os deltas completam;
   * `input` de tool_use/server_tool_use já parseado) — vira `native` quando há blocos do servidor
   * (@shared/toolSearch → nativeTurnFrom).
   */
  blocks?: Record<string, unknown>[]
  /** OpenRouter: header `X-Generation-Id` (custo pelo GET /generation quando o stream não traz). */
  generationId?: string
  /**
   * Messages API: estado do último bloco de raciocínio (`thinking`/`redacted_thinking`) — aberto ou
   * fechado. Conta como raciocínio mesmo SEM texto (o padrão `display: "omitted"` dos Claude ≥ 4.7
   * manda o bloco vazio): o relógio do "Pensando…" (markReasoning) começa na abertura e para no
   * fechamento.
   */
  thinking?: 'open' | 'closed'
}

export const newAccumulator = (): StreamAccumulator => ({
  content: '',
  reasoning: '',
  toolCalls: [],
  completed: false
})

export const accToDraft = (a: StreamAccumulator): StreamDraft => ({
  content: a.content,
  reasoning: a.reasoning,
  toolCalls: a.toolCalls.map((t) => ({ ...t })),
  ...(a.reasoningStartedAt != null ? { reasoningStartedAt: a.reasoningStartedAt } : {}),
  ...(a.reasoningEndedAt != null ? { reasoningEndedAt: a.reasoningEndedAt } : {})
})

/**
 * Relógio do raciocínio, chamado a cada atualização do stream: marca o 1º delta de raciocínio (ou a
 * abertura de um bloco de raciocínio da Messages API, mesmo vazio) e o fim do "Pensando…" — o 1º
 * delta de conteúdo/tool call depois dele ou o fechamento do bloco.
 */
export function markReasoning(acc: StreamAccumulator, now: number): void {
  if (acc.reasoningStartedAt == null) {
    if (acc.reasoning || acc.thinking) acc.reasoningStartedAt = now
    else return
  }
  if (
    acc.reasoningEndedAt == null &&
    (acc.content || acc.toolCalls.length || acc.thinking === 'closed')
  )
    acc.reasoningEndedAt = now
}

/**
 * Duração do raciocínio (ms) para `meta.reasoningMs`: início → fim marcado (ou `now`, se o stream
 * acabou/foi cortado ainda pensando). undefined sem raciocínio ou quando tudo chegou de uma vez
 * (resposta não-stream: duração 0 não diz nada).
 */
export function reasoningDuration(acc: StreamAccumulator, now: number): number | undefined {
  if (acc.reasoningStartedAt == null) return undefined
  const ms = (acc.reasoningEndedAt ?? now) - acc.reasoningStartedAt
  return ms > 0 ? ms : undefined
}

export class LlmHttpError extends Error {
  status: number
  /**
   * Falha classificada pelo corpo CRU da resposta (protocolo 1.23.0 — @shared/providerFailure): sem
   * crédito na conta / limite de uso da assinatura. Ausente = outro erro (ou não classificado).
   */
  failure?: ProviderFailure
  constructor(message: string, status: number, failure?: ProviderFailure | null) {
    super(message)
    this.status = status
    if (failure) this.failure = failure
  }
}

/**
 * Extrai uma mensagem legível de um body de erro (JSON OpenAI/OpenRouter, Anthropic
 * `{type:'error', error:{type, message}}` ou texto).
 */
export function readableError(status: number, statusText: string, body: string): string {
  let msg = ''
  try {
    const j = JSON.parse(body) as {
      error?: { message?: string; metadata?: { raw?: string; provider_name?: string } } | string
      message?: string
    }
    if (typeof j.error === 'string') msg = j.error
    else if (j.error?.message) {
      msg = j.error.message
      const raw = j.error.metadata?.raw
      if (raw && !msg.includes(raw)) msg += ` — ${String(raw).slice(0, 500)}`
      if (j.error.metadata?.provider_name) msg += ` (provider: ${j.error.metadata.provider_name})`
    } else if (j.message) msg = j.message
  } catch {
    msg = body.trim().slice(0, 800)
  }
  return `Erro HTTP ${status}${statusText ? ' ' + statusText : ''}${msg ? ': ' + msg : ''}`
}

export function parseUsage(u: Record<string, unknown> | undefined | null): Usage | undefined {
  if (!u || typeof u !== 'object') return undefined
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined
  const pd = (u.prompt_tokens_details ?? {}) as Record<string, unknown>
  const cd = (u.completion_tokens_details ?? {}) as Record<string, unknown>
  const usage: Usage = {
    promptTokens: num(u.prompt_tokens) ?? 0,
    completionTokens: num(u.completion_tokens) ?? 0
  }
  const cached = num(pd.cached_tokens)
  if (cached !== undefined) usage.cachedTokens = cached
  const cw = num(pd.cache_write_tokens)
  if (cw !== undefined) usage.cacheWriteTokens = cw
  const rt = num(cd.reasoning_tokens)
  if (rt !== undefined) usage.reasoningTokens = rt
  const cost = num(u.cost)
  if (cost !== undefined) usage.cost = cost
  return usage
}

interface Delta {
  content?: string | null
  reasoning?: string | null
  reasoning_content?: string | null
  tool_calls?: {
    index?: number
    id?: string
    type?: string
    function?: { name?: string; arguments?: string }
  }[]
}

let idCounter = 0
const genCallId = (): string =>
  `call_${Date.now().toString(36)}${(idCounter++).toString(36)}${Math.random().toString(36).slice(2, 8)}`

/** Aplica um chunk SSE (já parseado) ao acumulador. Exportado para testes. */
export function applyChunk(acc: StreamAccumulator, chunk: Record<string, unknown>): void {
  if (chunk.error) {
    const e = chunk.error as { message?: string; code?: number | string }
    throw new Error(`Erro do provider durante o stream: ${e.message ?? JSON.stringify(e)}`)
  }
  if (typeof chunk.model === 'string') acc.model = chunk.model
  if (chunk.usage) acc.usage = parseUsage(chunk.usage as Record<string, unknown>) ?? acc.usage
  const choices = chunk.choices as
    { delta?: Delta; message?: Delta; finish_reason?: string | null }[] | undefined
  const choice = choices?.[0]
  if (!choice) return
  const delta = choice.delta ?? choice.message ?? {}
  if (typeof delta.content === 'string') acc.content += delta.content
  const r = delta.reasoning ?? delta.reasoning_content
  if (typeof r === 'string') acc.reasoning += r
  if (Array.isArray(delta.tool_calls)) {
    for (const tc of delta.tool_calls) {
      const idx = typeof tc.index === 'number' ? tc.index : acc.toolCalls.length
      let slot = acc.toolCalls[idx]
      // uma chamada começou: as anteriores fecharam (os provedores mandam uma de cada vez)
      for (let i = 0; i < Math.min(idx, acc.toolCalls.length); i++) {
        const prev = acc.toolCalls[i]
        if (prev && prev.name) prev.complete = true
      }
      // Alguns providers repetem index 0 para chamadas distintas (cada uma completa): id novo → nova entrada.
      if (slot && tc.id && slot.id && tc.id !== slot.id && slot.name) {
        for (const prev of acc.toolCalls) if (prev && prev.name) prev.complete = true
        acc.toolCalls.push({ id: tc.id, name: '', arguments: '' })
        const s = acc.toolCalls[acc.toolCalls.length - 1]
        if (tc.function?.name) s.name += tc.function.name
        if (tc.function?.arguments) s.arguments += tc.function.arguments
        continue
      }
      if (!slot) {
        slot = { id: '', name: '', arguments: '' }
        acc.toolCalls[idx] = slot
      }
      if (tc.id && !slot.id) slot.id = tc.id
      if (tc.function?.name) slot.name += tc.function.name
      if (tc.function?.arguments) slot.arguments += tc.function.arguments
    }
  }
  if (choice.finish_reason) acc.finishReason = choice.finish_reason
}

/** Finaliza tool calls: remove buracos, gera ids faltantes. */
export function finalizeToolCalls(acc: StreamAccumulator): AccToolCall[] {
  return acc.toolCalls
    .filter((t): t is AccToolCall => !!t && !!t.name)
    .map((t) => ({ ...t, id: t.id || genCallId() }))
}

/** Chamada por um motor de assinatura (engines/complete.ts — registrado no início do app). */
export type EngineStreamer = (
  req: BuiltRequest,
  signal: AbortSignal,
  acc: StreamAccumulator,
  onUpdate: () => void
) => Promise<StreamAccumulator>
let engineStreamer: EngineStreamer | null = null
export function setEngineStreamer(fn: EngineStreamer | null): void {
  engineStreamer = fn
}

/**
 * Assinatura ChatGPT: access token do login deste computador (chatgpt/auth.ts — registrado no
 * início do app; `force` = renovar mesmo sem vencer). Sem registro (celular, testes puros) = a
 * assinatura não roda aqui.
 */
export type ChatgptTokenSource = (providerId: string, opts?: { force?: boolean }) => Promise<string>
let chatgptToken: ChatgptTokenSource | null = null
export function setChatgptTokenSource(fn: ChatgptTokenSource | null): void {
  chatgptToken = fn
}

/**
 * Assinatura ChatGPT: quem recebe o que os turnos dizem da cota (engines/quota.ts — cabeçalhos/
 * eventos de rate limit, limite atingido, turno ok) e o log de depuração (chatgpt/debugLog.ts —
 * corpos de erro crus, cabeçalhos da 1ª resposta, sinais do stream; nunca o token). Registrado no
 * início do app; sem registro, só o console com CLEARCHAT_DEBUG.
 */
export interface ChatgptObserver {
  quota?: (providerId: string, update: ChatgptQuotaUpdate) => void
  log?: (line: string) => void
}
let chatgptObserver: ChatgptObserver = {}
export function setChatgptObserver(o: ChatgptObserver | null): void {
  chatgptObserver = o ?? {}
}
const DEBUG = !!process.env['CLEARCHAT_DEBUG']
function chatgptLog(line: string): void {
  const safe = redactSecrets(line).slice(0, 8000)
  try {
    chatgptObserver.log?.(safe)
  } catch {
    /* log nunca derruba a chamada */
  }
  if (DEBUG) console.log('[clearchat:chatgpt]', new Date().toISOString(), safe)
}
function chatgptQuota(providerId: string | undefined, u: ChatgptQuotaUpdate): void {
  if (!providerId) return
  try {
    chatgptObserver.quota?.(providerId, u)
  } catch (e) {
    console.error('[clearchat] chatgpt quota', e)
  }
}
/** Provedores cujos cabeçalhos já foram para o log nesta execução (um registro por provedor). */
const headersLogged = new Set<string>()
/** Cabeçalhos que valem o registro: rate limit/cota, retenção, ids do pedido, modelo servido. */
const LOGGED_HEADER =
  /ratelimit|rate-limit|primary|secondary|credits|reset|retry-after|buffering|request-id|^openai-|^x-codex|^x-reasoning|content-type|content-encoding/i

/**
 * Faz a chamada streaming. Atualiza `acc` à medida que chegam deltas e chama `onUpdate`.
 * Lança erro legível em HTTP != 2xx, erro no stream ou abort (o parcial fica em `acc`).
 */
export async function streamChat(
  req: BuiltRequest,
  signal: AbortSignal,
  acc: StreamAccumulator,
  onUpdate: () => void
): Promise<StreamAccumulator> {
  // motor de assinatura (Claude Code…): a chamada avulsa vai pelo CLI, sem HTTP
  if (req.kind && isEngineKind(req.kind)) {
    if (!engineStreamer) throw new Error(engineElsewhereText(req.kind))
    return engineStreamer(req, signal, acc, onUpdate)
  }
  // Watchdog: sem nenhum byte por STALL_MS (headers ou corpo) → erro legível.
  const stall = new AbortController()
  let stallTimer: NodeJS.Timeout | null = null
  const kick = (): void => {
    if (stallTimer) clearTimeout(stallTimer)
    stallTimer = setTimeout(() => stall.abort(), STALL_MS)
  }
  const stalledError = (): Error =>
    new Error(`Sem resposta do provider por ${STALL_MS / 1000}s (timeout).`)
  kick()
  const sig = AbortSignal.any([signal, stall.signal])
  try {
    return await doStream(req, sig, acc, onUpdate, kick)
  } catch (e) {
    if (!signal.aborted && stall.signal.aborted) throw stalledError()
    throw e
  } finally {
    if (stallTimer) clearTimeout(stallTimer)
  }
}

const STALL_MS = 120_000

async function doStream(
  req: BuiltRequest,
  sig: AbortSignal,
  acc: StreamAccumulator,
  onUpdate: () => void,
  kick: () => void
): Promise<StreamAccumulator> {
  const responses = req.api === 'responses'
  // assinatura ChatGPT: o token entra só aqui (a request montada e a prévia nunca o têm)
  const auth = async (force = false): Promise<Record<string, string>> => {
    if (!responses || !req.chatgptProviderId) return req.headers
    if (!chatgptToken) throw new Error(engineElsewhereText('chatgpt'))
    const token = await chatgptToken(req.chatgptProviderId, force ? { force } : undefined)
    return { ...req.headers, Authorization: `Bearer ${token}` }
  }
  const send = async (
    headers: Record<string, string>,
    body: Record<string, unknown> = req.body
  ): Promise<Response> => {
    try {
      return await fetch(req.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: sig
      })
    } catch (e) {
      if (sig.aborted) throw e
      const cause = (e as { cause?: { message?: string; code?: string } }).cause
      throw new Error(
        `Falha de rede ao chamar ${req.url}: ${(e as Error).message}${cause?.message ? ` (${cause.message})` : ''}`,
        { cause: e }
      )
    }
  }
  const t0 = Date.now()
  let res = await send(await auth())
  if (res.status === 401 && responses && req.chatgptProviderId) {
    // token recusado: renova uma vez e tenta de novo (persistindo, o erro do servidor aparece)
    await res.body?.cancel().catch(() => {})
    res = await send(await auth(true))
  }
  const providerId = responses ? req.chatgptProviderId : undefined
  const readText = async (r: Response): Promise<string> => {
    try {
      return await r.text()
    } catch {
      return ''
    }
  }
  let errText: string | null = null
  if (!res.ok && responses) {
    errText = await readText(res)
    // resumo `detailed` recusado para este modelo: o mesmo pedido com `auto`, uma vez
    const retry = summaryRejected(res.status, errText) ? withAutoSummary(req.body) : null
    if (retry) {
      chatgptLog(`resumo "detailed" recusado (${String(req.body.model)}) → "auto": ${errText}`)
      res = await send(await auth(), retry)
      errText = res.ok ? null : await readText(res)
    }
  }
  if (providerId) observeChatgptHeaders(providerId, res)
  if (!res.ok) {
    const text = errText ?? (await readText(res))
    if (responses) {
      const e = responsesHttpError(res.status, text, res.headers.get('retry-after'))
      chatgptLog(`HTTP ${res.status} ${req.url}: ${text || '(corpo vazio)'}`)
      if (e.limit === 'usage')
        chatgptQuota(providerId, {
          limitReached: e.info.resetsAt ? { resetsAt: e.info.resetsAt } : {}
        })
      throw new LlmHttpError(
        e.text,
        res.status,
        e.limit === 'usage'
          ? { kind: 'limit', ...(e.info.resetsAt ? { resetsAt: e.info.resetsAt } : {}) }
          : null
      )
    }
    throw new LlmHttpError(
      readableError(res.status, res.statusText, text),
      res.status,
      classifyProviderFailure({ kind: req.kind, status: res.status, text })
    )
  }

  const ctype = res.headers.get('content-type') ?? ''
  const gen = res.headers.get('x-generation-id')
  if (gen) acc.generationId = gen
  if (!res.body) throw new Error('Resposta sem corpo.')
  const anthropic = !responses && (req.kind === 'anthropic' || req.api === 'messages')
  const apply = responses ? applyResponsesEvent : anthropic ? applyAnthropicEvent : applyChunk
  if (ctype.includes('application/json')) {
    if (responses) {
      const text = await readText(res)
      chatgptLog(`resposta sem stream (${ctype}): ${text}`)
      throw new Error(`O ChatGPT respondeu sem stream: ${text.slice(0, 300)}`)
    }
    // Provider ignorou stream:true — resposta completa em JSON.
    const j = (await res.json()) as Record<string, unknown>
    if (anthropic) applyAnthropicMessage(acc, j)
    else applyChunk(acc, j)
    acc.completed = true
    onUpdate()
    return acc
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let done = false
  const onAbort = (): void => {
    void reader.cancel().catch(() => {})
  }
  sig.addEventListener('abort', onAbort, { once: true })
  // assinatura ChatGPT: linha do tempo do stream para o log (tipos de evento, quantos, quando o 1º
  // chegou e quantas leituras do corpo) — diz se o servidor mandou aos pedaços ou tudo no fim
  const timeline = responses ? new StreamTimeline(t0) : null
  try {
    while (!done) {
      const { value, done: rdone } = await reader.read()
      kick()
      if (sig.aborted) throw new DOMException('Aborted', 'AbortError')
      if (rdone) break
      timeline?.read()
      buf += decoder.decode(value, { stream: true })
      let nl: number
      let changed = false
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).replace(/\r$/, '')
        buf = buf.slice(nl + 1)
        if (!line || line.startsWith(':')) continue // comentários (": OPENROUTER PROCESSING")
        if (!line.startsWith('data:')) continue // `event: …` (Anthropic: o tipo também vem no JSON)
        const data = line.slice(5).trim()
        if (data === '[DONE]') {
          done = true
          break
        }
        let chunk: Record<string, unknown>
        try {
          chunk = JSON.parse(data)
        } catch {
          continue
        }
        if (responses) {
          timeline?.event(chunk.type)
          applyChatgptEvent(acc, chunk, providerId)
        } else apply(acc, chunk)
        changed = true
        if (anthropic && chunk.type === 'message_stop') {
          done = true
          break
        }
        if (responses && responsesEnded(acc)) {
          done = true
          break
        }
      }
      if (changed) onUpdate()
    }
    if (sig.aborted) throw new DOMException('Aborted', 'AbortError')
    // Responses: só `response.completed`/`incomplete` diz que acabou — fim do body antes = falha
    if (responses && !responsesEnded(acc)) {
      chatgptLog(
        `stream sem conclusão (${buf.trim() ? `sobra: ${buf.slice(0, 2000)}` : 'sem sobra'})`
      )
      throw new Error('A resposta do ChatGPT foi cortada antes de terminar (stream sem conclusão).')
    }
    if (responses) chatgptQuota(providerId, { ok: true })
    acc.completed = true
    return acc
  } finally {
    sig.removeEventListener('abort', onAbort)
    if (done) void reader.cancel().catch(() => {})
    if (timeline)
      chatgptLog(
        `stream ${responsesEnded(acc) ? 'concluído' : sig.aborted ? 'interrompido' : 'com falha'} (${String(req.body.model)}): ${timeline.summary()}`
      )
  }
}

/**
 * Linha do tempo de um stream da assinatura ChatGPT (só tipos, contagens e tempos — nada do
 * conteúdo): "1ª leitura +0,4 s · 37 leituras · response.output_text.delta×120 (+2,1 s…+9,8 s) …".
 * Tudo chegando numa leitura só, no fim, = o servidor segurou a saída.
 */
class StreamTimeline {
  private reads = 0
  private firstRead = 0
  private types = new Map<string, { n: number; first: number; last: number }>()
  private t0: number
  constructor(t0: number) {
    this.t0 = t0
  }
  read(): void {
    if (!this.reads++) this.firstRead = Date.now()
  }
  event(type: unknown): void {
    const k = typeof type === 'string' ? type.slice(0, 80) : '(sem tipo)'
    const now = Date.now()
    const s = this.types.get(k)
    if (s) {
      s.n++
      s.last = now
    } else if (this.types.size < 40) this.types.set(k, { n: 1, first: now, last: now })
  }
  summary(): string {
    const at = (t: number): string => `+${((t - this.t0) / 1000).toFixed(1).replace('.', ',')} s`
    const evs = [...this.types].map(
      ([k, s]) => `${k}×${s.n} (${at(s.first)}${s.n > 1 ? `…${at(s.last)}` : ''})`
    )
    return `${this.reads ? `1ª leitura ${at(this.firstRead)}` : 'sem leitura'} · ${this.reads} leituras · ${evs.join(' · ') || 'nenhum evento'}`
  }
}

/**
 * Assinatura ChatGPT: cabeçalhos da resposta → cota (família `x-<limite>-primary-…` do Codex) e,
 * na 1ª resposta de cada provedor nesta execução, o registro dos cabeçalhos que interessam ao
 * diagnóstico (cota/retenção/ids — nunca Authorization, que é do pedido).
 */
function observeChatgptHeaders(providerId: string, res: Response): void {
  const h: Record<string, string> = {}
  res.headers.forEach((v, k) => (h[k.toLowerCase()] = v))
  const windows = chatgptQuotaFromHeaders(h)
  if (windows.length) chatgptQuota(providerId, { windows })
  // retenção da saída por segurança (`x-codex-safety-buffering-*` no Codex): toda vez
  const buffering = Object.entries(h).filter(([k]) => k.includes('safety-buffering'))
  if (buffering.length)
    chatgptLog(
      `safety_buffering (cabeçalho) ${buffering.map(([k, v]) => `${k}: ${v}`).join(' | ')}`
    )
  if (!headersLogged.has(providerId)) {
    headersLogged.add(providerId)
    const shown = Object.entries(h)
      .filter(([k]) => LOGGED_HEADER.test(k))
      .map(([k, v]) => `${k}: ${v.slice(0, 200)}`)
    const others = Object.keys(h).filter((k) => !LOGGED_HEADER.test(k))
    chatgptLog(
      `HTTP ${res.status} cabeçalhos — ${shown.join(' | ') || '(nenhum de cota)'}${others.length ? ` · outros: ${others.join(', ')}` : ''}`
    )
  }
}

/** Evento SSE da assinatura ChatGPT: aplica, entrega a cota/sinais e registra o erro cru. */
function applyChatgptEvent(
  acc: StreamAccumulator,
  ev: Record<string, unknown>,
  providerId: string | undefined
): void {
  try {
    applyResponsesEvent(acc, ev)
  } catch (e) {
    if (e instanceof ChatgptStreamError) {
      chatgptLog(`erro no stream: ${e.raw || '(sem corpo)'}`)
      if (e.limit === 'usage')
        chatgptQuota(providerId, {
          limitReached: e.info.resetsAt ? { resetsAt: e.info.resetsAt } : {}
        })
    }
    throw e
  }
  const windows = takeResponsesQuota(acc)
  if (windows) chatgptQuota(providerId, { windows })
  for (const s of takeResponsesSignals(acc)) chatgptLog(s)
}

/**
 * Custo de uma geração do OpenRouter pelo `GET {baseUrl}/generation?id=` (grátis) — para a Messages
 * API, cujo stream pode não trazer `usage.cost`. A geração demora um pouco a aparecer (404 no
 * começo, ou `total_cost: 0` com 0 tokens enquanto não fecha): tenta de novo nos intervalos dados.
 * null = não deu (sem custo; nunca lança).
 */
export async function fetchGenerationCost(
  baseUrl: string,
  headers: Record<string, string>,
  id: string,
  opts: { waits?: number[]; fetchImpl?: typeof fetch; signal?: AbortSignal } = {}
): Promise<number | null> {
  const f = opts.fetchImpl ?? fetch
  const url = `${baseUrl.replace(/\/+$/, '')}/generation?id=${encodeURIComponent(id)}`
  for (const wait of opts.waits ?? [800, 1600, 3200, 6400]) {
    if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    if (opts.signal?.aborted) return null
    try {
      const res = await f(url, { headers, signal: AbortSignal.timeout(15_000) })
      if (res.status === 404) continue
      if (!res.ok) return null
      const d = ((await res.json()) as { data?: Record<string, unknown> })?.data ?? {}
      const c = d.total_cost
      // geração ainda não fechada: o OpenRouter devolve total_cost 0 com 0 tokens (visto no smoke)
      const tokens = Number(d.tokens_prompt ?? 0) + Number(d.tokens_completion ?? 0)
      if (c === 0 && !tokens) continue
      return typeof c === 'number' && Number.isFinite(c) ? c : null
    } catch {
      return null
    }
  }
  return null
}

/** Emissor com throttle (~40ms) para drafts / saída parcial. */
export function throttle(
  fn: () => void,
  ms = 40
): { call: () => void; flush: () => void; cancel: () => void } {
  let timer: NodeJS.Timeout | null = null
  let dirty = false
  return {
    call() {
      dirty = true
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        if (dirty) {
          dirty = false
          fn()
        }
      }, ms)
    },
    flush() {
      if (timer) clearTimeout(timer)
      timer = null
      if (dirty) {
        dirty = false
        fn()
      }
    },
    cancel() {
      if (timer) clearTimeout(timer)
      timer = null
      dirty = false
    }
  }
}
