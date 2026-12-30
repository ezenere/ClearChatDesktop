// Comandos do `shell` em segundo plano (protocolo 1.24.0 — antes process_start/process_logs/
// process_list/process_stop): `shell` com background=true ou wait_for (startShellJob), o de primeiro
// plano que passa do timeout_ms (adoptShellJob — bash.ts) e as tools shell_logs / shell_list /
// shell_stop.
// - Escopo: CHAT (todas as sessões do chat — principal e subagentes — veem e controlam os mesmos
//   comandos; um subagente pode subir o emulador para o pai).
// - Cada comando roda no shell do usuário (shellEnv.ts) DETACHED, num process group próprio, com o
//   stdin fechado; stdout+stderr viram linhas (ANSI removido, linhas longas cortadas) num buffer
//   circular em memória (LIMITS.processBufferLines/Chars) + arquivo completo em
//   <logDir>/<chat>-<id>-<ts>.log.
// - Ciclo de vida: shell_stop (grupo inteiro; SIGKILL após ~3 s), Parar na UI, apagar o chat
//   (stopChatProcesses), fechar o app (killAllProcesses — síncrono: SIGTERM, ~300 ms, SIGKILL).
//   Windows (shellWindows.ts): sem process group nem sinais — qualquer sinal vira `taskkill /T /F`
//   na árvore; o script vai num arquivo temporário, apagado quando o processo fecha.
// - Abortar a tool (Parar) durante o wait_for só interrompe a ESPERA: o comando continua.
// - Aviso de término (§4.3.8, `shell-done`): um comando que já estava em segundo plano quando a tool
//   devolveu (`notifyOnEnd`) e termina sozinho ou é encerrado pelo usuário chama o handler do runner
//   (setShellJobEndHandler), que grava a mensagem na sessão que o iniciou e a acorda. Encerrado pelo
//   agente (shell_stop) ou com o chat apagado: sem aviso. Fechar o app: os que rodavam ficam em
//   <logDir>/shell-jobs.json e viram aviso `app-closed` no próximo início (recoverShellJobs).
// - Lista (shell_list, `processes-updated`, snapshot do sync): os que RODAM + os que terminaram
//   sozinhos (código 0 inclusive — às vezes "sucesso" era para ter sido falha —, código ≠ 0, sinal
//   que ninguém pediu, erro ao iniciar), com estado/código, para o agente conferir. Só sai da lista
//   o que foi parado DE PROPÓSITO (shell_stop, Parar na UI, fechar o app) — na hora — ou
//   dispensado (shell_stop num já encerrado). Quem saiu da lista continua no registro
//   (shell_logs pelo id) até a poda; o arquivo de log fica até o GC/apagar o chat.
import { spawn, type ChildProcess } from 'child_process'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { StringDecoder } from 'string_decoder'
import { LIMITS } from '@shared/limits'
import type { FileReader } from '@shared/tools'
import type { ProcessInfo } from '@shared/types'
import {
  clipJobCommand,
  fmtJobDuration,
  SHELL_JOB_LIMITS,
  type ShellJobEnd,
  type ShellJobMeta
} from '@shared/shellJobs'
import { bwrapAvailable, isDir, killGroup, real, sandboxBinds, shellArgv } from './bash'
import { shellLaunch, type ShellLaunch } from './shellEnv'
import { prepareWindowsRun, type WinRun } from './shellWindows'
import { setReadableProcessLogDir } from './toolOutputs'
import {
  fail,
  fmtNum,
  isInside,
  matchLines,
  maxOutputOf,
  ok,
  optBool,
  optNumber,
  optString,
  requireString,
  ToolError,
  type ToolContext,
  type ToolResult
} from './util'

const L = LIMITS
const STOP_GRACE_MS = 3000
const START_SETTLE_MS = 1000
/** Comandos encerrados guardados por chat (para shell_logs depois que saem). */
const KEEP_EXITED = 20
/** Ids podados lembrados por chat (só id → arquivo de log, para um erro útil). */
const KEEP_FORGOTTEN = 200
/** Arquivo (na pasta dos logs) com os comandos em segundo plano rodando — avisos `app-closed`. */
const JOBS_FILE = 'shell-jobs.json'

// ---------------- diretório de logs ----------------

let logDir: string | null = null

/** index.ts: userData/processes; testes: pasta temporária. */
export function setProcessLogDir(d: string): void {
  logDir = d
  // read_file/search_files alcançam os logs do próprio chat mesmo com confineToRoot
  setReadableProcessLogDir(d)
}

function ensureLogDir(): string {
  const d = logDir ?? join(tmpdir(), 'clearchat-processes')
  mkdirSync(d, { recursive: true })
  return d
}

/** Apaga logs mais antigos que `maxAgeDays` (start do app). Retorna os apagados. */
export function gcProcessLogs(maxAgeDays: number = L.processLogMaxAgeDays): string[] {
  const d = logDir
  if (!d) return []
  const out: string[] = []
  const limit = Date.now() - maxAgeDays * 86_400_000
  let names: string[]
  try {
    names = readdirSync(d)
  } catch {
    return out
  }
  for (const n of names) {
    if (!n.endsWith('.log')) continue
    const p = join(d, n)
    try {
      if (statSync(p).mtimeMs < limit) {
        rmSync(p, { force: true })
        out.push(p)
      }
    } catch {
      /* ignora */
    }
  }
  return out
}

// ---------------- registro ----------------

interface Waiter {
  re: RegExp
  resolve: (line: string) => void
}

/** Quem pediu a parada: o agente (shell_stop), o usuário (UI), o chat apagado ou o app fechando. */
export type StopBy = 'agent' | 'user' | 'chat-deleted' | 'app-closed'

interface Proc {
  info: ProcessInfo
  child: ChildProcess
  /** Linhas em memória: lines[0] é a linha número `first`. */
  lines: string[]
  first: number
  chars: number
  partial: Record<'out' | 'err', string>
  decoders: Record<'out' | 'err', StringDecoder>
  fd: number | null
  /** stdout/stderr fechados (nenhum membro do grupo segura os pipes). */
  closed: boolean
  waiters: Set<Waiter>
  exitWaiters: Set<() => void>
  /** Parada pedida (shell_stop, Parar na UI, fechar o app): ao morrer, sai da lista. */
  stopRequested: boolean
  /** Quem pediu a parada (decide o aviso de término). */
  stopBy: StopBy | null
  /** Morto com falha dispensado por shell_stop: fora da lista. */
  dismissed: boolean
  /** Erro do spawn (evento 'error'), se houve. */
  spawnError: string | null
  /** A tool já devolveu com ele rodando: ao terminar, avisa a sessão (§4.3.8). */
  notifyOnEnd: boolean
}

