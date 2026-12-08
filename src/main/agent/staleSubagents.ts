// Subagentes parados há muito tempo apagam-se sozinhos (pedido do usuário 2026-12-08, item D): na
// varredura do início do app e uma vez por dia com o app aberto (`janitor.ts`). Aqui só a ESCOLHA —
// pura sobre o banco (testada em e2e/staleSubagents.test.ts com um banco em memória); apagar é o
// caminho normal de exclusão de sessão (`runner.deleteSessionTrees`: aborta, cancela aprovações e
// fila, `sessionsRepo.delete` → tombstone do sync, JSONL do Claude Code e worktree saem junto).
//
// Um subagente (profundidade ≥ 1) só entra se TODAS valerem, para ele e para todos os descendentes:
//   1. nenhuma atividade há MAIS de `STALE_SUBAGENT_MS` (30 dias): a última mensagem dele e a dos
//      descendentes (sem mensagem: a criação da sessão);
//   2. não está rodando nem esperando — status `running`, `awaiting_approval`, `awaiting_input`,
//      `awaiting_retry` ou `waiting`, ou execução ativa neste processo (`isRunning`);
//   3. o resultado já foi entregue ao pai ou não há resultado pendente (`hasPendingResult`: execução
//      que terminou e o callback ainda não foi enviado/tomado, ou callback na fila do pai);
//   4. o chat é deste computador — hospedado aqui, local ou só ao vivo aqui (`isLocalChat`): dois
//      aparelhos nunca apagam o mesmo subagente.
// As raízes são as sessões que entram cujo pai não entra (a subárvore inteira vai junto).
import type Database from 'better-sqlite3'
import type { SessionStatus } from '@shared/types'

/** Parado há mais que isso (30 dias) = apaga. */
export const STALE_SUBAGENT_MS = 30 * 24 * 3_600_000

/** Status em que a sessão está ocupada: não se apaga. */
export const BUSY_SESSION_STATUSES: readonly SessionStatus[] = [
  'running',
  'awaiting_approval',
  'awaiting_input',
  'awaiting_retry',
  'waiting'
]

/** O que se sabe da última execução de uma subsessão (`subagents.ts` → `Report`). */
export interface ReportLike {
  dropped: boolean
  outcome?: unknown
  claimed: boolean
  callbackSent: boolean
}

/**
 * O resultado deste subagente ainda não chegou ao pai? Sim se a última execução não terminou, ou
 * terminou e o callback não foi enviado nem tomado (wait_subagents/message_subagent), ou o callback
 * ainda está na fila do pai. Execução apagada (`dropped`) não reporta nada.
 */
export function resultPending(
  sessionId: string,
  rep: ReportLike | undefined,
  parentQueue: readonly { meta?: { kind?: string; subSessionId?: string } }[]
): boolean {
  if (rep && !rep.dropped && (!rep.outcome || !(rep.claimed || rep.callbackSent))) return true
  return parentQueue.some(
    (q) => q.meta?.kind === 'subagent-callback' && q.meta.subSessionId === sessionId
  )
}

export interface StaleInput {
  conn: Database.Database
  now: number
  maxIdleMs?: number
  /** Há uma execução desta sessão neste processo. */
  isRunning: (sessionId: string) => boolean
  /** O resultado desta sessão ainda não chegou ao pai (callback por enviar, ou na fila do pai). */
  hasPendingResult: (sessionId: string) => boolean
  /** O chat é deste computador (hospedado aqui, local ou só ao vivo aqui). */
  isLocalChat: (chatId: string) => boolean
}

export interface StaleRoot {
  chatId: string
  /** A raiz a apagar (a subárvore vai junto). */
  rootId: string
  /** Ela e todos os descendentes. */
  ids: string[]
}

interface Row {
  id: string
  chat_id: string
  parent_session_id: string | null
  depth: number
  status: string
  created_at: number
  last_msg: number | null
}

export function findStaleSubagents(i: StaleInput): StaleRoot[] {
  const cutoff = i.now - (i.maxIdleMs ?? STALE_SUBAGENT_MS)
  const rows = i.conn
    .prepare(
      `SELECT s.id, s.chat_id, s.parent_session_id, s.depth, s.status, s.created_at,
              (SELECT MAX(m.created_at) FROM messages m WHERE m.session_id = s.id) AS last_msg
         FROM sessions s`
    )
    .all() as Row[]
  const byId = new Map(rows.map((r) => [r.id, r]))
  const kids = new Map<string, Row[]>()
  for (const r of rows) {
    if (!r.parent_session_id) continue
    const list = kids.get(r.parent_session_id) ?? []
    list.push(r)
    kids.set(r.parent_session_id, list)
  }

  const localChat = new Map<string, boolean>()
  const isLocal = (chatId: string): boolean => {
    let v = localChat.get(chatId)
    if (v === undefined) {
      try {
        v = i.isLocalChat(chatId)
      } catch {
        v = false // sem certeza de quem hospeda: não apaga
      }
      localChat.set(chatId, v)
    }
    return v
  }

  /** Subárvore (a própria sessão e descendentes), sem ciclos. */
  const subtree = (id: string): Row[] => {
    const out: Row[] = []
    const seen = new Set<string>()
    const visit = (x: string): void => {
      if (seen.has(x)) return
      seen.add(x)
      const r = byId.get(x)
      if (r) out.push(r)
      for (const c of kids.get(x) ?? []) visit(c.id)
    }
    visit(id)
    return out
  }

  const verdict = new Map<string, boolean>()
  const qualifies = (r: Row): boolean => {
    const known = verdict.get(r.id)
    if (known !== undefined) return known
    let ok = r.depth >= 1 && isLocal(r.chat_id)
    if (ok) {
      for (const x of subtree(r.id)) {
        const last = Math.max(x.created_at, x.last_msg ?? 0)
        if (
          last >= cutoff ||
          BUSY_SESSION_STATUSES.includes(x.status as SessionStatus) ||
          i.isRunning(x.id) ||
          i.hasPendingResult(x.id)
        ) {
          ok = false
          break
        }
      }
    }
    verdict.set(r.id, ok)
    return ok
  }

  const roots: StaleRoot[] = []
  for (const r of rows) {
    if (!qualifies(r)) continue
    const parent = r.parent_session_id ? byId.get(r.parent_session_id) : undefined
    if (parent && qualifies(parent)) continue
    roots.push({ chatId: r.chat_id, rootId: r.id, ids: subtree(r.id).map((x) => x.id) })
  }
  return roots
}
