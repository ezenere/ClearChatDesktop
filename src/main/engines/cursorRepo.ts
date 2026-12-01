// Persistência do cursor dos motores (engine_sessions — local, não sincroniza).
import { getDb } from '../db'
import { isEngineKind } from '@shared/providerKinds'
import type { EngineCursor } from './cursor'

export const engineCursors = {
  get(sessionId: string): EngineCursor | null {
    const r = getDb()
      .prepare(
        'SELECT engine, native_session_id, last_message_id FROM engine_sessions WHERE session_id = ?'
      )
      .get(sessionId) as
      { engine: string; native_session_id: string; last_message_id: string } | undefined
    if (!r || !isEngineKind(r.engine)) return null
    return {
      engine: r.engine,
      nativeSessionId: r.native_session_id,
      lastMessageId: r.last_message_id
    }
  },
  set(sessionId: string, c: EngineCursor): void {
    getDb()
      .prepare(
        `INSERT INTO engine_sessions (session_id, engine, native_session_id, last_message_id, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET engine = excluded.engine,
           native_session_id = excluded.native_session_id,
           last_message_id = excluded.last_message_id, updated_at = excluded.updated_at`
      )
      .run(sessionId, c.engine, c.nativeSessionId, c.lastMessageId, Date.now())
  },
  delete(sessionId: string): void {
    getDb().prepare('DELETE FROM engine_sessions WHERE session_id = ?').run(sessionId)
  }
}
