// shell (tool `shell`, antes `bash`): roda o comando no shell do usuário (zsh ou bash — ver
// shellEnv.ts: `-c` com o ambiente do shell de login/interativo resolvido uma vez) num process
// group próprio, com o stdin fechado (/dev/null, sem terminal: comando interativo falha em vez de
// esperar). Helpers exportados são reusados por processes.ts.
// - Primeiro plano (padrão): espera até `timeout_ms` (padrão 10 min, sem teto); passando disso o
//   comando NÃO é encerrado: vira um comando em segundo plano com id (processes.ts →
//   adoptShellJob) e o resultado traz a saída até ali + o aviso. Parar (abort) encerra o grupo.
// - `background: true` / `wait_for`: começa já em segundo plano (processes.ts → startShellJob).
// - Começa no diretório do shell da sessão (ctx.shell.dir; 1ª chamada = diretório raiz) e, ao sair,
//   um trap EXIT escreve o `pwd` final no fd 3 — o diretório persiste entre chamadas. Um comando
//   que vai para o segundo plano não muda o diretório da sessão.
// - Confinação: se o shell terminar fora do raiz, a próxima chamada volta ao raiz (e o resultado avisa).
// - Sandbox opcional (bubblewrap): raiz gravável, resto do FS somente leitura, /tmp privado, rede ok.
// - Windows (shellWindows.ts): Git Bash ou PowerShell, script em arquivo temporário, diretório final
//   por arquivo em vez do fd 3, taskkill /T /F em vez do process group; os arquivos temporários são
//   apagados quando o processo fecha (mesmo se virou segundo plano).
import { spawn, spawnSync } from 'child_process'
import { existsSync, realpathSync, statSync } from 'fs'
import { StringDecoder } from 'string_decoder'
import { LIMITS } from '@shared/limits'
import { withFileReader, type FileReader } from '@shared/tools'
import { shellLaunch, type ShellLaunch } from './shellEnv'
import {
  prepareWindowsRun,
  readWindowsPwd,
  sameWindowsPath,
  taskkillTree,
  type SpawnSyncFn,
  type WinRun
} from './shellWindows'
export { shellLabel } from './shellEnv'
import { fmtJobDuration } from '@shared/shellJobs'
import { adoptShellJob, startShellJob } from './processes'
import {
  abortError,
  fail,
  fmtNum,
  isInside,
  maxOutputOf,
  ok,
  optBool,
  optNumber,
  optString,
  requireString,
  truncateHeadTail,
  type ToolContext,
  type ToolResult
} from './util'

/** Espera padrão do primeiro plano (`timeout_ms`): 10 min — depois segue em segundo plano. */
export const SHELL_DEFAULT_TIMEOUT_MS = 600_000
/** Teto do timer do Node (2^31-1 ms ≈ 24,8 dias; acima disso dispararia na hora). Sem outro teto. */
const MAX_TIMER_MS = 2_147_483_647
const HEAD_KEEP = 200_000 // início da saída sempre preservado
const TAIL_KEEP = 2_000_000 // fim da saída (o meio além disso é descartado e contado)

export const BASH_HINT =
  '[dica: redirecione saídas grandes para um arquivo (cmd > saida.txt 2>&1) e inspecione com grep/head/tail ou read_file com offset/limit]'
/** A dica com a tool de leitura que o modelo tem (`Read` no motor Claude Code). */
export const bashHint = (reader?: FileReader): string => withFileReader(BASH_HINT, reader)

let bwrapCache: boolean | null = null
export function bwrapAvailable(): boolean {
  if (bwrapCache === null) {
    try {
      bwrapCache = process.platform === 'linux' && spawnSync('bwrap', ['--version']).status === 0
    } catch {
      bwrapCache = false
    }
  }
  return bwrapCache
}

/**
 * Encerra o grupo do processo (Linux/macOS: sinal para o process group, senão para o pid).
 * Windows: sem process group nem sinais — `taskkill /T /F` na árvore, para qualquer sinal.
 */
export function killGroup(
  pid: number | undefined,
  signal: NodeJS.Signals,
  platform: NodeJS.Platform = process.platform,
  run?: SpawnSyncFn
): void {
  if (!pid) return
  if (platform === 'win32') {
    taskkillTree(pid, process.env, run)
    return
  }
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      /* já morreu */
    }
  }
}

export const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

