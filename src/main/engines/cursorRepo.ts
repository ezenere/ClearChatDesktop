// Persistência do cursor dos motores (engine_sessions — local, não sincroniza).
import { getDb } from '../db'
import { isEngineKind } from '@shared/providerKinds'
import type { EngineCursor } from './cursor'

export const engineCursors = {
  get(sessionId: string): EngineCursor | null {
    const r = getDb()
      .prepare(
        'SELECT engine, native_session_id, last_message_id, prompt_hash FROM engine_sessions WHERE session_id = ?'
      )
      .get(sessionId) as
      | {
          engine: string
          native_session_id: string
          last_message_id: string
          prompt_hash: string | null
        }
      | undefined
    if (!r || !isEngineKind(r.engine)) return null
    return {
      engine: r.engine,
      nativeSessionId: r.native_session_id,
      lastMessageId: r.last_message_id,
      ...(r.prompt_hash ? { promptHash: r.prompt_hash } : {})
    }
  },
  set(sessionId: string, c: EngineCursor): void {
    getDb()
      .prepare(
        `INSERT INTO engine_sessions (session_id, engine, native_session_id, last_message_id, updated_at, prompt_hash)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET engine = excluded.engine,
           native_session_id = excluded.native_session_id,
           last_message_id = excluded.last_message_id, updated_at = excluded.updated_at,
           prompt_hash = excluded.prompt_hash`
      )
      .run(
        sessionId,
        c.engine,
        c.nativeSessionId,
        c.lastMessageId,
        Date.now(),
        c.promptHash ?? null
      )
  },
  delete(sessionId: string): void {
    getDb().prepare('DELETE FROM engine_sessions WHERE session_id = ?').run(sessionId)
  }
}
