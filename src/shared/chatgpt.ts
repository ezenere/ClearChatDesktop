// ChatGPT (assinatura) — constantes e partes puras do login oficial "Sign in with ChatGPT" para apps
// locais (developers.openai.com/siwc/token-sharing-open-source, conferido em 2026-12-01) e da
// Responses API com o token do plano. O login e a chamada ficam no main (chatgpt/auth.ts,
// agent/adapters/responses.ts); aqui só o que o renderer e os testes também usam.
//
// 2026-12-07 (uso real: um limite do plano virou "ChatGPT: erro desconhecido"; a cota não aparecia):
// o erro é lido de qualquer formato (`chatgptErrorInfo` — corpo HTTP com `error`/`detail`, evento
// SSE `error` com os campos no topo OU aninhados em `error` como o Codex lê, `response.failed` com
// `response.error`), o limite é reconhecido pelo código/tipo/HTTP 429 com quando volta, e a cota
// vem dos cabeçalhos/eventos de rate limit que o Codex CLI lê (`chatgptQuotaFromHeaders`/
// `chatgptQuotaFromEvent` — a rota do plano não tem endpoint de uso documentado).
import type { EngineQuotaWindow, ModelInfo, ReasoningEffort } from './types'

export const CHATGPT_ISSUER = 'https://auth.openai.com'
export const CHATGPT_AUTHORIZE_PATH = '/api/accounts/authorize'
export const CHATGPT_TOKEN_PATH = '/api/accounts/oauth/token'
export const CHATGPT_RESOURCE = 'https://api.openai.com/v1'
/** Escopo que autoriza usar o plano (um id_token válido sozinho não basta). */
export const CHATGPT_DIRECT_SCOPE = 'chatgpt.tokens.use.direct'
export const CHATGPT_SCOPES = `openid profile email offline_access resource.invoke ${CHATGPT_DIRECT_SCOPE}`
/** Cliente do 1º login (registro dinâmico); o emitido (`oaiapp_…`) vale dali em diante. */
export const CHATGPT_DYNAMIC_CLIENT = 'dynamic_agent_client'
/** Nome sugerido na tela de consentimento da OpenAI (o usuário pode trocar lá). */
export const CHATGPT_AGENT_NAME = 'ClearChat'
/** Caminho do callback em 127.0.0.1 (o esquema, o host e o caminho não podem mudar entre logins). */
export const CHATGPT_CALLBACK_PATH = '/auth/callback'
/**
 * Namespace das tools na Responses API (a rota do plano exige tools agrupadas). Nome neutro: o
 * modelo vê `tools`.
 */
export const CHATGPT_NAMESPACE = 'tools'

/** Estado do login deste computador num provedor ChatGPT (o que o renderer mostra). */
export interface ChatgptLoginStatus {
  loggedIn: boolean
  email?: string
  /** O login existe, mas a renovação falhou de vez — precisa entrar de novo. */
  expired?: boolean
}

/**
 * Texto do limite de uso do plano (diretrizes de UI da OpenAI: apontar para ChatGPT → Configurações
 * → Uso; o limite pode ser do plano ou só deste app — não presumir o plano inteiro esgotado).
 */
export function chatgptUsageLimitText(back?: string): string {
  return `Limite de uso da assinatura ChatGPT atingido${back ? ` — volta ${back}` : ''}. Veja o uso em chatgpt.com/settings/usage (o limite pode ser do plano ou só deste app) e, enquanto isso, troque de modelo neste chat.`
}