export const real = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/** Pastas extras do sandbox: as que existem, pelo realpath (sem repetidas). */
export function sandboxBinds(dirs: string[] | undefined): string[] {
  return [...new Set((dirs ?? []).filter(isDir).map(real))]
}

/** Script executado: trap que reporta o pwd final no fd 3, cd para o diretório inicial, comando. */
export function wrapCommand(command: string): string {
  // Prólogo na MESMA linha do comando: números de linha em mensagens de erro do bash batem.
  return (
    `trap 'builtin pwd >&3 2>/dev/null' EXIT; ` +
    `cd -- "$CLEAR_START_DIR" 2>/dev/null || cd -- "$CLEAR_ROOT_DIR" || exit 1; ` +
    command
  )
}

/** Comando + argv para rodar `script` no shell (via bubblewrap se `sandbox`). */
export function shellArgv(
  shellPath: string,
  flag: string,
  script: string,
  sandbox: boolean,
  rootReal: string,
  roBinds: string[] = []
): [string, string[]] {
  // pastas extras somente leitura (skills ativas): depois do /tmp privado (alcançáveis mesmo lá) e
  // antes da raiz (uma pasta dentro da raiz continua gravável pela montagem da raiz)
  const extra = roBinds
    .filter((d) => d && !isInside(rootReal, d))
    .flatMap((d) => ['--ro-bind', d, d])
  return sandbox
    ? [
        'bwrap',
        [
          '--ro-bind',
          '/',
          '/',
          '--dev',
          '/dev',
          '--proc',
          '/proc',
          '--tmpfs',
          '/tmp',
          ...extra,
          '--bind',
          rootReal,
          rootReal,
          '--chdir',
          rootReal,
          '--die-with-parent',
          shellPath,
          flag,
          script
        ]
      ]
    : [shellPath, [flag, script]]
}

/** Aviso do resultado quando o primeiro plano passa do `timeout_ms` e o comando segue em segundo plano. */
export const backgroundNotice = (id: string, timeoutMs: number): string =>
  `[passou de ${fmtJobDuration(timeoutMs)}: continua em segundo plano como ${id} — shell_logs id=${id} para acompanhar, shell_stop id=${id} para encerrar; você será avisado quando terminar]`

/** Sem texto no resultado: diz se não veio nada mesmo (0 bytes) ou só espaços/linhas em branco. */
export function emptyOutput(bytes: number, ms: number): string {
  const took = `${(Math.max(0, ms) / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s`
  return bytes
    ? `(sem saída visível: ${fmtNum(bytes)} byte${bytes > 1 ? 's' : ''}, só espaços ou linhas em branco, em ${took})`
    : `(sem saída: 0 bytes em ${took})`
}

export function shell(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const command = requireString(args, 'command')
  const timeoutMs = Math.min(
    MAX_TIMER_MS,
    Math.max(1000, Math.floor(optNumber(args, 'timeout_ms') ?? SHELL_DEFAULT_TIMEOUT_MS))
  )
  // já em segundo plano: background=true ou esperar uma linha (wait_for)
  if (optBool(args, 'background') || optString(args, 'wait_for'))
    return startShellJob(args, ctx, timeoutMs)
  const root = ctx.cwd
  if (!existsSync(root)) return Promise.resolve(fail(`Erro: o diretório raiz não existe: ${root}`))
  if (ctx.signal.aborted) return Promise.reject(abortError())

  const notes: string[] = []
  let start = ctx.shell?.dir || root
  if (start !== root && (!isDir(start) || (ctx.confine && !isInside(real(root), real(start))))) {
    notes.push(
      `[o diretório anterior do shell (${start}) não está disponível; começando no diretório raiz]`
    )
    start = root
  }
  const max = maxOutputOf(ctx)
  const sandbox = !!ctx.sandbox && bwrapAvailable()

  const name = optString(args, 'name')
  return shellLaunch({ CLEAR_START_DIR: start, CLEAR_ROOT_DIR: root }).then(
    (launch) => runShell(launch, command, start, root, timeoutMs, notes, max, sandbox, ctx, name),
    // sem shell (Windows): a mensagem explica o que instalar
    (e: Error) => fail(e.message.startsWith('Erro') ? e.message : `Erro: ${e.message}`)
  )
}

