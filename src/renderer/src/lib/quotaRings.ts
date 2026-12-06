// Anéis da cota da assinatura (Claude Code / Antigravity — 2026-12-04, "um círculo dentro do
// outro: dentro o da semana e fora o da sessão; só semanal/mensal → só o de fora"): qual janela vai
// em cada anel. Puro — testes em e2e/chatUi.test.ts.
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
 * pedido e o evento podem chegar em qualquer ordem. null = fica a atual.
 */
export function newerQuota(
  cur: EngineQuota | undefined,
  q: EngineQuota | null
): EngineQuota | null {
  if (!q || !q.windows.length) return null
  return cur && cur.at > q.at ? null : q
}