/** Erros da rota do plano (página "Errors and recovery") → texto pt-BR. */
export function chatgptErrorText(
  code: string | undefined,
  message?: string,
  param?: string
): string {
  const detail = message ? ` (${message})` : ''
  switch (code) {
    case 'subscription_sharing_usage_limit_exceeded':
      return chatgptUsageLimitText()
    case 'subscription_sharing_user_not_eligible':
      return `Esta conta ou workspace do ChatGPT não pode usar o plano por aqui${detail}.`
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable':
      return `O ChatGPT não conseguiu conferir o uso da assinatura agora — tente de novo em instantes${detail}.`
    case 'subscription_sharing_unsupported_capability':
      return `A assinatura ChatGPT não aceita algo deste pedido${param ? ` (${param})` : ''}${detail}.`
    case 'subscription_sharing_route_not_supported':
      return `Rota não suportada pela assinatura ChatGPT${detail}.`
    case 'subscription_sharing_invalid_user':
      return `O ChatGPT não validou a sua conta${detail}. Se continuar, entre de novo em Configurações → Provedores.`
    case 'chatpass_v2_scope_not_authorized':
    case 'chatpass_v2_invalid_authorization_context':
      return `O login do ChatGPT não autoriza esta operação${detail}.`
    default:
      return `ChatGPT: ${message || code || 'a resposta falhou sem detalhes'}`
  }
}

/** Códigos com texto próprio em `chatgptErrorText`. */
const KNOWN_CODES = new Set([
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_user_not_eligible',
  'subscription_sharing_usage_unavailable',
  'subscription_sharing_user_unavailable',
  'subscription_sharing_unsupported_capability',
  'subscription_sharing_route_not_supported',
  'subscription_sharing_invalid_user',
  'chatpass_v2_scope_not_authorized',
  'chatpass_v2_invalid_authorization_context'
])

// ---------------- erro de qualquer formato ----------------

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim()
    ? v.trim()
    : typeof v === 'number' && Number.isFinite(v)
      ? String(v)
      : undefined
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined
}

/** Campos do erro da rota do plano, lidos de qualquer formato (os que vierem). */
export interface ChatgptErrorInfo {
  code?: string
  /** `error.type` (ex.: `usage_limit_reached`) — nunca o tipo do evento SSE. */
  type?: string
  message?: string
  param?: string
  /** epoch ms em que o limite volta (quando o servidor diz). */
  resetsAt?: number
  planType?: string
}

/** "try again in 11.054s" / "try again in 2h 30m" → ms (só o texto do servidor diz). */
export function retryDelayFromText(text: string): number | undefined {
  const m =
    /try again in\s*((?:\d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\b[\s,]*(?:and\s+)?)+)/i.exec(
      text
    )
  if (!m) return undefined
  let ms = 0
  for (const p of m[1].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
    const v = Number(p[1])
    const u = p[2].toLowerCase()
    ms +=
      u === 'ms' || u.startsWith('milli')
        ? v
        : u.startsWith('s')
          ? v * 1000
          : u.startsWith('m')
            ? v * 60_000
            : u.startsWith('h')
              ? v * 3_600_000
              : v * 86_400_000
  }
  return ms > 0 ? ms : undefined
}

/** Tipos que vêm em `type` mas são do evento SSE/objeto, não do erro. */
const NOT_ERROR_TYPE = /^(error|response(\..*)?)$/

/**
 * Lê o erro de um corpo HTTP já parseado (`{error:{…}}`, `{detail:"…"|{…}}`, `{error:"…"}`) ou de
 * um evento SSE (`error` com os campos no topo — referência da API — ou em `error` — como o Codex
 * lê; `response.failed` com `response.error`). Reset: `resets_at` (epoch s), `resets_in_seconds`, ou
 * "try again in …" no texto. Campos ausentes ficam de fora.
 */
export function chatgptErrorInfo(raw: unknown, now = Date.now()): ChatgptErrorInfo {
  const info: ChatgptErrorInfo = {}
  if (typeof raw === 'string') {
    if (raw.trim()) info.message = raw.trim()
    return info
  }
  if (!isObj(raw)) return info
  const resp = isObj(raw.response) ? raw.response : undefined
  const layers: Obj[] = []
  for (const v of [raw.error, resp?.error, raw.detail]) if (isObj(v)) layers.push(v)
  layers.push(raw)
  for (const l of layers) {
    info.code ??= str(l.code)
    const t = str(l.type)
    if (t && !NOT_ERROR_TYPE.test(t)) info.type ??= t
    info.message ??= str(l.message)
    info.param ??= str(l.param)
    info.planType ??= str(l.plan_type)
    if (info.resetsAt == null) {
      const at = num(l.resets_at)
      const inS = num(l.resets_in_seconds) ?? num(l.reset_after_seconds)
      if (at != null && at > 0) info.resetsAt = at < 1e12 ? at * 1000 : at
      else if (inS != null && inS >= 0) info.resetsAt = now + inS * 1000
    }
  }
  // texto solto: `{"error": "…"}`, `{"detail": "…"}`
  info.message ??= str(raw.error) ?? str(raw.detail) ?? str(resp?.error)
  if (info.resetsAt == null && info.message) {
    const d = retryDelayFromText(info.message)
    if (d != null) info.resetsAt = now + d
  }
  return info
}

