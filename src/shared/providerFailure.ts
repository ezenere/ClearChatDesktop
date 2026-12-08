// Falha do provedor (protocolo 1.23.0, §4.3.8 "Falha do provedor" — pedido do usuário 2026-12-07:
// "quando ele falhasse por falta de créditos, só a mensagem de créditos; quando falha por limite de
// sessão, ele fala também quando é o horário de reinício"). Classifica o erro de uma chamada em
// `credit` (a conta do provedor sem crédito/saldo) ou `limit` (o limite de uso de uma assinatura
// acabou), com quando volta e a janela, se o texto ou a cota dizem. Rate limit comum (429 por
// minuto, que passa com nova tentativa) NÃO é nenhum dos dois. PURO (main e celular vendorado): só
// texto, status e `Intl` — nada de rede, banco ou Electron. Textos reais conferidos em
// e2e/modelNotices.test.ts.
import type { EngineQuotaWindow, ProviderFailure } from './types'
import { retryDelayFromText } from './chatgpt'

/** Tipos de provedor de assinatura (o erro de cota deles é `limit`, nunca `credit`). */
const SUBSCRIPTION_KINDS = new Set(['claude-code', 'antigravity', 'chatgpt'])

/** Conta sem crédito/saldo (APIs pagas por uso). */
const CREDIT_PATTERNS = [
  /credit balance is too low/i, // Anthropic: HTTP 400 invalid_request_error
  /\binsufficient[_ ]quota\b/i, // OpenAI: código do erro 429
  /insufficient (?:credits?|balance|funds)/i, // OpenRouter 402 e afins
  /requires more credits/i, // OpenRouter 402 ("…or fewer max_tokens")
  /can only afford/i,
  /\bout of credits\b/i,
  /payment required/i,
  /billing[_ ]hard[_ ]limit/i,
  /saldo insuficiente|sem cr[eé]dito/i
]

/**
 * "You exceeded your current quota, please check your plan and billing details" — o texto do
 * `insufficient_quota` da OpenAI. O Gemini usa a MESMA frase no limite por minuto do plano grátis
 * (com "retry in …"/"per minute"): esse é rate limit comum.
 */
const QUOTA_TEXT = /exceeded your current quota/i
const PER_MINUTE = /per.?min|PerMinute|retry in \d|retryDelay|retry_delay|free_tier_requests/i

