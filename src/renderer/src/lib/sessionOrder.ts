// Ordem do seletor de sessões (pedido do usuário 2026-12-08: "ordenar esta lista dos mais recentes
// para os mais antigos" e os parados num grupo recolhido). Puro, testado em e2e/sessionOrder.test.ts.
// - A principal (profundidade 0) fica no topo.
// - Os subagentes de 1º nível vêm do mais recente para o mais antigo pela atividade da SUBÁRVORE (a
//   mensagem mais recente dele ou de um descendente; sem ela, a criação). Os filhos de cada um, idem.
// - Parado há mais de 24 h (a subárvore inteira sem atividade e nada ocupado nela) vai para o grupo
//   "Mais antigos", na mesma ordem. Ocupado nunca é antigo.
import type { Session } from '@shared/types'

/** Sem atividade há mais que isso = "Mais antigos". */
export const OLD_SESSION_MS = 24 * 3_600_000

export interface SessionOrder {
  /** A principal (e sessões de profundidade 0), na ordem de criação. */
  roots: Session[]
  /** Subagentes de 1º nível com atividade recente ou ocupados — do mais recente ao mais antigo. */
  recent: Session[]
  /** Subagentes de 1º nível parados há mais de 24 h — do mais recente ao mais antigo. */
  old: Session[]
  /** Filhos de cada sessão de subagente, do mais recente ao mais antigo. */
  children: Map<string, Session[]>
  /** Atividade da subárvore de cada sessão (ms). */
  activityOf: Map<string, number>
}

export function orderSessions(
  list: readonly Session[],
  activity: Readonly<Record<string, number>>,
  now: number,
  busy: (s: Session) => boolean,
  oldMs = OLD_SESSION_MS
): SessionOrder {
  const byId = new Map(list.map((s) => [s.id, s]))
  const kids = new Map<string, Session[]>()
  for (const s of list) {
    if (!s.parentSessionId || !byId.has(s.parentSessionId)) continue
    const arr = kids.get(s.parentSessionId) ?? []
    arr.push(s)
    kids.set(s.parentSessionId, arr)
  }

  // atividade e "ocupado" da subárvore (sem ciclos)
  const act = new Map<string, number>()
  const hot = new Map<string, boolean>()
  const visit = (s: Session, seen: Set<string>): void => {
    if (act.has(s.id) || seen.has(s.id)) return
    seen.add(s.id)
    let a = Math.max(s.createdAt, activity[s.id] ?? 0)
    let b = busy(s)
    for (const k of kids.get(s.id) ?? []) {
      visit(k, seen)
      a = Math.max(a, act.get(k.id) ?? 0)
      b = b || (hot.get(k.id) ?? false)
    }
    act.set(s.id, a)
    hot.set(s.id, b)
  }
  for (const s of list) visit(s, new Set())

  const newestFirst = (a: Session, b: Session): number =>
    (act.get(b.id) ?? 0) - (act.get(a.id) ?? 0) || b.createdAt - a.createdAt

  const children = new Map<string, Session[]>()
  for (const [id, arr] of kids) children.set(id, [...arr].sort(newestFirst))

  const roots = list.filter((s) => s.depth === 0)
  // 1º nível: filho de uma principal, ou subagente cujo pai não está na lista (órfão)
  const top = list
    .filter((s) => {
      if (s.depth === 0) return false
      const p = s.parentSessionId ? byId.get(s.parentSessionId) : undefined
      return !p || p.depth === 0
    })
    .sort(newestFirst)
  const isOld = (s: Session): boolean =>
    !hot.get(s.id) && (act.get(s.id) ?? s.createdAt) < now - oldMs
  return {
    roots,
    recent: top.filter((s) => !isOld(s)),
    old: top.filter(isOld),
    children,
    activityOf: act
  }
}

/** A sessão `id` está dentro da subárvore de `root` (ela mesma inclusive)? */
export function inSubtree(
  order: Pick<SessionOrder, 'children'>,
  root: Session,
  id: string
): boolean {
  if (root.id === id) return true
  return (order.children.get(root.id) ?? []).some((k) => inSubtree(order, k, id))
}