const USAGE_LIMIT = new Set([
  'subscription_sharing_usage_limit_exceeded',
  'usage_limit_reached',
  'usage_limit_exceeded',
  'insufficient_quota'
])
const RATE_LIMIT = new Set([
  'rate_limit_exceeded',
  'rate_limit_error',
  'slow_down',
  'too_many_requests'
])

/**
 * Limite atingido? `usage` = cota do plano/app (código do plano, `usage_limit_reached` do Codex,
 * HTTP 429 da rota do plano — "Errors and recovery" dá 429 = limite de uso); `rate` = muitos pedidos
 * seguidos (limite por minuto, passa sozinho). null = outro erro.
 */
export function chatgptLimitKind(info: ChatgptErrorInfo, status?: number): 'usage' | 'rate' | null {
  const ids = [info.code, info.type].filter((x): x is string => !!x)
  if (ids.some((x) => USAGE_LIMIT.has(x))) return 'usage'
  if (ids.some((x) => RATE_LIMIT.has(x))) return 'rate'
  const msg = info.message ?? ''
  // 429 sem código: o texto do limite por minuto ("Rate limit reached … per min") é taxa; o resto
  // (inclusive um "Too Many Requests" seco) é o limite de uso, como a rota do plano documenta
  if (status === 429)
    return /rate limit|requests per|tokens per|per min/i.test(msg) && !/usage limit/i.test(msg)
      ? 'rate'
      : 'usage'
  if (/usage limit|limite de uso/i.test(msg)) return 'usage'
  return null
}

/** Quando volta, em pt-BR: "em 12 min", "às 17:42 (em 2 h 5 min)", "08/12 às 03:00 (em 10 h)". */
export function chatgptResetPhrase(at: number, now = Date.now()): string {
  const ms = at - now
  if (ms < 60_000) return 'em menos de 1 min'
  const min = Math.round(ms / 60_000)
  if (min < 60) return `em ${min} min`
  const rel =
    min < 48 * 60
      ? `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`
      : `${Math.round(min / 1440)} dias`
  const d = new Date(at)
  const hm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  const sameDay = d.toDateString() === new Date(now).toDateString()
  const day = sameDay
    ? ''
    : `${d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' })} `
  return `${day}às ${hm} (em ${rel})`
}

/** Corpo/evento cru encurtado para aparecer no texto quando não há campo legível. */
const clip = (s: string | undefined, n = 300): string | undefined => {
  const t = s?.replace(/\s+/g, ' ').trim()
  return t ? (t.length > n ? `${t.slice(0, n)}…` : t) : undefined
}

/**
 * Texto pt-BR de um erro da rota do plano. Limite de uso → o texto do limite com quando volta (se o
 * servidor disse); limite de taxa → "tente de novo …"; códigos conhecidos → o texto deles; senão a
 * mensagem/código/corpo cru (encurtado). "Sem detalhes" só quando não veio NENHUM texto.
 */
