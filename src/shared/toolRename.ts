// Renomeação de tools: transformações puras usadas pelas migrações do banco (src/main/db.ts →
// migrateTools.ts) e como alias de leitura de configs (repo / personas / chats.update).
// - `bash` → `shell`: configs e histórico (mensagens e metas regravadas uma vez).
// - Protocolo 1.24.0 (§4.3.6 "Shell em segundo plano"): `process_start` → `shell`, `process_logs`
//   → `shell_logs`, `process_list` → `shell_list`, `process_stop` → `shell_stop` — só nas configs
//   (listas e unidades de `overrides`); o histórico NÃO é regravado (conversão na cópia enviada:
//   @shared/shellJobs → `legacyShellCall`).
// `search_tool` → `tool_search` (1.12.0) nunca regrava nada (alias de leitura em TOOL_ALIASES + troca
// na cópia enviada).
import {
  SHELL_JOB_TOOL_RENAMES,
  STORED_TOOL_RENAMES,
  type ChatConfig,
  type ToolName
} from './types'

/** Renomes aplicados nas configs (as listas e as unidades de `overrides`). */
const CONFIG_RENAMES: Record<string, ToolName> = {
  ...STORED_TOOL_RENAMES,
  ...SHELL_JOB_TOOL_RENAMES
}

const isOld = (t: unknown, renames: Record<string, ToolName>): boolean =>
  typeof t === 'string' && Object.prototype.hasOwnProperty.call(renames, t)

const rename = (n: unknown): unknown =>
  typeof n === 'string' && isOld(n, STORED_TOOL_RENAMES) ? STORED_TOOL_RENAMES[n] : n

/** Tools do shell em segundo plano (as que quem tinha só o `bash` ganha junto do `shell`). */
const SHELL_JOB_TOOLS: ToolName[] = ['shell_logs', 'shell_list', 'shell_stop']

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

/** Lista com nomes antigos mapeados (sem duplicatas); undefined = nada a mudar. */
function fixList(list: unknown, renames: Record<string, ToolName>): ToolName[] | undefined {
  if (!Array.isArray(list) || !list.some((t) => isOld(t, renames))) return undefined
  const out: ToolName[] = []
  for (const t of list) {
    if (typeof t !== 'string') continue
    const n = (isOld(t, renames) ? renames[t] : t) as ToolName
    if (!out.includes(n)) out.push(n)
  }
  return out
}

/** `enabledTools`: quem tinha o `bash` (anterior às tools de processos) ganha também as do shell. */
function fixEnabled(list: unknown): ToolName[] | undefined {
  const en = fixList(list, CONFIG_RENAMES)
  if (!en || !(list as unknown[]).includes('bash')) return en
  const i = en.indexOf('shell')
  const add = SHELL_JOB_TOOLS.filter((t) => !en.includes(t))
  if (i !== -1) en.splice(i + 1, 0, ...add)
  return en
}

/** `overrides`: unidades `enabledTools.<t>`/`toolsFull.<t>` com nomes antigos → atuais. */
function fixOverrides(ov: unknown): Record<string, unknown> | undefined {
  if (!isObj(ov)) return undefined
  const keys = Object.keys(ov)
  const old = (k: string): string | null => {
    const m = /^(enabledTools|toolsFull)\.(.+)$/.exec(k)
    return m && isOld(m[2], CONFIG_RENAMES) ? `${m[1]}.${CONFIG_RENAMES[m[2]]}` : null
  }
  if (!keys.some((k) => old(k))) return undefined
  // só `true` vale (leitores ignoram o resto): o nome novo fica próprio se algum dos dois era
  const out: Record<string, unknown> = {}
  for (const k of keys) {
    const to = old(k) ?? k
    if (!(to in out) || ov[k] === true) out[to] = ov[k]
  }
  return out
}

/**
 * Config (chat ou persona, parcial): nomes antigos de tools mapeados em `enabledTools`, `toolsFull`,
 * `voice.tools.enabledTools` e nas unidades de `overrides` (bash e, desde 1.24.0, as de processos)
 * e em `autoApprove`/`smartApprove.tools` (só `bash`: essas listas são do formato ≤ 0.4.0 e a
 * migração das aprovações — approvalPolicy.ts — lê os nomes antigos de processos ao convertê-las em
 * modos por item; `process_start` ali é o item Processos, não Comandos). Retorna o MESMO objeto se
 * nada mudou (útil para saber se precisa regravar).
 */
export function migrateConfigTools<T extends Partial<ChatConfig>>(cfg: T): T {
  if (!cfg || typeof cfg !== 'object') return cfg
  let out: T = cfg
  const en = fixEnabled(cfg.enabledTools)
  if (en) out = { ...out, enabledTools: en }
  const full = fixList(cfg.toolsFull, CONFIG_RENAMES)
  if (full) out = { ...out, toolsFull: full }
  const voice = cfg.voice as unknown
  const vt = isObj(voice) && isObj(voice.tools) ? voice.tools : null
  const vlist = vt ? fixList(vt.enabledTools, CONFIG_RENAMES) : undefined
  if (vt && vlist)
    out = {
      ...out,
      voice: { ...(voice as object), tools: { ...vt, enabledTools: vlist } } as never
    }
  const ov = fixOverrides((cfg as { overrides?: unknown }).overrides)
  if (ov) out = { ...out, overrides: ov }
  const aa = fixList(cfg.autoApprove, STORED_TOOL_RENAMES)
  if (aa) out = { ...out, autoApprove: aa }
  const sa = cfg.smartApprove
  const st = sa && typeof sa === 'object' ? fixList(sa.tools, STORED_TOOL_RENAMES) : undefined
  if (sa && st) out = { ...out, smartApprove: { ...sa, tools: st } }
  return out
}

/** message_json: tool_calls[].function.name antigos → atuais (só `bash`). null = nada mudou. */
export function migrateMessageJson(json: string): string | null {
  let m: unknown
  try {
    m = JSON.parse(json)
  } catch {
    return null
  }
  if (!m || typeof m !== 'object') return null
  const msg = m as { role?: string; tool_calls?: { function?: { name?: unknown } }[] }
  if (msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) return null
  let changed = false
  for (const tc of msg.tool_calls) {
    const f = tc?.function
    if (f && isOld(f.name, STORED_TOOL_RENAMES)) {
      f.name = rename(f.name) as string
      changed = true
    }
  }
  return changed ? JSON.stringify(m) : null
}

/** meta_json: campos com nome de tool (toolName) antigos → atuais (só `bash`). null = nada mudou. */
export function migrateMetaJson(json: string): string | null {
  let m: unknown
  try {
    m = JSON.parse(json)
  } catch {
    return null
  }
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null
  const meta = m as Record<string, unknown>
  let changed = false
  for (const k of ['toolName', 'tool']) {
    if (isOld(meta[k], STORED_TOOL_RENAMES)) {
      meta[k] = rename(meta[k])
      changed = true
    }
  }
  return changed ? JSON.stringify(meta) : null
}

/** config_json (chat/persona). null = nada mudou. */
export function migrateConfigJson(json: string): string | null {
  let c: unknown
  try {
    c = JSON.parse(json)
  } catch {
    return null
  }
  if (!c || typeof c !== 'object' || Array.isArray(c)) return null
  const next = migrateConfigTools(c as Partial<ChatConfig>)
  return next === c ? null : JSON.stringify(next)
}
