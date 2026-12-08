// A linha de situação de cada provedor no `list_models` (pedido do usuário 2026-12-08: o agente
// precisa saber, ANTES de lançar subagentes, se um provedor está sem crédito ou no limite) — o texto
// que o MODELO lê no cabeçalho do provedor. Puro e sem Electron (testado em
// e2e/providerStatus.test.ts): `formatProviderStatus` monta o texto de dados já lidos e
// `providerStatusLine` reúne os dados (cota em cache da assinatura, última falha ainda valendo,
// saldo/uso do OpenRouter) por dependências injetadas — o app liga as reais em `providerSituation.ts`.
//   Assinatura (claude-code, antigravity, chatgpt): janelas da cota com % e a hora de volta
//     ("5 h 34% usado (volta 18:00) · semana 64% usado (volta 11/12 08:00)"; "lida há 12 min" quando
//     passa de 5 min) e a última falha, se ainda vale ("limite de 5 h até 03:09").
//   API (anthropic, openai, local…): só a última falha ("sem crédito desde 23:05 de 07/12").
//   OpenRouter: a falha + saldo/uso que a API devolver ("saldo $12.34 de $50.00 comprados · chave:
//     restam $3.20 de $10.00/mês · uso hoje $0.45, semana $2.10, mês $5.60").
import type { EngineQuota, EngineQuotaWindow } from '@shared/types'
import { hostZone, zonedParts } from '@shared/providerFailure'
import { activeFailure, type ProviderRecord, type StoredFailure } from '../providerStatus'
import type { OpenRouterInfo } from './openrouterInfo'

const SUBSCRIPTION = new Set(['claude-code', 'antigravity', 'chatgpt'])
export const isSubscriptionKind = (kind: string): boolean => SUBSCRIPTION.has(kind)

/** Leitura da cota mais velha que isso ganha "lida há X". */
export const QUOTA_STALE_MS = 5 * 60_000
/** Sem leitura mais nova que isso, pede-se uma (no máximo `READ_TIMEOUT_MS` de espera). */
export const READ_TIMEOUT_MS = 5_000

const pad = (n: number): string => String(n).padStart(2, '0')

/** "03:09" no mesmo dia (fuso do host); outro dia: "23:05 de 07/12". */
export function fmtMoment(ts: number, now: number, timeZone?: string): string {
  const tz = timeZone ?? hostZone()
  try {
    const t = zonedParts(ts, tz)
    const n = zonedParts(now, tz)
    const hm = `${pad(t.hour)}:${pad(t.minute)}`
    return t.year === n.year && t.month === n.month && t.day === n.day
      ? hm
      : `${hm} de ${pad(t.day)}/${pad(t.month)}`
  } catch {
    return new Date(ts).toISOString()
  }
}

