// Migrações idempotentes de dados (cada uma roda uma vez — flag em settings —, numa transação; sem
// Electron — testáveis com um banco temporário, better-sqlite3): tool `bash` renomeada para `shell`;
// tools de processos renomeadas para as do shell (protocolo 1.24.0).
import type Database from 'better-sqlite3'
import { migrateConfigJson, migrateMessageJson, migrateMetaJson } from '@shared/toolRename'

export const TOOL_SHELL_RENAME_FLAG = 'migration.toolShellRename'

export interface ToolRenameStats {
  skipped: boolean
  messages: number
  metas: number
  chats: number
  presets: number
}

export function migrateToolShellRename(conn: Database.Database): ToolRenameStats {
  const stats: ToolRenameStats = { skipped: false, messages: 0, metas: 0, chats: 0, presets: 0 }
  const flag = conn.prepare('SELECT value FROM settings WHERE key = ?').get(TOOL_SHELL_RENAME_FLAG)
  if (flag) return { ...stats, skipped: true }
  const tx = conn.transaction(() => {
    const msgs = conn
      .prepare(
        `SELECT id, message_json, meta_json FROM messages WHERE message_json LIKE '%"bash"%' OR meta_json LIKE '%"bash"%'`
      )
      .all() as { id: string; message_json: string; meta_json: string }[]
    const updMsg = conn.prepare('UPDATE messages SET message_json = ? WHERE id = ?')
    const updMeta = conn.prepare('UPDATE messages SET meta_json = ? WHERE id = ?')
    for (const r of msgs) {
      const m = migrateMessageJson(r.message_json)
      if (m) {
        updMsg.run(m, r.id)
        stats.messages++
      }
      const meta = migrateMetaJson(r.meta_json)
      if (meta) {
        updMeta.run(meta, r.id)
        stats.metas++
      }
    }
    for (const [table, key] of [
      ['chats', 'chats'],
      ['presets', 'presets']
    ] as const) {
      const rows = conn
        .prepare(`SELECT id, config_json FROM ${table} WHERE config_json LIKE '%"bash"%'`)
        .all() as { id: string; config_json: string }[]
      const upd = conn.prepare(`UPDATE ${table} SET config_json = ? WHERE id = ?`)
      for (const r of rows) {
        const c = migrateConfigJson(r.config_json)
        if (c) {
          upd.run(c, r.id)
          stats[key]++
        }
      }
    }
    conn
      .prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
      .run(TOOL_SHELL_RENAME_FLAG, 'true')
  })
  tx()
  return stats
}

// ---------------- protocolo 1.24.0: tools de processos → tools do shell ----------------

export const SHELL_JOB_TOOLS_FLAG = 'migration.shellJobTools'

export interface ShellJobToolsStats {
  skipped: boolean
  chats: number
  presets: number
}

/**
 * Uma vez (flag em settings), numa transação: nas configs de chats e personas, `process_start` sai
 * (ligada, liga o `shell`), `process_logs`/`process_list`/`process_stop` → `shell_logs`/
 * `shell_list`/`shell_stop` — em `enabledTools`, `toolsFull`, `voice.tools.enabledTools` e nas
 * unidades `enabledTools.<t>`/`toolsFull.<t>` de `overrides` (@shared/toolRename →
 * migrateConfigTools). O histórico NÃO é regravado (§4.3.6: conversão só na cópia enviada). O
 * registro do servidor só muda quando o chat for salvo de novo (o alias de leitura cobre o resto).
 */
export function migrateShellJobTools(conn: Database.Database): ShellJobToolsStats {
  const stats: ShellJobToolsStats = { skipped: false, chats: 0, presets: 0 }
  const flag = conn.prepare('SELECT value FROM settings WHERE key = ?').get(SHELL_JOB_TOOLS_FLAG)
  if (flag) return { ...stats, skipped: true }
  const tx = conn.transaction(() => {
    for (const [table, key] of [
      ['chats', 'chats'],
      ['presets', 'presets']
    ] as const) {
      const rows = conn
        // `"process_…"` nas listas e `"enabledTools.process_…"` em overrides
        .prepare(
          `SELECT id, config_json FROM ${table} WHERE config_json LIKE '%process\\_%' ESCAPE '\\'`
        )
        .all() as { id: string; config_json: string }[]
      const upd = conn.prepare(`UPDATE ${table} SET config_json = ? WHERE id = ?`)
      for (const r of rows) {
        const c = migrateConfigJson(r.config_json)
        if (c) {
          upd.run(c, r.id)
          stats[key]++
        }
      }
    }
    conn
      .prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
      .run(SHELL_JOB_TOOLS_FLAG, 'true')
  })
  tx()
  return stats
}