function runShell(
  launch: ShellLaunch,
  command: string,
  start: string,
  root: string,
  timeoutMs: number,
  notes: string[],
  max: number,
  sandbox: boolean,
  ctx: ToolContext,
  name?: string
): Promise<ToolResult> {
  if (ctx.signal.aborted) return Promise.reject(abortError())
  return new Promise<ToolResult>((resolvePromise, reject) => {
    const rootReal = real(root)
    // Windows: script/diretório final em arquivos temporários (sem fd 3 nem bwrap)
    let win: WinRun | null = null
    if (launch.windows) {
      try {
        win = prepareWindowsRun(launch.shell, command, { pwd: true, env: launch.env })
      } catch (e) {
        resolvePromise(fail(`Erro ao preparar o shell: ${(e as Error).message}`))
        return
      }
    }
    const env = win ? win.env : launch.env
    const [cmd, argv] = win
      ? [win.command, win.args]
      : shellArgv(
          launch.shell.path,
          launch.flag,
          wrapCommand(command),
          sandbox,
          rootReal,
          sandboxBinds(ctx.roBinds)
        )
    const startedAt = Date.now()
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, argv as string[], {
        cwd: start,
        env,
        detached: process.platform !== 'win32',
        stdio: win ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', 'pipe'],
        // sem isso o Windows abre uma janela de console por comando (no-op nos outros SOs)
        windowsHide: true
      })
    } catch (e) {
      win?.cleanup()
      throw e
    }
    let head = ''
    let tail = ''
    let dropped = 0
    let droppedLines = 0
    let pwdOut = ''
    /** Bytes recebidos (stdout + stderr): "(sem saída)" diz se veio algo mesmo. */
    let bytes = 0
    // um caractere UTF-8 pode chegar partido entre dois blocos do pipe
    const decoders = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') }
    let timedOut = false
    let aborted = false
    let settled = false
    let killTimer: NodeJS.Timeout | null = null

    const onText = (text: string): void => {
      let s = text
      if (head.length < HEAD_KEEP) {
        const take = HEAD_KEEP - head.length
        head += s.slice(0, take)
        s = s.slice(take)
      }
      if (s) {
        tail += s
        if (tail.length > TAIL_KEEP) {
          const cut = tail.slice(0, tail.length - TAIL_KEEP)
          dropped += cut.length
          droppedLines += cut.split('\n').length - 1
          tail = tail.slice(cut.length)
        }
      }
      if (ctx.onOutput)
        ctx.onOutput(tail.length ? (head + tail).slice(-20_000) : head.slice(-20_000))
    }
    const onOut = (d: Buffer): void => {
      bytes += d.length
      onText(decoders.out.write(d))
    }
    const onErr = (d: Buffer): void => {
      bytes += d.length
      onText(decoders.err.write(d))
    }
    child.stdout?.on('data', onOut)
    child.stderr?.on('data', onErr)
    const fd3 = child.stdio[3] as NodeJS.ReadableStream | null | undefined
    fd3?.on('data', (d: Buffer) => {
      pwdOut += d.toString('utf8')
    })
    fd3?.on('error', () => {})

    const terminate = (): void => {
      killGroup(child.pid, 'SIGTERM')
      killTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), 2000)
    }
    // passou do timeout_ms: o comando segue em segundo plano com id (sem chat para registrá-lo —
    // ex.: testes —, é encerrado como antes)
    const toBackground = (): void => {
      // já saiu (só os pipes seguem abertos por um filho): o fim chega pelo 'exit'
      if (settled || child.exitCode !== null || child.signalCode !== null) return
      if (!ctx.chatId) {
        timedOut = true
        terminate()
        return
      }
      const output = dropped
        ? `${head}\n[… ${fmtNum(dropped)} caracteres / ${fmtNum(droppedLines)} linhas descartados no meio …]\n${tail}`
        : head + tail
      // os ouvintes passam para o registro na MESMA volta do event loop (nada se perde)
      child.stdout?.off('data', onOut)
      child.stderr?.off('data', onErr)
      const job = adoptShellJob(
        child,
        { command, cwd: start, startedAt, output, name, decoders },
        ctx
      )
      if (!job) {
        child.stdout?.on('data', onOut)
        child.stderr?.on('data', onErr)
        return
      }
      settled = true
      ctx.signal.removeEventListener('abort', onAbort)
      const full = (head + tail).replace(/\s+$/, '')
      const body = truncateHeadTail(
        full,
        Math.max(1000, max - 400),
        LIMITS.bashHeadRatio,
        bashHint(ctx.reader),
        dropped ? { chars: dropped, lines: droppedLines } : undefined
      )
      const foot = `${backgroundNotice(job.id, timeoutMs)}${notes.length ? '\n' + notes.join('\n') : ''}`
      const r = ok(`${body ? body + '\n' : '(sem saída até agora)\n'}${foot}`)
      if (full) r.spill = { body: output.replace(/\s+$/, ''), foot: `\n${foot}`, tail: true }
      resolvePromise(r)
    }
    const timer = setTimeout(toBackground, timeoutMs)
    const onAbort = (): void => {
      aborted = true
      terminate()
    }
    ctx.signal.addEventListener('abort', onAbort, { once: true })

    const finish = (
      code: number | null,
      sig: NodeJS.Signals | null,
      err?: Error,
      pipeOpen = false
    ): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      ctx.signal.removeEventListener('abort', onAbort)
      if (aborted) {
        reject(abortError())
        return
      }
      if (err) {
        resolvePromise(fail(`Erro ao executar o shell: ${err.message}`))
        return
      }
      // diretório final do shell (Windows: do arquivo, na forma C:\…; o raiz, se for o mesmo
      // caminho com outras barras/maiúsculas — nada de "[cwd: …]" espúrio)
      let reported = win
        ? win.pwdFile && readWindowsPwd(win.pwdFile)
        : pwdOut
            .split('\n')
            .map((l) => l.trim())
            .filter(Boolean)
            .pop()
      if (win && reported && sameWindowsPath(reported, root)) reported = root
      let endDir = reported && isDir(reported) ? reported : start
      if (ctx.confine && !isInside(rootReal, real(endDir))) {
        notes.push(
          `[o shell terminou fora do diretório raiz (${endDir}); a próxima chamada começará no diretório raiz ${root}]`
        )
        endDir = root
      }
      if (ctx.shell) ctx.shell.dir = endDir

      // byte solto no fim (caractere incompleto) ainda preso no decodificador
      onText(decoders.out.end() + decoders.err.end())
      if (pipeOpen)
        notes.push(
          '[o comando terminou, mas um processo filho dele continua com a saída aberta: o que ele imprimir daqui em diante não aparece aqui]'
        )
      const full = (head + tail).replace(/\s+$/, '')
      // versão inline de reserva (cortada no teto); a completa vai em `spill` (arquivo se grande)
      const body = truncateHeadTail(
        full,
        Math.max(1000, max - 400),
        LIMITS.bashHeadRatio,
        bashHint(ctx.reader),
        dropped ? { chars: dropped, lines: droppedLines } : undefined
      )
      const status = timedOut
        ? `[timeout: processo encerrado após ${fmtNum(timeoutMs)} ms]`
        : `[exit code: ${code ?? (sig ? `sinal ${sig}` : '?')}]`
      const where = endDir !== root ? `\n[cwd: ${endDir}]` : ''
      const foot = `${status}${where}${notes.length ? '\n' + notes.join('\n') : ''}`
      const content = `${body || emptyOutput(bytes, Date.now() - startedAt)}\n${foot}`
      const meta = { shellCwd: endDir }
      const r = timedOut ? fail(content, meta) : ok(content, meta)
      // saída grande → arquivo (runToolImpl): trecho do início e do fim + status sempre inline
      const whole = dropped
        ? `${head}\n[… ${fmtNum(dropped)} caracteres / ${fmtNum(droppedLines)} linhas descartados no meio (saída grande demais para guardar) …]\n${tail.replace(/\s+$/, '')}`
        : full
      if (full) r.spill = { body: whole, foot: `\n${foot}`, tail: true }
      resolvePromise(r)
    }
    child.on('error', (e) => finish(null, null, e))
    child.on('close', (code, sig) => finish(code, sig))
    // Processos em background podem manter stdout aberto: após 'exit', espera um pouco e encerra.
    // O setImmediate deixa o event loop ler o que já estava no pipe (app ocupado por mais de 300 ms).
    child.on('exit', (code, sig) => {
      setTimeout(() => setImmediate(() => finish(code, sig, undefined, true)), 300)
    })
    // Windows: arquivos temporários saem quando o processo fecha — depois do finish (que lê o
    // diretório final), também se ele virou segundo plano (adoptShellJob)
    if (win) {
      const cleanup = win.cleanup
      child.once('close', cleanup)
      child.once('error', () => setTimeout(cleanup, 0))
    }
  })
}

/** Nome antigo (testes/compatibilidade). */
export const bash = shell
