// Anéis da cota da assinatura (Claude Code / Antigravity / ChatGPT — 2026-12-04, "um círculo dentro
// do outro: dentro o da semana e fora o da sessão; só semanal/mensal → só o de fora"): qual janela
// vai em cada anel. Puro — testes em e2e/chatUi.test.ts e e2e/chatgpt.test.ts.
import type { EngineQuota, EngineQuotaWindow } from '@shared/types'

/**
 * Janela curta ("sessão": as 5 h do Claude, o dia do Antigravity) × longa (semana, mês). Pelo id
 * que o main dá (`five_hour`/`session`; `daily-0`) e, sem ele, pelo rótulo ("5 h", "dia").
 */
export function isSessionWindow(w: Pick<EngineQuotaWindow, 'id' | 'label'>): boolean {
  if (/^(five_hour|session|daily)\b/.test(w.id)) return true
  return /^(\d+ ?h|dia|sessão)$/i.test(w.label.trim())
}

export interface QuotaRingsPlan {
  /** Anel de fora: a sessão; sem limite de sessão, a janela longa. */
  outer: EngineQuotaWindow
  /** Anel de dentro: a janela longa (só quando também há sessão). */
  inner: EngineQuotaWindow | null
}

/** Mais usada de um grupo (ex.: "semana" e "semana (Opus)" → a que está mais perto do limite). */
function top(ws: readonly EngineQuotaWindow[]): EngineQuotaWindow {
  return ws.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a))
}

export function quotaRings(windows: readonly EngineQuotaWindow[]): QuotaRingsPlan | null {
  if (!windows.length) return null
  const session = windows.filter(isSessionWindow)
  const long = windows.filter((w) => !isSessionWindow(w))
  if (session.length && long.length) return { outer: top(session), inner: top(long) }
  return { outer: top(windows), inner: null }
}

/** Nível de cor de um percentual usado (0–100): ≥ 95 perigo, ≥ 80 aviso. */
export function quotaLevel(usedPercent: number): 'ok' | 'warn' | 'danger' {
  return usedPercent >= 95 ? 'danger' : usedPercent >= 80 ? 'warn' : 'ok'
}

/**
 * Leitura a guardar no estado: a mais nova (pelo `at`) e nunca uma sem janelas — o retorno do
 * pedido e o evento podem chegar em qualquer ordem. null = fica a atual. Exceção: a assinatura
 * ChatGPT (`providerId`) publica lista vazia de propósito (a marca de "limite" saiu e não há
 * cabeçalhos de cota) — essa apaga.
 */
export function newerQuota(
  cur: EngineQuota | undefined,
  q: EngineQuota | null
): EngineQuota | null {
  if (!q || (!q.windows.length && !q.providerId)) return null
  return cur && cur.at > q.at ? null : q
}

/** Chave da cota no estado: o motor; ChatGPT por provedor (cada um é um login). */
export const quotaKey = (q: Pick<EngineQuota, 'kind' | 'providerId'>): string =>
  q.kind === 'chatgpt' ? `chatgpt:${q.providerId ?? ''}` : q.kind

/** "às 21:50" (hoje) ou "dom. 05:00" (outro dia). */
export function quotaResetAt(t: number, now = Date.now()): string {
  const d = new Date(t)
  const hm = d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  return d.toDateString() === new Date(now).toDateString()
    ? `às ${hm}`
    : `${d.toLocaleDateString('pt-BR', { weekday: 'short' })} ${hm}`
}

/** "há 5 min" / "há 3 h" / "há 2 dias" (menos de 1 min → "agora"). */
export function quotaAge(at: number, now = Date.now()): string {
  const min = Math.floor((now - at) / 60_000)
  if (min < 1) return 'agora'
  if (min < 60) return `há ${min} min`
  const h = Math.floor(min / 60)
  if (h < 24) return `há ${h} h`
  const d = Math.floor(h / 24)
  return `há ${d} ${d === 1 ? 'dia' : 'dias'}`
}

/**
 * Texto curto da cota (linha do provedor em Configurações → Provedores): as janelas dos anéis, com
 * quando volta (esgotada) ou renova (≥ 80%) — ex.: "5 h: 100% · volta às 21:50 · semana: 9%". Lida
 * há mais de 5 min → "· lida há 3 h" no fim. Sem janelas → ''.
 */
export function quotaSummary(q: Pick<EngineQuota, 'windows' | 'at'>, now = Date.now()): string {
  const plan = quotaRings(q.windows)
  if (!plan) return ''
  const parts: string[] = []
  for (const w of plan.inner ? [plan.outer, plan.inner] : [plan.outer]) {
    parts.push(`${w.label}: ${Math.round(w.usedPercent)}%`)
    if (w.resetsAt && w.resetsAt > now && w.usedPercent >= 80)
      parts.push(`${w.usedPercent >= 100 ? 'volta' : 'renova'} ${quotaResetAt(w.resetsAt, now)}`)
  }
  if (now - q.at > 5 * 60_000) parts.push(`lida ${quotaAge(q.at, now)}`)
  return parts.join(' · ')
}
