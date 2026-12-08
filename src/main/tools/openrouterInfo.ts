// Saldo e uso da conta OpenRouter para a linha de situação do `list_models` (pedido do usuário
// 2026-12-08). Duas rotas, documentadas em https://openrouter.ai/docs/api/api-reference/api-keys/
// get-current-api-key e …/credits/get-remaining-credits:
//   GET {base}/key      → `data.{ limit, limit_remaining, limit_reset, usage, usage_daily,
//                          usage_weekly, usage_monthly, free_model_daily_requests, … }` — a chave
//                          comum serve;
//   GET {base}/credits  → `data.{ total_credits, total_usage }` — SÓ com management key: 403 com a
//                          comum, e aí o saldo simplesmente não aparece (guardado por 1 h, sem
//                          repetir o pedido a cada leitura).
// Cache de 2 min por chave (inclusive a falha — "falha = omite", sem martelar), timeout de 5 s por
// pedido, nunca loga a chave nem os cabeçalhos. Sem Electron: `fetch` entra por injeção (testado com
// um servidor falso local em e2e/providerStatus.test.ts — nunca a API real).
import { createHash } from 'crypto'

export interface OpenRouterInfo {
  /** Limite de gasto da chave em US$ (null/ausente = sem limite) e quanto resta dele. */
  keyLimit?: number
  keyRemaining?: number
  /** `daily` | `weekly` | `monthly` — de quanto em quanto o limite da chave zera. */
  keyReset?: string
  /** Gasto da chave (US$): total e por dia/semana/mês (UTC). */
  usage?: number
  usageDaily?: number
  usageWeekly?: number
  usageMonthly?: number
  /** Pedidos grátis do dia (modelos `:free`). */
  freeRequests?: { limit: number; remaining: number }
  /** Só com management key: créditos comprados e gastos da conta (US$). */
  credits?: { total: number; used: number }
}

export interface OpenRouterReaderOptions {
  fetch?: typeof fetch
  timeoutMs?: number
  ttlMs?: number
  /** Quanto tempo se lembra de que a chave não pode ler /credits (403/401). */
  creditsRetryMs?: number
  now?: () => number
}

const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined

/** `data` do /key → o que interessa (campos ausentes ou de outro tipo ficam de fora). */
export function parseKeyInfo(body: unknown): OpenRouterInfo | null {
  const d = (body as { data?: Record<string, unknown> } | null)?.data
  if (!d || typeof d !== 'object') return null
  const out: OpenRouterInfo = {}
  const limit = num(d.limit)
  const remaining = num(d.limit_remaining)
  if (limit != null) {
    out.keyLimit = limit
    if (remaining != null) out.keyRemaining = remaining
    if (typeof d.limit_reset === 'string' && d.limit_reset) out.keyReset = d.limit_reset
  }
  for (const [from, to] of [
    ['usage', 'usage'],
    ['usage_daily', 'usageDaily'],
    ['usage_weekly', 'usageWeekly'],
    ['usage_monthly', 'usageMonthly']
  ] as const) {
    const v = num(d[from])
    if (v != null) out[to] = v
  }
  const free = d.free_model_daily_requests as Record<string, unknown> | null | undefined
  if (free && typeof free === 'object') {
    const fl = num(free.limit)
    const fr = num(free.remaining)
    if (fl != null && fr != null) out.freeRequests = { limit: fl, remaining: fr }
  }
  return Object.keys(out).length ? out : null
}

/** `data` do /credits → `{ total, used }`. */
export function parseCredits(body: unknown): OpenRouterInfo['credits'] | undefined {
  const d = (body as { data?: Record<string, unknown> } | null)?.data
  const total = num(d?.total_credits)
  const used = num(d?.total_usage)
  return total != null && used != null ? { total, used } : undefined
}

export type OpenRouterReader = (
  baseUrl: string,
  headers: Record<string, string>
) => Promise<OpenRouterInfo | null>

export function createOpenRouterReader(o: OpenRouterReaderOptions = {}): OpenRouterReader {
  const f = o.fetch ?? fetch
  const timeoutMs = o.timeoutMs ?? 5_000
  const ttl = o.ttlMs ?? 2 * 60_000
  const creditsRetry = o.creditsRetryMs ?? 3_600_000
  const now = o.now ?? Date.now
  const cache = new Map<string, { at: number; info: OpenRouterInfo | null }>()
  const inflight = new Map<string, Promise<OpenRouterInfo | null>>()
  /** Chaves sem acesso ao /credits → quando tentar de novo. */
  const noCredits = new Map<string, number>()

  /** GET → corpo JSON, ou o status (número) quando não é 2xx, ou null (rede/timeout/JSON ruim). */
  const get = async (url: string, headers: Record<string, string>): Promise<unknown> => {
    try {
      const res = await f(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) return res.status
      return await res.json()
    } catch {
      return null
    }
  }

  const fetchInfo = async (
    base: string,
    headers: Record<string, string>,
    id: string
  ): Promise<OpenRouterInfo | null> => {
    const wantCredits = (noCredits.get(id) ?? 0) <= now()
    const [key, credits] = await Promise.all([
      get(`${base}/key`, headers),
      wantCredits ? get(`${base}/credits`, headers) : Promise.resolve(null)
    ])
    const info: OpenRouterInfo = typeof key === 'object' && key ? (parseKeyInfo(key) ?? {}) : {}
    if (credits === 401 || credits === 403) noCredits.set(id, now() + creditsRetry)
    else if (typeof credits === 'object' && credits) {
      const c = parseCredits(credits)
      if (c) info.credits = c
    }
    return Object.keys(info).length ? info : null
  }

  return (baseUrl, headers) => {
    const base = baseUrl.replace(/\/+$/, '')
    // a chave só entra no hash — nunca é guardada nem escrita em log
    const id = createHash('sha256')
      .update(`${base}\n${JSON.stringify(headers)}`)
      .digest('hex')
    const hit = cache.get(id)
    if (hit && now() - hit.at < ttl) return Promise.resolve(hit.info)
    const running = inflight.get(id)
    if (running) return running
    const p = fetchInfo(base, headers, id)
      .catch(() => null)
      .then((info) => {
        cache.set(id, { at: now(), info })
        return info
      })
      .finally(() => inflight.delete(id))
    inflight.set(id, p)
    return p
  }
}