const registry = new Map<string, Map<string, Proc>>()
const counters = new Map<string, number>()
/** Podados do registro: chat → id → arquivo de log ('' sem arquivo). */
const forgotten = new Map<string, Map<string, string>>()

/** Encerrado com FALHA: código ≠ 0, morto por sinal ou erro ao iniciar (sem código). Puro. */
export function exitedWithFailure(info: Pick<ProcessInfo, 'status' | 'exitCode'>): boolean {
  return info.status === 'exited' && info.exitCode !== 0
}

/**
 * Fica na lista? Rodando, ou encerrado (com qualquer código/sinal) sem parada pedida e sem ter sido
 * dispensado. Puro (testes).
 */
export function isListed(
  info: Pick<ProcessInfo, 'status'>,
  flags: { stopRequested: boolean; dismissed: boolean }
): boolean {
  if (info.status === 'running') return true
  return !flags.stopRequested && !flags.dismissed
}

const listed = (p: Proc): boolean => isListed(p.info, p)

type Listener = (chatId: string, list: ProcessInfo[]) => void
let listener: Listener | null = null

/** index.ts: emite `processes-updated` (início, saída, parada, remoção). */
export function setProcessListener(fn: Listener | null): void {
  listener = fn
}

function notify(chatId: string): void {
  if (!listener) return
  try {
    listener(chatId, listProcesses(chatId))
  } catch {
    /* ignora */
  }
}

const snapshot = (p: Proc): ProcessInfo => ({
  ...p.info,
  lines: p.first - 1 + p.lines.length,
  lastLine: lastLineOf(p)
})

function lastLineOf(p: Proc): string {
  const partial = (p.partial.out || p.partial.err).trim()
  if (partial) return partial.slice(0, 300)
  for (let i = p.lines.length - 1; i >= 0; i--)
    if (p.lines[i].trim()) return p.lines[i].slice(0, 300)
  return ''
}

/** Comandos da lista do chat — rodando + encerrados sem parada pedida (mais antigos primeiro). */
export function listProcesses(chatId: string): ProcessInfo[] {
  return [...(registry.get(chatId)?.values() ?? [])].filter(listed).map(snapshot)
}

/** Arquivo de log de um comando já podado do registro (undefined = id desconhecido). */
function forgottenLog(chatId: string, id: string): string | undefined {
  return forgotten.get(chatId)?.get(id.trim())
}

const logHint = (file: string, reader: FileReader = 'read_file'): string =>
  file && existsSync(file)
    ? ` O log completo continua em ${file} — leia com ${reader}/search_files.`
    : ' O arquivo de log não existe mais.'

function getProc(chatId: string, id: string, reader?: FileReader): Proc {
  const p = registry.get(chatId)?.get(id.trim())
  if (!p) {
    const gone = forgottenLog(chatId, id)
    if (gone !== undefined)
      throw new ToolError(
        `Erro: o comando "${id.trim()}" já encerrou e saiu da memória deste chat.${logHint(gone, reader)}`
      )
    const ids = listProcesses(chatId).map((x) => x.id)
    throw new ToolError(
      `Erro: comando "${id}" não encontrado entre os em segundo plano deste chat.${ids.length ? ` Ids na lista: ${ids.join(', ')}.` : ' Nenhum na lista (use shell com background=true).'}`
    )
  }
  return p
}

const runningCount = (chatId: string): number =>
  [...(registry.get(chatId)?.values() ?? [])].filter((p) => p.info.status === 'running').length

/**
 * Mantém no máximo KEEP_EXITED encerrados por chat no registro. Saem primeiro os que já estão
 * fora da lista (parados/dispensados), depois os listados — os mais antigos de cada grupo.
 * O id podado é lembrado (só o caminho do log) para shell_logs/shell_stop responderem.
 */
function pruneExited(chatId: string): void {
  const m = registry.get(chatId)
  if (!m) return
  const exited = [...m.values()].filter((p) => p.info.status === 'exited')
  const drop = exited.length - KEEP_EXITED
  if (drop <= 0) return
  const order = [...exited.filter((p) => !listed(p)), ...exited.filter(listed)]
  let f = forgotten.get(chatId)
  if (!f) forgotten.set(chatId, (f = new Map()))
  for (const p of order.slice(0, drop)) {
    m.delete(p.info.id)
    f.set(p.info.id, p.info.logFile)
  }
  while (f.size > KEEP_FORGOTTEN) f.delete(f.keys().next().value!)
}

// ---------------- aviso de término (§4.3.8) ----------------

/** O que o runner recebe quando um comando em segundo plano termina (ver setShellJobEndHandler). */
export interface ShellJobEndEvent {
  chatId: string
  /** Sessão que iniciou o comando (recebe o aviso). */
  sessionId: string
  job: ShellJobMeta
  /** Últimas linhas da saída (numeradas como no shell_logs, ou cruas do arquivo no app-closed). */
  tail: string
  /** O comando ainda está no registro (shell_logs pelo id funciona). */
  inMemory: boolean
  /** Avisos extras logo abaixo do cabeçalho. */
  notes?: string[]
}

type JobEndHandler = (e: ShellJobEndEvent) => void
let jobEndHandler: JobEndHandler | null = null

/** Runner: entrega o aviso `shell-done` na sessão que iniciou o comando (acorda; app-closed não). */
export function setShellJobEndHandler(fn: JobEndHandler | null): void {
  jobEndHandler = fn
}

function emitJobEnd(e: ShellJobEndEvent): void {
  if (!jobEndHandler) return
  try {
    jobEndHandler(e)
  } catch (err) {
    console.error('[clearchat] aviso de término do comando', e.job.id, err)
  }
}

function jobMeta(info: ProcessInfo, endedBy: ShellJobEnd, durationMs: number): ShellJobMeta {
  return {
    id: info.id,
    ...(info.name ? { name: info.name } : {}),
    command: clipJobCommand(info.command),
    exitCode: info.exitCode,
    ...(info.signal ? { signal: info.signal } : {}),
    durationMs: Math.max(0, durationMs),
    endedBy,
    ...(info.logFile ? { logPath: info.logFile } : {})
  }
}

