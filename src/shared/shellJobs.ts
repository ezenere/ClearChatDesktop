// Shell em segundo plano (protocolo 1.24.0 — SYNC_PROTOCOL.md §4.3.6 "Shell em segundo plano" e
// §4.3.8 "Comando em segundo plano terminado"). Puro (sem Node/Electron/DOM): o desktop e o mobile
// (vendora este arquivo) usam os mesmos textos.
// - `legacyShellCall`: as chamadas antigas (process_start/process_logs/process_list/process_stop)
//   como vão na CÓPIA enviada ao modelo — o histórico salvo não muda.
// - `shellDoneText` / `shellDoneOutput`: o `content` da mensagem `kind: 'shell-done'` (role user,
//   synthetic, `meta.shellJob`) e o trecho da saída que o card mostra.
import { SHELL_JOB_TOOL_RENAMES, type ToolName } from './types'

/** `MessageMeta.shellJob` (§4.3.8): o comando em segundo plano que terminou. */
export interface ShellJobMeta {
  /** Id do comando no chat ("p3"). */
  id: string
  name?: string
  /** ≤ SHELL_JOB_LIMITS.commandChars caracteres. */
  command: string
  exitCode: number | null
  signal?: string
  durationMs: number
  /** exit = terminou sozinho; user = Parar na UI; app-closed = o app fechou com ele rodando. */
  endedBy?: 'exit' | 'user' | 'app-closed'
  logPath?: string
}

export type ShellJobEnd = NonNullable<ShellJobMeta['endedBy']>

export const SHELL_JOB_LIMITS = {
  /** `shellJob.command`: corte do comando. */
  commandChars: 500,
  /** Últimas linhas da saída no aviso de término. */
  doneTailLines: 30,
  /** Teto de caracteres dessas linhas. */
  doneTailChars: 6000
} as const

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k)

/**
 * Argumentos de um `process_start` antigo no `shell` novo (§4.3.6): `{command, name?, wait_for?,
 * timeout_s?}` → `{command, background: true, name?, wait_for?}` (`timeout_s` e `cwd` saem — o
 * resultado guardado já diz o diretório).
 */
export function legacyShellArgs(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { command: args.command, background: true }
  if (args.name !== undefined) out.name = args.name
  if (args.wait_for !== undefined) out.wait_for = args.wait_for
  return out
}

/**
 * Chamada antiga como vai ao modelo (nome novo; `process_start` com os argumentos convertidos).
 * null = não é um nome antigo das tools de processos. Argumentos que não são um objeto JSON vão
 * como estavam.
 */
export function legacyShellCall(
  name: string,
  args: string
): { name: ToolName; arguments: string } | null {
  if (!has(SHELL_JOB_TOOL_RENAMES, name)) return null
  const to = SHELL_JOB_TOOL_RENAMES[name]
  if (name !== 'process_start') return { name: to, arguments: args }
  let v: unknown
  try {
    v = JSON.parse(args?.trim() ? args : '{}')
  } catch {
    return { name: to, arguments: args }
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { name: to, arguments: args }
  return { name: to, arguments: JSON.stringify(legacyShellArgs(v as Record<string, unknown>)) }
}

/** "45 s", "12 min 3 s", "2 h 5 min", "1 d 3 h". */
export function fmtJobDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min${s % 60 ? ` ${s % 60} s` : ''}`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} h${m % 60 ? ` ${m % 60} min` : ''}`
  return `${Math.floor(h / 24)} d${h % 24 ? ` ${h % 24} h` : ''}`
}

/** Como terminou: "código 0", "sinal SIGKILL", "encerrado pelo usuário (sinal SIGTERM)"… */
export function shellJobEndText(j: Pick<ShellJobMeta, 'exitCode' | 'signal' | 'endedBy'>): string {
  if (j.endedBy === 'app-closed') return 'encerrado porque o app fechou'
  const code =
    j.exitCode !== null ? `código ${j.exitCode}` : j.signal ? `sinal ${j.signal}` : 'sem código'
  return j.endedBy === 'user' ? `encerrado pelo usuário (${code})` : code
}

const label = (j: Pick<ShellJobMeta, 'id' | 'name'>): string =>
  `${j.id}${j.name ? ` "${j.name}"` : ''}`

/** Primeira linha do aviso (§4.3.8: começa por `[Comando em segundo plano terminou: <id>`). */
export function shellDoneHeader(j: ShellJobMeta): string {
  return `[Comando em segundo plano terminou: ${label(j)} — ${shellJobEndText(j)} · durou ${fmtJobDuration(j.durationMs)}]`
}

const OUT_START = '--- últimas linhas da saída ---'
const OUT_END = '--- fim da saída ---'

/**
 * `content` da mensagem `shell-done`: cabeçalho, avisos (`notes`), o comando, as últimas linhas da
 * saída (`tail`, já cortadas por quem chama) e onde ler o resto. `logHint` = como ler o log
 * completo (ex.: "shell_logs id=p3, read_file ou search_files").
 */
export function shellDoneText(
  j: ShellJobMeta,
  tail: string,
  opts: { logHint?: string; notes?: string[] } = {}
): string {
  const lines = [shellDoneHeader(j), ...(opts.notes ?? [])]
  lines.push(`$ ${j.command}`)
  lines.push(OUT_START, tail.replace(/\s+$/, '') || '(sem saída)', OUT_END)
  if (j.logPath)
    lines.push(`log completo: ${j.logPath}${opts.logHint ? ` — leia com ${opts.logHint}` : ''}`)
  else lines.push('[log em arquivo indisponível]')
  return lines.join('\n')
}

/** Trecho da saída de um `content` de `shell-done` (null = não tem o bloco). */
export function shellDoneOutput(content: string): string | null {
  const a = content.indexOf(`\n${OUT_START}\n`)
  if (a === -1) return null
  const from = a + OUT_START.length + 2
  const b = content.lastIndexOf(`\n${OUT_END}`)
  return content.slice(from, b >= from ? b : undefined)
}

/** O comando como vai em `shellJob.command` (≤ 500 caracteres). */
export const clipJobCommand = (command: string): string =>
  command.length > SHELL_JOB_LIMITS.commandChars
    ? `${command.slice(0, SHELL_JOB_LIMITS.commandChars - 1)}…`
    : command