/** "12 min", "3 h", "2 d" (idade de uma leitura). */
export function fmtAge(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000))
  if (min < 60) return `${min} min`
  const h = Math.round(min / 60)
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} d`
}

const money = (n: number): string => {
  const a = Math.abs(n)
  const s = a >= 0.01 || a === 0 ? a.toFixed(2) : String(Number(a.toPrecision(2)))
  return `${n < 0 ? '-' : ''}$${s}`
}

function windowText(w: EngineQuotaWindow, now: number, tz?: string): string {
  // a janela já renovou desde a leitura: o % lido não vale mais
  if (w.resetsAt != null && w.resetsAt <= now) return `${w.label} renovada`
  const back = w.resetsAt != null ? ` (volta ${fmtMoment(w.resetsAt, now, tz)})` : ''
  return w.usedPercent >= 100
    ? `${w.label} esgotada${back}`
    : `${w.label} ${Math.round(w.usedPercent)}% usado${back}`
}

export function failureText(f: StoredFailure, now: number, tz?: string): string {
  if (f.kind === 'credit') return `sem crédito desde ${fmtMoment(f.at, now, tz)}`
  const win = f.window ? ` de ${f.window}` : ''
  return f.resetsAt != null
    ? `limite${win} até ${fmtMoment(f.resetsAt, now, tz)}`
    : `limite${win} atingido desde ${fmtMoment(f.at, now, tz)}`
}

const RESET_SUFFIX: Record<string, string> = { daily: '/dia', weekly: '/semana', monthly: '/mês' }

function openrouterParts(o: OpenRouterInfo): string[] {
  const parts: string[] = []
  if (o.credits) {
    const left = o.credits.total - o.credits.used
    parts.push(
      left <= 0
        ? `sem crédito (saldo ${money(left)} de ${money(o.credits.total)} comprados)`
        : `saldo ${money(left)} de ${money(o.credits.total)} comprados`
    )
  }
  if (o.keyLimit != null) {
    const per = RESET_SUFFIX[o.keyReset ?? ''] ?? ''
    parts.push(
      o.keyRemaining == null
        ? `chave: limite de ${money(o.keyLimit)}${per}`
        : o.keyRemaining <= 0
          ? `chave: limite de ${money(o.keyLimit)}${per} esgotado`
          : `chave: restam ${money(o.keyRemaining)} de ${money(o.keyLimit)}${per}`
    )
  }
  const spent = [
    o.usageDaily != null && `hoje ${money(o.usageDaily)}`,
    o.usageWeekly != null && `semana ${money(o.usageWeekly)}`,
    o.usageMonthly != null && `mês ${money(o.usageMonthly)}`
  ].filter(Boolean)
  if (spent.length) parts.push(`uso ${spent.join(', ')}`)
  else if (o.usage != null) parts.push(`uso total ${money(o.usage)}`)
  if (o.freeRequests)
    parts.push(`grátis hoje: restam ${o.freeRequests.remaining} de ${o.freeRequests.limit}`)
  return parts
}

export interface StatusInput {
  /** Tipo do provedor (`providerKind`). */
  kind: string
  now: number
  timeZone?: string
  /** O que se guardou do provedor (última falha, último sucesso). */
  record?: ProviderRecord
  /** Assinatura: a cota conhecida (null = nenhuma leitura). */
  quota?: EngineQuota | null
  /** OpenRouter: o que a API devolveu (null/ausente = nada). */
  openrouter?: OpenRouterInfo | null
}

/** A linha (sem o rótulo "situação:") ou null quando não há nada a dizer. */
export function formatProviderStatus(i: StatusInput): string | null {
  const parts: string[] = []
  const f = activeFailure(i.record, i.now)
  if (f) parts.push(failureText(f, i.now, i.timeZone))
  if (isSubscriptionKind(i.kind)) {
    const q = i.quota
    if (q?.windows.length) {
      parts.push(...q.windows.map((w) => windowText(w, i.now, i.timeZone)))
      if (i.now - q.at > QUOTA_STALE_MS) parts.push(`lida há ${fmtAge(i.now - q.at)}`)
    } else if (!f) parts.push('cota indisponível')
  } else if (i.kind === 'openrouter' && i.openrouter) parts.push(...openrouterParts(i.openrouter))
  return parts.length ? parts.join(' · ') : null
}

/** Espera `p` por no máximo `ms`: o valor, ou undefined se estourou (a promessa segue sozinha). */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      () => {
        clearTimeout(timer)
        resolve(undefined)
      }
    )
  })
}

export interface StatusProvider {
  id: string
  name: string
  /** `providerKind(provider)`. */
  kind: string
}

export interface StatusDeps {
  now?: () => number
  timeZone?: string
  record: (providerId: string) => ProviderRecord | undefined
  /** Cota guardada, SEM ler (memória/disco). */
  peekQuota: (p: StatusProvider) => EngineQuota | null
  /** Lê a cota (o cache de 2 min do app decide se vai ao CLI). */
  readQuota: (p: StatusProvider) => Promise<EngineQuota | null>
  /** Saldo/uso do OpenRouter (cache de 2 min e timeout de 5 s do próprio leitor). */
  openrouter: (p: StatusProvider) => Promise<OpenRouterInfo | null>
  /** Teto da espera por uma leitura nova (padrão 5 s). */
  readTimeoutMs?: number
}

/**
 * Reúne o que se sabe do provedor e devolve a linha. Nunca lança nem demora mais que o teto de
 * leitura (o `list_models` não pode travar): sem leitura nova a tempo, vale a cota guardada, com o
 * "lida há X"; saldo do OpenRouter que não veio é omitido.
 */
export async function providerStatusLine(
  p: StatusProvider,
  deps: StatusDeps
): Promise<string | null> {
  try {
    const now = (deps.now ?? Date.now)()
    const wait = deps.readTimeoutMs ?? READ_TIMEOUT_MS
    const input: StatusInput = {
      kind: p.kind,
      now,
      timeZone: deps.timeZone,
      record: deps.record(p.id)
    }
    if (isSubscriptionKind(p.kind)) {
      let quota = deps.peekQuota(p)
      if (!quota || now - quota.at > QUOTA_STALE_MS)
        quota = (await withTimeout(deps.readQuota(p), wait)) ?? quota
      input.quota = quota
    } else if (p.kind === 'openrouter') {
      input.openrouter = (await withTimeout(deps.openrouter(p), wait)) ?? null
    }
    return formatProviderStatus(input)
  } catch {
    return null
  }
}