// ---------------- persistência dos que rodam (avisos app-closed) ----------------

interface JobRecord {
  chatId: string
  sessionId: string
  id: string
  name: string
  command: string
  pid: number | null
  startedAt: number
  logFile: string
  /** Quando o app fechou com ele rodando (ausente = fechamento abrupto). */
  closedAt?: number
}

function jobsFile(): string | null {
  return logDir ? join(logDir, JOBS_FILE) : null
}

function readRecords(): JobRecord[] {
  const f = jobsFile()
  if (!f || !existsSync(f)) return []
  try {
    const v = JSON.parse(readFileSync(f, 'utf8')) as unknown
    return Array.isArray(v)
      ? v.filter(
          (r): r is JobRecord =>
            !!r &&
            typeof r === 'object' &&
            typeof (r as JobRecord).id === 'string' &&
            typeof (r as JobRecord).chatId === 'string'
        )
      : []
  } catch {
    return []
  }
}

function writeRecords(list: JobRecord[]): void {
  const f = jobsFile()
  if (!f) return
  try {
    ensureLogDir()
    if (list.length) writeFileSync(f, JSON.stringify(list))
    else rmSync(f, { force: true })
  } catch (e) {
    console.error('[clearchat] comandos em segundo plano (registro)', e)
  }
}

const sameJob = (r: JobRecord, p: Proc): boolean =>
  r.chatId === p.info.chatId && r.id === p.info.id && r.startedAt === p.info.startedAt

function saveRecord(p: Proc): void {
  const list = readRecords().filter((r) => !sameJob(r, p))
  list.push({
    chatId: p.info.chatId,
    sessionId: p.info.sessionId,
    id: p.info.id,
    name: p.info.name,
    command: p.info.command,
    pid: p.info.pid,
    startedAt: p.info.startedAt,
    logFile: p.info.logFile
  })
  writeRecords(list)
}

function dropRecord(p: Proc): void {
  const list = readRecords()
  const next = list.filter((r) => !sameJob(r, p))
  if (next.length !== list.length) writeRecords(next)
}

/** A tool devolveu com o comando rodando: daqui em diante ele avisa ao terminar. */
function detach(p: Proc): void {
  if (p.notifyOnEnd || p.info.status !== 'running') return
  p.notifyOnEnd = true
  if (p.info.sessionId) saveRecord(p)
}