/** Limite de uso de assinatura (motores e ChatGPT). */
const SUBSCRIPTION_LIMIT = [
  /you['’]?ve hit your [\w -]*limit/i, // Claude Code (2.1.x): "You've hit your 5-hour limit · resets …"
  /usage limit reached/i, // Claude Code antigo ("Claude AI usage limit reached|<epoch>"), Codex
  /\busage limit\b/i,
  /you['’]?re out of (?:extra )?usage/i, // Claude Code: créditos extras da assinatura acabaram
  /out of usage credits/i,
  // o texto pt-BR do ChatGPT (@shared/chatgpt). NÃO o prefixo do friendlyError/friendlyAgyError
  // ("Limite da assinatura Claude atingido: …"): ele também cobre "rate limit", que não é limite
  /limite de uso da assinatura/i,
  /quota (?:exceeded|exhausted)|resource[_ ]exhausted|\bexhausted\b/i, // Antigravity
  /limit reached/i,
  /\bout of credits\b/i
]

/** Claude Code: nome do limite no texto → janela (F6e do CLI 2.1.337: "5-hour limit", …). */
const CLAUDE_WINDOWS: [RegExp, string][] = [
  [/5-hour limit|session limit/i, '5 h'],
  [/opus limit/i, 'semana (Opus)'],
  [/sonnet limit/i, 'semana (Sonnet)'],
  [/fable limit/i, 'semana (Fable)'],
  [/weekly limit/i, 'semana'],
  [/monthly (?:spend )?limit/i, 'mês']
]

export interface FailureInput {
  /** Tipo do provedor (`providerKind`): assinatura → `limit`; API → `credit`. */
  kind?: string | null
  /** Status HTTP, quando houve resposta. */
  status?: number | null
  /** Texto do erro: o corpo cru da resposta ou a mensagem legível (quanto mais cru, melhor). */
  text: string
  /** Fuso do host (para horários sem fuso no texto). */
  timeZone?: string
  now?: number
}

/**
 * Classifica a falha de uma chamada (§4.3.8). null = outro erro (rede, contexto, 429 comum, 5xx…).
 * `resetsAt`/`window` saem do texto quando ele diz (Claude Code: "resets 9:50pm (America/Sao_Paulo)";
 * "try again in 2h"; data ISO); senão quem chama completa com a cota (`limitFromQuota`).
 */
export function classifyProviderFailure(input: FailureInput): ProviderFailure | null {
  const text = input.text ?? ''
  const now = input.now ?? Date.now()
  const kind = input.kind ?? ''
  if (SUBSCRIPTION_KINDS.has(kind)) {
    if (!SUBSCRIPTION_LIMIT.some((re) => re.test(text))) return null
    const out: ProviderFailure = { kind: 'limit' }
    const at = resetFromText(text, now, input.timeZone)
    if (at != null) out.resetsAt = at
    const w = CLAUDE_WINDOWS.find(([re]) => re.test(text))?.[1]
    if (w) out.window = w
    return out
  }
  if (input.status === 402) return { kind: 'credit' }
  if (CREDIT_PATTERNS.some((re) => re.test(text))) return { kind: 'credit' }
  if (QUOTA_TEXT.test(text) && !PER_MINUTE.test(text)) return { kind: 'credit' }
  return null
}

/**
 * Quando o limite volta, pelo texto do erro (ms desde a época). Formatos:
 * - Claude Code 2.1.x: "resets 9:50pm (America/Sao_Paulo)", "resets 9pm (…)", "resets Dec 12, 9am
 *   (…)", "resets Jan 2, 2027, 9:30am (…)" (relógio de 12 h no fuso entre parênteses — sem fuso, o
 *   do host);
 * - Claude Code antigo: "Claude AI usage limit reached|1765238400" (segundos);
 * - "try again in 2h 30m" / "resets in 45 minutes";
 * - data ISO ("resets at 2026-12-08T03:00:00Z").
 */
export function resetFromText(
  text: string,
  now = Date.now(),
  timeZone?: string
): number | undefined {
  const pipe = /limit reached\|(\d{9,13})/i.exec(text)
  if (pipe) {
    const n = Number(pipe[1])
    return n < 1e12 ? n * 1000 : n
  }
  const clock =
    /resets?\s+(?:at\s+)?(?:([A-Z][a-z]{2})\w*\.?\s+(\d{1,2}),?\s+(?:(\d{4}),?\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?(?:\s*\(([^)\s]+)\))?/i.exec(
      text
    )
  if (clock) {
    const [, mon, day, year, hh, mm, ap, tz] = clock
    let h = Number(hh) % 12
    if (ap.toLowerCase() === 'p') h += 12
    const zone = tz && validZone(tz) ? tz : (timeZone ?? hostZone())
    const at = zonedClock(now, zone, {
      ...(mon
        ? { month: MONTHS.indexOf(mon.slice(0, 3).toLowerCase()) + 1, day: Number(day) }
        : {}),
      ...(year ? { year: Number(year) } : {}),
      hour: h,
      minute: mm ? Number(mm) : 0
    })
    if (at != null) return at
  }
  const iso = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/.exec(
    text
  )
  if (iso && /reset|again|until|volta/i.test(text)) {
    const t = Date.parse(iso[1])
    if (Number.isFinite(t)) return t
  }
  const rel = /resets? in\s+((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+)?)+)/i.exec(text)
  const d = retryDelayFromText(rel ? `try again in ${rel[1]}` : text)
  if (d != null && d >= 60_000) return now + d
  return undefined
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** Fuso IANA do host (o do processo). */
export function hostZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function validZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

interface Parts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

/** Data/hora de parede de `t` no fuso `tz` (relógio de 24 h). */
export function zonedParts(t: number, tz: string): Parts {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
  const p: Record<string, number> = {}
  for (const x of f.formatToParts(new Date(t)))
    if (x.type !== 'literal') p[x.type] = Number(x.value)
  return {
    year: p.year,
    month: p.month,
    day: p.day,
    hour: p.hour === 24 ? 0 : p.hour,
    minute: p.minute,
    second: p.second
  }
}

/** Hora de parede no fuso → ms desde a época (ajuste pelo deslocamento do fuso naquele instante). */
function wallToEpoch(p: Omit<Parts, 'second'>, tz: string): number {
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute)
  let t = wall
  for (let i = 0; i < 3; i++) {
    const z = zonedParts(t, tz)
    const off = Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second) - t
    const next = wall - off
    if (next === t) break
    t = next
  }
  return t
}

/**
 * O próximo instante com esse relógio no fuso: só hora → hoje (ou amanhã, se já passou); com dia e
 * mês sem ano → este ano (ou o que vem, se já passou faz mais de um dia). undefined = fuso inválido.
 */
function zonedClock(
  now: number,
  tz: string,
  c: { year?: number; month?: number; day?: number; hour: number; minute: number }
): number | undefined {
  try {
    const today = zonedParts(now, tz)
    if (c.month && c.month > 0 && c.day) {
      let t = wallToEpoch(
        { year: c.year ?? today.year, month: c.month, day: c.day, hour: c.hour, minute: c.minute },
        tz
      )
      if (!c.year && t < now - 86_400_000)
        t = wallToEpoch(
          { year: today.year + 1, month: c.month, day: c.day, hour: c.hour, minute: c.minute },
          tz
        )
      return t
    }
    let t = wallToEpoch({ ...today, hour: c.hour, minute: c.minute }, tz)
    // já passou (com folga de 1 min para o arredondamento do texto): é amanhã
    if (t < now - 60_000) {
      const tomorrow = zonedParts(t + 86_400_000, tz)
      t = wallToEpoch({ ...tomorrow, hour: c.hour, minute: c.minute }, tz)
    }
    return t
  } catch {
    return undefined
  }
}

/**
 * Quando o limite volta pela cota conhecida da assinatura (as janelas do chip — @shared/types
 * EngineQuotaWindow): a janela esgotada (≥ 100%) que volta por último. A janela sintética "limite" do
 * ChatGPT (sem nome) dá só a hora. null = nenhuma janela esgotada.
 */
export function limitFromQuota(
  windows: readonly EngineQuotaWindow[] | null | undefined,
  now = Date.now()
): Pick<ProviderFailure, 'resetsAt' | 'window'> | null {
  const full = (windows ?? []).filter((w) => w.usedPercent >= 100)
  if (!full.length) return null
  const ahead = full.filter((w) => (w.resetsAt ?? 0) > now)
  const pick = (ahead.length ? ahead : full).reduce((a, b) =>
    (b.resetsAt ?? 0) > (a.resetsAt ?? 0) ? b : a
  )
  return {
    ...(pick.resetsAt ? { resetsAt: pick.resetsAt } : {}),
    ...(pick.label && pick.id !== 'limit' && pick.label !== 'limite' ? { window: pick.label } : {})
  }
}

/** Completa a falha `limit` com a cota (o que o texto não trouxe). */
export function withQuotaHint(
  f: ProviderFailure,
  windows: readonly EngineQuotaWindow[] | null | undefined,
  now = Date.now()
): ProviderFailure {
  if (f.kind !== 'limit' || (f.resetsAt != null && f.window)) return f
  const q = limitFromQuota(windows, now)
  if (!q) return f
  return {
    ...f,
    ...(f.resetsAt == null && q.resetsAt != null ? { resetsAt: q.resetsAt } : {}),
    ...(!f.window && q.window ? { window: q.window } : {})
  }
}

/** Confere o formato de `failure` vindo de outro escritor (sync): inválido → undefined. */
export function parseProviderFailure(v: unknown): ProviderFailure | undefined {
  if (!v || typeof v !== 'object') return undefined
  const o = v as Record<string, unknown>
  if (o.kind !== 'credit' && o.kind !== 'limit') return undefined
  const at = typeof o.resetsAt === 'number' && Number.isFinite(o.resetsAt) ? o.resetsAt : undefined
  const w =
    typeof o.window === 'string' && o.window.trim() ? o.window.trim().slice(0, 40) : undefined
  return { kind: o.kind, ...(at != null ? { resetsAt: at } : {}), ...(w ? { window: w } : {}) }
}