export function chatgptErrorMessage(
  info: ChatgptErrorInfo,
  opts: { status?: number; raw?: string; event?: string; now?: number } = {}
): string {
  const now = opts.now ?? Date.now()
  const back = info.resetsAt && info.resetsAt > now ? chatgptResetPhrase(info.resetsAt, now) : ''
  const limit = chatgptLimitKind(info, opts.status)
  if (limit === 'usage') return chatgptUsageLimitText(back)
  if (limit === 'rate')
    return `O ChatGPT recusou por excesso de pedidos seguidos (limite de taxa${info.message ? `: ${clip(info.message, 200)}` : ''}). Tente de novo ${back || 'em instantes'}.`
  const id = info.code ?? info.type
  if (id && KNOWN_CODES.has(id)) return chatgptErrorText(id, info.message, info.param)
  if (info.message && !id) {
    if (opts.status === 401)
      return `O ChatGPT não aceitou o login (${info.message}). Confira a conta em Configurações → Provedores.`
    if (opts.status === 403) return `O ChatGPT bloqueou o pedido (${info.message}).`
    if (opts.status === 503)
      return `ChatGPT indisponível agora (${info.message}) — tente de novo em instantes.`
  }
  const http = opts.status ? ` (HTTP ${opts.status})` : ''
  const text = info.message
    ? `${info.message}${id ? ` [${id}${info.param ? ` · ${info.param}` : ''}]` : ''}`
    : (id ?? clip(opts.raw))
  if (text) return `ChatGPT${http}: ${text}`
  return `ChatGPT: a resposta falhou sem detalhes${http}${opts.event ? ` (evento ${opts.event})` : ''}.`
}

