// Sessões nativas dos motores (engine_sessions) que somem junto com uma sessão/chat do ClearChat:
// os ids são lidos ANTES do cascade (`ON DELETE CASCADE` de `sessions` leva a linha embora) e
// entregues a quem apaga o que o motor guardou no disco (`setNativeSessionRemover`, ligado em
// `janitor.ts`: o JSONL do Claude Code, a conversa do Antigravity). Só o banco aqui — o módulo não
// importa Electron nem fs (testado em e2e/nativeSessions.test.ts com um banco em memória).
import type Database from 'better-sqlite3'

/** Uma sessão nativa de um motor: `engine` = `engine_sessions.engine`, `id` = `native_session_id`. */
export interface NativeRef {
  engine: string
  id: string
}

type Row = { engine: string; native_session_id: string }
const refs = (rows: Row[]): NativeRef[] =>
  rows.map((r) => ({ engine: r.engine, id: r.native_session_id }))

/** Melhor esforço: banco sem a tabela (esquema antigo, testes) ou erro de leitura = nada a apagar. */
function safe(fn: () => NativeRef[]): NativeRef[] {
  try {
    return fn()
  } catch (e) {
    console.error('[clearchat] ler sessões nativas', e)
    return []
  }
}

/** As sessões nativas dessas sessões e de todos os descendentes (a árvore que o cascade leva). */
export function nativeRefsOfSessions(db: Database.Database, rootIds: string[]): NativeRef[] {
  return safe(() => {
    const out: NativeRef[] = []
    const stmt = db.prepare(
      `WITH RECURSIVE tree(id) AS (
       SELECT id FROM sessions WHERE id = ?
       UNION
       SELECT s.id FROM sessions s JOIN tree t ON s.parent_session_id = t.id
     )
     SELECT e.engine AS engine, e.native_session_id AS native_session_id
       FROM engine_sessions e WHERE e.session_id IN (SELECT id FROM tree)`
    )
    for (const id of rootIds) out.push(...refs(stmt.all(id) as Row[]))
    return out
  })
}

/** As sessões nativas de todas as sessões de um chat. */
export function nativeRefsOfChat(db: Database.Database, chatId: string): NativeRef[] {
  return safe(() =>
    refs(
      db
        .prepare(
          `SELECT e.engine AS engine, e.native_session_id AS native_session_id
             FROM engine_sessions e
             JOIN sessions s ON s.id = e.session_id WHERE s.chat_id = ?`
        )
        .all(chatId) as Row[]
    )
  )
}

/** Todo id de sessão nativa que alguma linha de `engine_sessions` ainda usa (de qualquer motor). */
export function usedNativeIds(db: Database.Database): Set<string> {
  const rows = db.prepare('SELECT native_session_id AS id FROM engine_sessions').all() as {
    id: string
  }[]
  return new Set(rows.map((r) => r.id))
}

type Remover = (refs: NativeRef[]) => void | Promise<void>
let remover: Remover | null = null

/** Liga quem apaga as sessões nativas (o app, na inicialização). Sem ninguém ligado, nada é apagado. */
export function setNativeSessionRemover(fn: Remover | null): void {
  remover = fn
}

/**
 * Entrega ao apagador as sessões nativas de uma sessão/chat que acabou de ser apagado. Melhor
 * esforço: nunca lança e não espera. Roda no próximo ciclo (`setImmediate`), depois que a transação
 * em que o `DELETE` aconteceu (o aplicador do sync apaga dentro de uma) terminou — se ela voltou
 * atrás, as linhas de `engine_sessions` voltaram e o apagador as encontra em uso (nada some).
 */
export function releaseNativeSessions(list: NativeRef[]): void {
  const fn = remover
  if (!list.length || !fn) return
  setImmediate(() => {
    try {
      void Promise.resolve(fn(list)).catch((e) =>
        console.error('[clearchat] apagar sessões nativas', e)
      )
    } catch (e) {
      console.error('[clearchat] apagar sessões nativas', e)
    }
  })
}