/** Últimas linhas cruas de um arquivo (sem ler o arquivo inteiro). */
function fileTail(file: string, maxLines: number, maxChars: number): string {
  if (!file || !existsSync(file)) return ''
  let fd: number | null = null
  try {
    const size = statSync(file).size
    const len = Math.min(size, maxChars * 2)
    const buf = Buffer.alloc(len)
    fd = openSync(file, 'r')
    readSync(fd, buf, 0, len, size - len)
    let lines = buf.toString('utf8').replace(/\s+$/, '').split('\n')
    if (len < size) lines = lines.slice(1) // a primeira pode estar cortada
    lines = lines.slice(-maxLines)
    let out = lines.join('\n')
    if (out.length > maxChars) out = out.slice(out.length - maxChars)
    return out
  } catch {
    return ''
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

/** O grupo do processo ainda existe? (Windows: sem process group — o próprio processo.) */
export function groupAlive(
  pid: number | null,
  platform: NodeJS.Platform = process.platform,
  kill: (pid: number, signal: number) => unknown = (p, s) => process.kill(p, s)
): boolean {
  if (!pid) return false
  try {
    kill(platform === 'win32' ? pid : -pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Início do app (depois do runner ligado): os comandos em segundo plano que rodavam quando o app
 * fechou (normal ou abruptamente) viram avisos `app-closed` nas sessões que os iniciaram. Retorna
 * quantos avisos foram entregues ao handler.
 */
export function recoverShellJobs(now = Date.now()): number {
  const list = readRecords()
  if (!list.length) return 0
  writeRecords([])
  for (const r of list) {
    let last = r.closedAt
    if (last === undefined)
      try {
        last = r.logFile && existsSync(r.logFile) ? statSync(r.logFile).mtimeMs : now
      } catch {
        last = now
      }
    const info: ProcessInfo = {
      id: r.id,
      chatId: r.chatId,
      sessionId: r.sessionId,
      name: r.name ?? '',
      command: r.command ?? '',
      cwd: '',
      pid: r.pid ?? null,
      status: 'exited',
      exitCode: null,
      signal: null,
      startedAt: r.startedAt,
      endedAt: last,
      lines: 0,
      lastLine: '',
      logFile: r.logFile && existsSync(r.logFile) ? r.logFile : ''
    }
    const notes =
      r.closedAt === undefined && groupAlive(r.pid)
        ? [
            `[o app não fechou normalmente: o grupo de processos ${r.pid} pode ainda existir fora do controle do app — confira com ps e encerre com kill se for o caso]`
          ]
        : []
    emitJobEnd({
      chatId: r.chatId,
      sessionId: r.sessionId,
      job: jobMeta(info, 'app-closed', last - r.startedAt),
      tail: fileTail(info.logFile, SHELL_JOB_LIMITS.doneTailLines, SHELL_JOB_LIMITS.doneTailChars),
      inMemory: false,
      ...(notes.length ? { notes } : {})
    })
  }
  return list.length
}

// ---------------- linhas ----------------

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g

/** Limpa uma linha: remove ANSI, resolve `\r` (fica o último segmento não vazio), corta longas. */
export function cleanLine(raw: string): string {
  let s = raw.replace(ANSI_RE, '')
  if (s.includes('\r')) {
    const segs = s.split('\r').filter((x) => x.length)
    s = segs.length ? segs[segs.length - 1] : ''
  }
  if (s.length > L.processMaxLineChars)
    s = `${s.slice(0, L.processMaxLineChars)} [… linha cortada: ${fmtNum(s.length)} caracteres]`
  return s
}

function pushLine(p: Proc, line: string): void {
  p.lines.push(line)
  p.chars += line.length + 1
  if (p.fd !== null) {
    try {
      writeSync(p.fd, line + '\n')
    } catch {
      /* disco cheio etc.: segue só com a memória */
    }
  }
  // descarte em blocos (evita shift a cada linha)
  if (p.lines.length > L.processBufferLines * 1.1 || p.chars > L.processBufferChars * 1.1) {
    let drop = Math.max(0, p.lines.length - L.processBufferLines)
    let chars = p.chars
    for (let i = 0; i < drop; i++) chars -= p.lines[i].length + 1
    while (chars > L.processBufferChars && drop < p.lines.length - 1) {
      chars -= p.lines[drop].length + 1
      drop++
    }
    p.lines.splice(0, drop)
    p.chars = chars
    p.first += drop
  }
  for (const w of p.waiters) {
    if (w.re.test(line)) {
      p.waiters.delete(w)
      w.resolve(line)
    }
  }
}

function onChunk(p: Proc, which: 'out' | 'err', text: string): void {
  const s = p.partial[which] + text
  const parts = s.split('\n')
  p.partial[which] = parts.pop() ?? ''
  for (const raw of parts) pushLine(p, cleanLine(raw))
  // linha incompleta (ex.: prompt sem \n) também pode casar o wait_for
  const pending = p.partial[which]
  if (pending && p.waiters.size) {
    const line = cleanLine(pending)
    for (const w of p.waiters) {
      if (w.re.test(line)) {
        p.waiters.delete(w)
        w.resolve(line)
      }
    }
  }
}

function flushPartials(p: Proc): void {
  for (const w of ['out', 'err'] as const) {
    const rest = p.partial[w] + p.decoders[w].end()
    p.partial[w] = ''
    if (rest) pushLine(p, cleanLine(rest))
  }
}

// ---------------- helpers de saída ----------------

function stateText(info: ProcessInfo, now = Date.now()): string {
  if (info.status === 'running')
    return `rodando há ${fmtJobDuration(now - info.startedAt)}${info.pid ? ` (pid ${info.pid})` : ''}`
  const how =
    info.exitCode !== null
      ? `com código ${info.exitCode}`
      : info.signal
        ? `pelo sinal ${info.signal}`
        : '(falhou ao iniciar)'
  const ago = info.endedAt ? ` há ${fmtJobDuration(now - info.endedAt)}` : ''
  return `encerrado ${how}${ago}`.replace(/\s+/g, ' ').trim()
}

const label = (info: ProcessInfo): string => `${info.id}${info.name ? ` "${info.name}"` : ''}`

/** Últimas `n` linhas numeradas (com a linha em andamento, se houver). */
function tailText(p: Proc, n: number, maxChars: number): string {
  const total = p.first - 1 + p.lines.length
  const out: string[] = []
  let used = 0
  for (let i = p.lines.length - 1; i >= 0 && out.length < n; i--) {
    const s = `${p.first + i}\t${p.lines[i]}`
    if (used + s.length + 1 > maxChars) break
    out.unshift(s)
    used += s.length + 1
  }
  const partial = cleanLine(p.partial.out || p.partial.err)
  if (partial) out.push(`…\t${partial}  [linha em andamento]`)
  if (!out.length) return '(sem saída ainda)'
  const firstShown = Number(out[0].split('\t')[0])
  const hidden = Number.isFinite(firstShown) ? firstShown - 1 : total
  return `${hidden > 0 ? `[… ${fmtNum(hidden)} linhas anteriores — use shell_logs]\n` : ''}${out.join('\n')}`
}

function headText(p: Proc, n: number, maxChars: number): string {
  const out: string[] = []
  let used = 0
  for (let i = 0; i < p.lines.length && out.length < n; i++) {
    const s = `${p.first + i}\t${p.lines[i]}`
    if (used + s.length + 1 > maxChars) break
    out.push(s)
    used += s.length + 1
  }
  return out.join('\n')
}

/** Rodapé comum: como acompanhar, encerrar e que o aviso chega sozinho. */
const nextHint = (id: string, total: number): string =>
  `[próximo: shell_logs id=${id} since_line=${total} para ler só o que for novo; shell_stop id=${id} para encerrar — você será avisado quando ele terminar]`

// ---------------- registro de um comando ----------------

function waitExit(p: Proc, ms: number): Promise<boolean> {
  if (p.info.status === 'exited') return Promise.resolve(true)
  return new Promise((res) => {
    const done = (): void => {
      clearTimeout(t)
      p.exitWaiters.delete(done)
      res(true)
    }
    const t = setTimeout(() => {
      p.exitWaiters.delete(done)
      res(false)
    }, ms)
    p.exitWaiters.add(done)
  })
}

/** Espera um comando do chat terminar (até `ms`); id desconhecido ou já encerrado → volta na hora. */
export async function waitShellJob(
  chatId: string,
  id: string,
  ms: number,
  signal: AbortSignal
): Promise<void> {
  const p = registry.get(chatId)?.get(id.trim())
  if (!p || p.info.status === 'exited' || ms <= 0 || signal.aborted) return
  let stop = (): void => {}
  const aborted = new Promise<void>((res) => {
    stop = () => res()
    signal.addEventListener('abort', stop, { once: true })
  })
  await Promise.race([waitExit(p, ms), aborted])
  signal.removeEventListener('abort', stop)
}

/** Abre o log e registra o comando no chat (id pN novo) com os ouvintes de saída e de fim. */
function registerJob(
  child: ChildProcess,
  init: {
    chatId: string
    sessionId: string
    name: string
    command: string
    cwd: string
    startedAt: number
    fd: number | null
    logFile: string
    id: string
    /** Comando adotado: os decodificadores em uso (podem ter um caractere UTF-8 pela metade). */
    decoders?: Proc['decoders']
  }
): Proc {
  const { chatId } = init
  const p: Proc = {
    info: {
      id: init.id,
      chatId,
      sessionId: init.sessionId,
      name: init.name,
      command: init.command,
      cwd: init.cwd,
      pid: child.pid ?? null,
      status: 'running',
      exitCode: null,
      signal: null,
      startedAt: init.startedAt,
      endedAt: null,
      lines: 0,
      lastLine: '',
      logFile: init.fd !== null ? init.logFile : ''
    },
    child,
    lines: [],
    first: 1,
    chars: 0,
    partial: { out: '', err: '' },
    decoders: init.decoders ?? { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') },
    fd: init.fd,
    closed: false,
    waiters: new Set(),
    exitWaiters: new Set(),
    stopRequested: false,
    stopBy: null,
    dismissed: false,
    spawnError: null,
    notifyOnEnd: false
  }
  if (!registry.has(chatId)) registry.set(chatId, new Map())
  registry.get(chatId)!.set(init.id, p)
  return p
}

/** Liga os ouvintes de saída e de fim (spawn novo ou comando adotado). */
function track(p: Proc): void {
  const { child } = p
  const chatId = p.info.chatId
  child.stdout?.on('data', (d: Buffer) => onChunk(p, 'out', p.decoders.out.write(d)))
  child.stderr?.on('data', (d: Buffer) => onChunk(p, 'err', p.decoders.err.write(d)))
  const markExit = (code: number | null, sig: NodeJS.Signals | null): void => {
    if (p.info.status === 'exited') return
    p.info.status = 'exited'
    p.info.exitCode = code
    p.info.signal = sig
    p.info.endedAt = Date.now()
    for (const w of [...p.exitWaiters]) w()
    if (p.notifyOnEnd) {
      // fechar o app: o registro fica para o aviso app-closed do próximo início
      if (p.stopBy !== 'app-closed') dropRecord(p)
      if (p.stopBy === null || p.stopBy === 'user') {
        const info = snapshot(p)
        emitJobEnd({
          chatId,
          sessionId: info.sessionId,
          job: jobMeta(info, p.stopBy === 'user' ? 'user' : 'exit', info.endedAt! - info.startedAt),
          tail: tailText(p, SHELL_JOB_LIMITS.doneTailLines, SHELL_JOB_LIMITS.doneTailChars),
          inMemory: true
        })
      }
    }
    pruneExited(chatId)
    notify(chatId)
  }
  child.on('error', (e) => {
    p.spawnError = e.message
    markExit(null, null)
  })
  child.on('exit', (code, sig) => {
    // dá um instante para os pipes entregarem o resto antes de marcar o fim
    setTimeout(() => {
      if (p.closed) return
      markExit(code, sig)
    }, 150)
  })
  child.on('close', (code, sig) => {
    p.closed = true
    flushPartials(p)
    if (p.fd !== null) {
      try {
        closeSync(p.fd)
      } catch {
        /* ignora */
      }
      p.fd = null
    }
    markExit(code, sig)
  })
}

/** Próximo id (pN) do chat e o arquivo de log aberto. */
function allocJob(
  chatId: string,
  startedAt: number
): { id: string; fd: number | null; logFile: string } {
  const n = (counters.get(chatId) ?? 0) + 1
  counters.set(chatId, n)
  const id = `p${n}`
  const dir = ensureLogDir()
  const logFile = join(dir, `${chatId.replace(/[^\w-]/g, '_')}-${id}-${startedAt}.log`)
  let fd: number | null
  try {
    fd = openSync(logFile, 'a')
  } catch {
    fd = null
  }
  return { id, fd, logFile }
}

// ---------------- shell em segundo plano (background / wait_for) ----------------

function limitError(chatId: string): string {
  const list = listProcesses(chatId)
    .filter((p) => p.status === 'running')
    .map((p) => `${p.id}${p.name ? ` "${p.name}"` : ''}`)
    .join(', ')
  return `Erro: limite de ${L.processMaxPerChat} comandos em segundo plano rodando neste chat atingido (${list}). Encerre algum com shell_stop antes de iniciar outro.`
}

/**
 * `shell` com `background: true` ou `wait_for`: inicia o comando já como job em segundo plano (no
 * diretório atual do shell da sessão, que ele não muda) e espera ~1 s (falhas imediatas) ou, com
 * wait_for, uma linha casar até `timeoutMs`. Devolve com ele rodando (ou o fim, se saiu antes).
 */
export async function startShellJob(
  args: Record<string, unknown>,
  ctx: ToolContext,
  timeoutMs: number
): Promise<ToolResult> {
  const chatId = ctx.chatId
  if (!chatId) return fail('Erro: comandos em segundo plano indisponíveis (sem chat).')
  const command = requireString(args, 'command')
  const name = (optString(args, 'name') ?? '').trim().slice(0, 60)
  const waitFor = optString(args, 'wait_for')
  let waitRe: RegExp | null = null
  if (waitFor) {
    try {
      waitRe = new RegExp(waitFor)
    } catch (e) {
      return fail(`Erro: wait_for não é uma regex válida: ${(e as Error).message}`)
    }
  }
  if (runningCount(chatId) >= L.processMaxPerChat) return fail(limitError(chatId))

  // diretório: o atual do shell da sessão (ou o raiz, se não estiver disponível)
  const root = ctx.cwd
  let cwd = ctx.shell?.dir || root
  if (cwd !== root && (!isDir(cwd) || (ctx.confine && !isInside(real(root), real(cwd))))) cwd = root
  if (!isDir(cwd)) return fail(`Erro: diretório não encontrado: ${cwd}`)

  const sandbox = !!ctx.sandbox && bwrapAvailable()
  // sem TTY, muitos programas fazem buffer do stdout (o wait_for não veria as linhas):
  // PYTHONUNBUFFERED cobre Python; o resto a descrição orienta (stdbuf -oL etc.)
  let launch: ShellLaunch
  try {
    launch = await shellLaunch({
      CLEAR_START_DIR: cwd,
      CLEAR_ROOT_DIR: root,
      PYTHONUNBUFFERED: '1'
    })
  } catch (e) {
    // sem shell (Windows): a mensagem explica o que instalar
    const msg = (e as Error).message
    return fail(msg.startsWith('Erro') ? msg : `Erro: ${msg}`)
  }
  // checa de novo (a resolução do env é assíncrona)
  if (runningCount(chatId) >= L.processMaxPerChat) return fail(limitError(chatId))

  // Windows: script em arquivo temporário (ou -EncodedCommand), apagado quando o processo fecha
  let win: WinRun | null = null
  if (launch.windows) {
    try {
      win = prepareWindowsRun(launch.shell, command, { pwd: false, env: launch.env })
    } catch (e) {
      return fail(`Erro ao preparar o shell: ${(e as Error).message}`)
    }
  }

  const startedAt = Date.now()
  const { id, fd, logFile } = allocJob(chatId, startedAt)

  // cd explícito (o bwrap faz --chdir para o raiz); mesma linha do comando
  const [cmd, argv] = win
    ? [win.command, win.args]
    : shellArgv(
        launch.shell.path,
        launch.flag,
        `cd -- "$CLEAR_START_DIR" || exit 1; ${command}`,
        sandbox,
        real(root),
        sandboxBinds(ctx.roBinds)
      )
  let child: ChildProcess
  try {
    child = spawn(cmd, argv, {
      cwd,
      env: win ? win.env : launch.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      // sem isso o Windows abre uma janela de console por comando (no-op nos outros SOs)
      windowsHide: true
    })
  } catch (e) {
    win?.cleanup()
    if (fd !== null) closeSync(fd)
    return fail(`Erro ao iniciar o comando: ${(e as Error).message}`)
  }
  if (win) {
    child.once('close', win.cleanup)
    child.once('error', win.cleanup)
  }
  const p = registerJob(child, {
    chatId,
    sessionId: ctx.sessionId ?? '',
    name,
    command,
    cwd,
    startedAt,
    fd,
    logFile,
    id
  })
  track(p)
  notify(chatId)

  // ---- espera: wait_for (ou ~1 s para pegar falhas imediatas) ----
  const max = maxOutputOf(ctx)
  type Outcome = { kind: 'match'; line: string } | { kind: 'exit' } | { kind: 'timeout' | 'abort' }
  const outcome = await new Promise<Outcome>((res) => {
    let settled = false
    const finish = (o: Outcome): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      p.exitWaiters.delete(onExit)
      if (waiter) p.waiters.delete(waiter)
      ctx.signal.removeEventListener('abort', onAbort)
      res(o)
    }
    const onExit = (): void => finish({ kind: 'exit' })
    const onAbort = (): void => finish({ kind: 'abort' })
    const waiter: Waiter | null = waitRe
      ? { re: waitRe, resolve: (line) => finish({ kind: 'match', line }) }
      : null
    if (waiter) p.waiters.add(waiter)
    p.exitWaiters.add(onExit)
    if (p.info.status === 'exited') onExit()
    const timer = setTimeout(
      () => finish({ kind: 'timeout' }),
      waitRe ? timeoutMs : START_SETTLE_MS
    )
    if (ctx.signal.aborted) onAbort()
    else ctx.signal.addEventListener('abort', onAbort, { once: true })
  })
  if (outcome.kind === 'exit') await waitExit(p, 500)
  // devolve com ele rodando → daqui em diante avisa ao terminar
  if (p.info.status === 'running') detach(p)

  const info = snapshot(p)
  const header = [
    `[processo ${label(info)} · ${stateText(info)}]`,
    `comando: ${command}`,
    `cwd: ${cwd}`,
    info.logFile ? `log completo: ${info.logFile}` : '[log em arquivo indisponível — só memória]'
  ].join('\n')
  const budget = Math.max(1000, max - header.length - 600)

  if (info.status === 'exited') {
    const code = info.exitCode
    const failed = p.spawnError !== null || code !== 0
    const body = tailText(p, 60, budget)
    const what = p.spawnError
      ? `Erro: não foi possível iniciar o comando: ${p.spawnError}`
      : `${failed ? 'Erro: o comando' : 'O comando'} ${label(info)} saiu ${waitRe ? 'antes de casar o wait_for' : 'logo após iniciar'} (${info.exitCode !== null ? `exit code ${info.exitCode}` : `sinal ${info.signal ?? '?'}`}).`
    const content = `${what}\n${header}\n--- fim do log ---\n${body}`
    return failed || waitRe ? fail(content) : ok(content)
  }

  const head = headText(p, 15, Math.floor(budget * 0.4))
  const tail = tailText(p, 25, Math.floor(budget * 0.6))
  const total = info.lines
  const out =
    total <= 40 ? tailText(p, 40, budget) : `${head}\n[…]\n${tail.replace(/^\[… .*\]\n/, '')}`
  let status: string
  if (outcome.kind === 'match')
    status = `[wait_for casou em ${fmtJobDuration(Date.now() - startedAt)}: ${outcome.line.slice(0, 300)} — o comando segue em segundo plano como ${id}]`
  else if (outcome.kind === 'timeout' && waitRe)
    status = `[wait_for não casou em ${fmtJobDuration(timeoutMs)} — o comando CONTINUA em segundo plano como ${id}]`
  else if (outcome.kind === 'abort')
    status = `[espera interrompida — o comando CONTINUA em segundo plano como ${id}]`
  else status = `[iniciado em segundo plano como ${id}]`
  return ok(
    `${status}\n${header}\n--- saída (${fmtNum(total)} linhas até agora) ---\n${out || '(sem saída ainda)'}\n${nextHint(id, total)}`
  )
}

/**
 * `shell` em primeiro plano que passou do `timeout_ms` (bash.ts): o comando vira um job em segundo
 * plano com id, sem ser encerrado. `output` = a saída capturada até aqui (vai para o log e as
 * linhas, numeradas a partir de 1); daqui em diante os ouvintes deste módulo capturam o resto.
 * Quem chama já tirou os ouvintes de stdout/stderr dele (na mesma volta do event loop). Sem chat →
 * null (não há onde registrar).
 */
export function adoptShellJob(
  child: ChildProcess,
  init: {
    command: string
    cwd: string
    startedAt: number
    output: string
    name?: string
    decoders?: Proc['decoders']
  },
  ctx: Pick<ToolContext, 'chatId' | 'sessionId'>
): { id: string } | null {
  const chatId = ctx.chatId
  if (!chatId || child.exitCode !== null || child.signalCode !== null) return null
  const { id, fd, logFile } = allocJob(chatId, init.startedAt)
  const p = registerJob(child, {
    chatId,
    sessionId: ctx.sessionId ?? '',
    name: (init.name ?? '').trim().slice(0, 60),
    command: init.command,
    cwd: init.cwd,
    startedAt: init.startedAt,
    fd,
    logFile,
    id,
    decoders: init.decoders
  })
  if (init.output) onChunk(p, 'out', init.output)
  track(p)
  detach(p)
  notify(chatId)
  return { id }
}

// ---------------- shell_logs ----------------

export async function shellLogs(
  args: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResult> {
  const chatId = ctx.chatId
  if (!chatId) return fail('Erro: shell_logs indisponível (sem chat).')
  const p = getProc(chatId, requireString(args, 'id'), ctx.reader)
  const pattern = optString(args, 'pattern')
  let re: RegExp | null = null
  if (pattern) {
    try {
      re = new RegExp(pattern, optBool(args, 'case_insensitive') ? 'i' : '')
    } catch (e) {
      return fail(`Erro: pattern não é uma regex válida: ${(e as Error).message}`)
    }
  }
  const clampN = (v: number | undefined, def: number): number =>
    Math.min(L.processLogsMaxLines, Math.max(1, Math.floor(v ?? def)))
  const tail = clampN(optNumber(args, 'tail'), L.processLogsDefaultLines)
  const since = optNumber(args, 'since_line')
  const offset = optNumber(args, 'offset')
  const limit = clampN(optNumber(args, 'limit'), tail)
  const info = snapshot(p)
  const total = info.lines
  // foto do log: ele anda enquanto a regex roda
  const lines = [...p.lines]
  const first = p.first

  const head = [
    `[processo ${label(info)} · ${stateText(info)} · ${fmtNum(total)} linhas${listed(p) ? '' : ' · fora da lista (parado/dispensado)'}]`,
    info.logFile ? `log completo: ${info.logFile}` : ''
  ]
    .filter(Boolean)
    .join('\n')
  const notes: string[] = []
  if (first > 1)
    notes.push(
      `[a memória guarda as linhas ${fmtNum(first)}–${fmtNum(total)}; as ${fmtNum(first - 1)} primeiras só no arquivo de log${info.logFile ? ` (use search_files/${ctx.reader ?? 'read_file'} nele)` : ''}]`
    )
  // sem teto de caracteres além do de linhas: resultado grande vai para arquivo (runToolImpl)
  const budget = L.processLogsMaxLines * (L.processMaxLineChars + 64)
  const fmt = (i: number): string => `${first + i}\t${lines[i]}`
  const partial = cleanLine(p.partial.out || p.partial.err)
  // (a última posição é a linha em andamento)
  const hits = re ? await matchLines(re, [...lines, partial]) : null
  const out: string[] = []
  let used = 0
  let footer = ''

  if (since !== undefined || offset !== undefined) {
    // leitura para a frente: since_line (exclusivo) ou offset (inclusivo)
    const startNo = since !== undefined ? Math.floor(since) + 1 : Math.max(1, Math.floor(offset!))
    if (startNo < first)
      notes.push(
        `[linhas ${fmtNum(startNo)}–${fmtNum(first - 1)} já saíram da memória — veja o arquivo de log]`
      )
    let i = Math.max(0, startNo - first)
    let lastNo = startNo - 1
    let matched = 0
    for (; i < lines.length && matched < limit; i++) {
      if (hits && !hits[i]) {
        lastNo = first + i
        continue
      }
      const s = fmt(i)
      if (used + s.length + 1 > budget) break
      out.push(s)
      used += s.length + 1
      matched++
      lastNo = first + i
    }
    const more = i < lines.length
    if (!out.length && startNo > total)
      footer = `[nenhuma linha nova depois da linha ${fmtNum(startNo - 1)}]`
    else if (!out.length) footer = `[nenhuma linha${re ? ` casando /${pattern}/` : ''} nessa faixa]`
    if (more) footer += `${footer ? '\n' : ''}[há mais — continue com since_line=${lastNo}]`
    else footer += `${footer ? '\n' : ''}[fim do log até agora — próximo: since_line=${total}]`
  } else {
    // tail: últimas N linhas (ou N ocorrências)
    for (let i = lines.length - 1; i >= 0 && out.length < tail; i--) {
      if (hits && !hits[i]) continue
      const s = fmt(i)
      if (used + s.length + 1 > budget) {
        notes.push('[saída cortada no limite de caracteres — peça menos linhas ou use pattern]')
        break
      }
      out.unshift(s)
      used += s.length + 1
    }
    if (!out.length) footer = re ? `[nenhuma linha casa /${pattern}/ na memória]` : '(sem saída)'
    else footer = `[próximo: since_line=${total} para ler só o que for novo]`
  }
  const forward = since !== undefined || offset !== undefined
  if (partial && (!hits || hits.at(-1)) && !forward) out.push(`…\t${partial}  [linha em andamento]`)
  const r = ok([head, ...notes, ...out, footer].filter(Boolean).join('\n'))
  if (out.length) {
    // só as linhas vão para o arquivo; estado e rodapé ficam inline (tail: início + fim)
    const top = [head, ...notes].filter(Boolean).join('\n')
    r.spill = {
      head: `${top}\n`,
      body: out.join('\n'),
      foot: footer ? `\n${footer}` : '',
      tail: !forward
    }
  }
  return r
}

// ---------------- shell_list ----------------

export async function shellList(
  _args: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResult> {
  const chatId = ctx.chatId
  if (!chatId) return fail('Erro: shell_list indisponível (sem chat).')
  const list = listProcesses(chatId)
  if (!list.length)
    return ok(
      'Nenhum comando em segundo plano neste chat (shell com background=true ou wait_for, ou um que passou do timeout_ms; os encerrados com shell_stop saem da lista).'
    )
  const running = list.filter((p) => p.status === 'running').length
  const failed = list.filter(exitedWithFailure).length
  const done = list.length - running - failed
  const lines = list.map((p) => {
    const last = p.lastLine ? ` · último: "${p.lastLine.slice(0, 160)}"` : ''
    const own =
      ctx.sessionId && p.sessionId && p.sessionId !== ctx.sessionId ? ' · (outra sessão)' : ''
    return `${label(p)} · ${stateText(p)} · ${fmtNum(p.lines)} linhas · cwd ${p.cwd}${own}\n  $ ${p.command.replace(/\s+/g, ' ').slice(0, 300)}${last}`
  })
  const counts = [
    `${running} rodando`,
    done ? `${done} encerrado(s) com código 0` : '',
    failed ? `${failed} com falha` : ''
  ]
    .filter(Boolean)
    .join('; ')
  const hint =
    list.length > running
      ? '\n[encerrados ficam na lista até shell_stop id=… (dispensa); veja o motivo com shell_logs]'
      : ''
  return ok(`[${list.length} comando(s) em segundo plano; ${counts}]${hint}\n${lines.join('\n')}`)
}

// ---------------- shell_stop ----------------

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGKILL'] as const

/**
 * Para o comando (grupo inteiro) — agente (shell_stop), usuário (Parar na UI — gera o aviso de
 * término), chat apagado. Parada pedida: ao morrer, sai da lista. Já encerrado → só o dispensa da
 * lista (`removed` = estava nela). Retorna o snapshot final.
 */
export async function stopProcess(
  chatId: string,
  id: string,
  signal: NodeJS.Signals = 'SIGTERM',
  by: StopBy = 'user'
): Promise<{ info: ProcessInfo; already: boolean; forced: boolean; removed: boolean }> {
  const p = getProc(chatId, id)
  const pid = p.info.pid ?? undefined
  const already = p.info.status === 'exited'
  const wasListed = listed(p)
  let forced = false
  if (already) p.dismissed = true
  else {
    p.stopRequested = true
    p.stopBy ??= by
    killGroup(pid, signal)
    if (!(await waitExit(p, signal === 'SIGKILL' ? 2000 : STOP_GRACE_MS))) {
      forced = true
      killGroup(pid, 'SIGKILL')
      await waitExit(p, 2000)
    }
  }
  // membros do grupo que ainda seguram os pipes (filhos em segundo plano)
  if (!p.closed) killGroup(pid, 'SIGKILL')
  notify(chatId)
  return { info: snapshot(p), already, forced, removed: wasListed && !listed(p) }
}

export async function shellStop(
  args: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResult> {
  const chatId = ctx.chatId
  if (!chatId) return fail('Erro: shell_stop indisponível (sem chat).')
  const id = requireString(args, 'id')
  const sig = optString(args, 'signal') ?? 'SIGTERM'
  if (!(SIGNALS as readonly string[]).includes(sig))
    return fail(`Erro: signal deve ser um de ${SIGNALS.join(', ')}.`)
  // já podado da memória: nada a parar nem a remover
  const gone = registry.get(chatId)?.has(id.trim()) ? undefined : forgottenLog(chatId, id)
  if (gone !== undefined)
    return ok(
      `O comando ${id.trim()} já tinha encerrado e não está mais na lista.${logHint(gone, ctx.reader)}`
    )
  const r = await stopProcess(chatId, id, sig as NodeJS.Signals, 'agent')
  const p = getProc(chatId, id, ctx.reader)
  const what = r.already
    ? `O comando ${label(r.info)} já tinha encerrado (${stateText(r.info)}) — ${r.removed ? 'removido da lista' : 'já estava fora da lista'}.`
    : `Comando ${label(r.info)} parado: ${stateText(r.info)}${r.forced ? ` (não saiu com ${sig} em ${STOP_GRACE_MS / 1000} s — SIGKILL)` : ''}${r.removed ? ' — removido da lista' : ''}.`
  const budget = Math.max(1000, maxOutputOf(ctx) - 600)
  const log = r.info.logFile
    ? `log completo: ${r.info.logFile} (fica no disco; leia com shell_logs id=${r.info.id} ou ${ctx.reader ?? 'read_file'})\n`
    : ''
  return ok(`${what}\n${log}--- fim do log ---\n${tailText(p, 20, budget)}`)
}

// ---------------- ciclo de vida ----------------

/** Apagar o chat: para todos os comandos dele e apaga os logs (sem aviso). */
export async function stopChatProcesses(chatId: string): Promise<void> {
  const m = registry.get(chatId)
  const recs = readRecords()
  if (recs.some((r) => r.chatId === chatId)) writeRecords(recs.filter((r) => r.chatId !== chatId))
  if (!m) {
    for (const f of forgotten.get(chatId)?.values() ?? []) if (f) rmSync(f, { force: true })
    forgotten.delete(chatId)
    return
  }
  await Promise.all(
    [...m.keys()].map((id) =>
      stopProcess(chatId, id, 'SIGTERM', 'chat-deleted').catch(() => undefined)
    )
  )
  for (const p of m.values()) {
    if (p.info.logFile) rmSync(p.info.logFile, { force: true })
  }
  for (const f of forgotten.get(chatId)?.values() ?? []) if (f) rmSync(f, { force: true })
  registry.delete(chatId)
  counters.delete(chatId)
  forgotten.delete(chatId)
  listener?.(chatId, [])
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Fechamento do app (before-quit / exit): SIGTERM em todos os grupos, até ~300 ms de espera e
 * SIGKILL nos que restarem. Síncrono — não deixa órfãos. Conta como parada pedida (os mortos aqui
 * não viram "falha" no evento que ainda sair); os que estavam em segundo plano ficam no arquivo
 * de registro com a hora do fechamento → aviso `app-closed` no próximo início (recoverShellJobs).
 */
export function killAllProcesses(graceMs = 300): number {
  const pids: number[] = []
  const closing: Proc[] = []
  for (const m of registry.values())
    for (const p of m.values()) {
      if (p.info.status === 'running') {
        p.stopRequested = true
        if (p.stopBy === null) {
          p.stopBy = 'app-closed'
          if (p.notifyOnEnd) closing.push(p)
        }
      }
      if (p.info.pid && (p.info.status === 'running' || !p.closed)) pids.push(p.info.pid)
    }
  if (closing.length) {
    const at = Date.now()
    writeRecords(
      readRecords().map((r) => (closing.some((p) => sameJob(r, p)) ? { ...r, closedAt: at } : r))
    )
  }
  for (const pid of pids) killGroup(pid, 'SIGTERM')
  const until = Date.now() + graceMs
  while (pids.some((pid) => groupAlive(pid)) && Date.now() < until) sleepSync(20)
  for (const pid of pids) if (groupAlive(pid)) killGroup(pid, 'SIGKILL')
  return pids.length
}

/** UI: últimas linhas (numeradas) de um comando do chat. */
export function processLogLines(
  chatId: string,
  id: string,
  tail = 200
): { info: ProcessInfo; lines: { n: number; text: string }[] } {
  const p = getProc(chatId, id)
  const n = Math.min(L.processLogsMaxLines, Math.max(1, Math.floor(tail)))
  const start = Math.max(0, p.lines.length - n)
  const lines = p.lines.slice(start).map((text, i) => ({ n: p.first + start + i, text }))
  const partial = cleanLine(p.partial.out || p.partial.err)
  if (partial) lines.push({ n: p.first + p.lines.length, text: partial })
  return { info: snapshot(p), lines }
}

/** Testes: limpa o registro (sem matar). */
export function _resetProcesses(): void {
  registry.clear()
  counters.clear()
  forgotten.clear()
}