/** Tira do texto de log o que parecer credencial (Bearer, JWT, campos *_token). */
export function redactSecrets(s: string): string {
  return s
    .replace(/(Bearer\s+)[\w\-.~+/=]+/gi, '$1[…]')
    .replace(/eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, '[jwt]')
    .replace(/("(?:access|refresh|id)_token"\s*:\s*")[^"]*"/gi, '$1[…]"')
}

// ---------------- cota (cabeçalhos/eventos de rate limit) ----------------

/** O que um turno da assinatura ChatGPT diz da cota (main → engines/quota.ts). */
export interface ChatgptQuotaUpdate {
  /** Janelas lidas dos cabeçalhos/eventos do turno. */
  windows?: EngineQuotaWindow[]
  /** Limite de uso atingido (erro do plano) — quando volta, se o servidor disse. */
  limitReached?: { resetsAt?: number }
  /** Um turno terminou bem: a marca de limite atingido de antes sai. */
  ok?: boolean
}

/** Id da janela "limite atingido" (sem janela dos cabeçalhos com 100%). */
export const CHATGPT_LIMIT_WINDOW = 'limit'

/** Rótulo de uma janela pelos minutos (300 → "5 h", 1440 → "dia", 10080 → "semana"). */
function windowLabel(min: number | undefined, slot: 'primary' | 'secondary'): string {
  if (!min || min <= 0) return slot === 'primary' ? 'curta' : 'longa'
  if (min < 60) return `${min} min`
  if (min < 1440) return `${Math.round((min / 60) * 10) / 10} h`.replace('.', ',')
  if (min === 1440) return 'dia'
  if (min === 10080) return 'semana'
  if (min >= 40320 && min <= 44640) return 'mês'
  return `${Math.round(min / 1440)} dias`
}

function quotaWindow(
  limit: string,
  slot: 'primary' | 'secondary',
  used: number,
  minutes: number | undefined,
  resetsAt: number | undefined,
  name?: string
): EngineQuotaWindow {
  // janela curta (até 1 dia, ou a primária sem duração) → anel de fora ("sessão")
  const short = minutes ? minutes <= 1440 : slot === 'primary'
  const base = windowLabel(minutes, slot)
  return {
    id: `${short ? 'session' : 'window'}:${limit}:${slot}`,
    label: limit === 'codex' ? base : `${base} (${name || limit.replace(/_/g, ' ')})`,
    usedPercent: Math.max(0, Math.min(100, Math.round(used * 10) / 10)),
    ...(resetsAt ? { resetsAt } : {})
  }
}

/**
 * Cabeçalhos de rate limit da família do Codex CLI (codex-rs/codex-api/src/rate_limits.rs):
 * `x-<limite>-primary|secondary-used-percent`, `-window-minutes`, `-reset-at` (epoch s) ou
 * `-reset-after-seconds` (versões antigas), `x-<limite>-limit-name`. Nomes em minúsculas.
 */
export function chatgptQuotaFromHeaders(
  headers: Record<string, string>,
  now = Date.now()
): EngineQuotaWindow[] {
  const out: EngineQuotaWindow[] = []
  const h = (k: string): string | undefined => headers[k]
  for (const key of Object.keys(headers).sort()) {
    const m = /^x-(.+)-(primary|secondary)-used-percent$/.exec(key)
    if (!m) continue
    const [, prefix, slot] = m as unknown as [string, string, 'primary' | 'secondary']
    const used = num(h(key))
    if (used == null) continue
    const minutes = num(h(`x-${prefix}-${slot}-window-minutes`))
    const at = num(h(`x-${prefix}-${slot}-reset-at`))
    const after = num(h(`x-${prefix}-${slot}-reset-after-seconds`))
    const resetsAt =
      at != null && at > 0
        ? at < 1e12
          ? at * 1000
          : at
        : after != null
          ? now + after * 1000
          : undefined
    // como o Codex: 0% sem duração nem reset não diz nada
    if (used === 0 && !minutes && resetsAt == null) continue
    const limit = prefix.toLowerCase().replace(/-/g, '_')
    out.push(quotaWindow(limit, slot, used, minutes, resetsAt, h(`x-${prefix}-limit-name`)))
  }
  return out
}

/** Evento SSE `codex.rate_limits` (`rate_limits.primary|secondary` com `used_percent`…). */
export function chatgptQuotaFromEvent(ev: unknown, now = Date.now()): EngineQuotaWindow[] {
  if (!isObj(ev) || !isObj(ev.rate_limits)) return []
  const rl = ev.rate_limits
  const limit = (str(ev.metered_limit_name) ?? str(ev.limit_name) ?? 'codex')
    .toLowerCase()
    .replace(/-/g, '_')
  const out: EngineQuotaWindow[] = []
  for (const slot of ['primary', 'secondary'] as const) {
    const w = rl[slot]
    if (!isObj(w)) continue
    const used = num(w.used_percent)
    if (used == null) continue
    const at = num(w.reset_at) ?? num(w.resets_at)
    const after = num(w.reset_after_seconds) ?? num(w.resets_in_seconds)
    const resetsAt =
      at != null && at > 0
        ? at < 1e12
          ? at * 1000
          : at
        : after != null
          ? now + after * 1000
          : undefined
    out.push(quotaWindow(limit, slot, used, num(w.window_minutes), resetsAt))
  }
  return out
}

const isEffort = (v: unknown): v is ReasoningEffort =>
  typeof v === 'string' && ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(v)

/**
 * `GET {api}/models` com o token do plano → os modelos com `visibility: "list"`, na ordem do
 * servidor (`slug` vai como `model`; `display_name` é o nome). Campos além desses são lidos só se
 * vierem (esforços, janela, modalidades).
 */
export function parseChatgptModels(json: unknown): ModelInfo[] {
  const list = (json as { models?: unknown })?.models
  if (!Array.isArray(list)) return []
  const out: ModelInfo[] = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const m = raw as Record<string, unknown>
    if (m.visibility !== 'list' || typeof m.slug !== 'string' || !m.slug) continue
    const levels = Array.isArray(m.supported_reasoning_levels)
      ? (m.supported_reasoning_levels as unknown[])
          .map((l) => (l && typeof l === 'object' ? (l as { effort?: unknown }).effort : l))
          .filter(isEffort)
      : []
    const ctx =
      typeof m.context_window === 'number' && m.context_window > 0 ? m.context_window : undefined
    const modalities = Array.isArray(m.input_modalities)
      ? (m.input_modalities as unknown[]).filter((x): x is string => typeof x === 'string')
      : undefined
    out.push({
      id: m.slug,
      name: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.slug,
      ...(ctx ? { contextLength: ctx } : {}),
      supportsTools: true,
      ...(modalities?.length ? { inputModalities: modalities } : {}),
      ...(levels.length ? { supportedParams: ['reasoning_effort'] } : {}),
      ...(levels.length
        ? {
            reasoning: {
              efforts: levels,
              ...(isEffort(m.default_reasoning_level)
                ? { defaultEffort: m.default_reasoning_level }
                : {})
            }
          }
        : {})
    })
  }
  return out
}
