// Shell da tool `shell` no Windows (shellEnv.ts → pickShell/shellLaunch quando o SO é win32).
// Por quê: no Windows não há $SHELL nem /bin/bash, e o `bash` do PATH, quando existe, costuma ser o
// do WSL (System32\bash.exe) — outra máquina (Linux), que não vê o PATH nem os programas do Windows.
// - Ordem: Git Bash → PowerShell 7 (pwsh.exe) → Windows PowerShell 5.1 (powershell.exe, sempre
//   presente). Nunca cmd.exe nem o bash do WSL (nada dentro de %SystemRoot% nem de WindowsApps).
// - Git Bash: sem a captura de env `-ilc` (o env de um app GUI no Windows já vem completo do
//   registro, e o PATH que o MSYS imprimiria sai no formato POSIX): process.env +
//   MSYS2_PATH_TYPE=inherit + CHERE_INVOKING=1. O script vai num arquivo temporário rodado com
//   `bash.exe -l <arquivo>` — o parser de linha de comando do runtime MSYS trata aspas, barras e
//   glob do seu jeito e mutilaria o comando. O diretório final volta por arquivo (CLEAR_PWD_FILE):
//   o fd 3 do Linux não chega a um processo MSYS.
// - PowerShell: -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass (npm/npx no PowerShell
//   são .ps1, bloqueados pela política padrão) -OutputFormat Text -File <embrulho>. O comando vai num
//   .ps1 temporário PRÓPRIO (UTF-8 com BOM — sem ele o 5.1 leria ANSI) que o embrulho chama: os erros
//   saem com a linha e o trecho do comando, e um `exit` dele só encerra o arquivo dele — o embrulho
//   ainda descarrega a saída formatada antes de sair (psScript). Nunca -EncodedCommand: no 5.1, com
//   stderr redirecionado, os erros sairiam em CLIXML (`#< CLIXML <Objs…>`), ignorando -OutputFormat
//   (corrigido só no 6.2 — PowerShell PR #8115; ConsoleHost.ErrorFormat).
// - Encerrar: `taskkill /PID <pid> /T /F` pelo caminho absoluto — a árvore inteira (o bash.exe do
//   Git é um lançador que roda o usr\bin\bash.exe) e forçado (processo de console não tem término
//   gracioso). Vale para SIGTERM e SIGKILL.
// Tudo aqui é puro ou injetável (env, exists, spawnSync, pasta temporária) e monta caminhos com
// path.win32 — os testes rodam no Linux (e2e/shellWindows.test.ts).
import { spawnSync, type SpawnSyncOptions } from 'child_process'
import { randomBytes } from 'crypto'
import { readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { win32 } from 'path'
import type { ShellFlavor, ShellKind } from '@shared/shellInfo'

/** Shell escolhido (sem versão). */
export interface PickedShell {
  path: string
  name: ShellKind
  /** Só no Windows: 'git-bash' ou 'windows-powershell' (pwsh sem variante = PowerShell 7). */
  flavor?: ShellFlavor
}

/** Ambiente (process.env ou um objeto dos testes). */
export type WinEnv = Record<string, string | undefined>

/** Nenhum shell no Windows (improvável: o powershell.exe 5.1 vem com o sistema). */
export const NO_WINDOWS_SHELL =
  'Erro: nenhum shell encontrado neste Windows (nem o Git Bash nem o PowerShell). Instale o Git for Windows (https://git-scm.com/download/win) — a tool `shell` passa a usar o Git Bash — ou o PowerShell 7 (winget install Microsoft.PowerShell) e reinicie o ClearChat.'

/**
 * Variável de ambiente lida como no Windows, sem diferenciar maiúsculas (o process.env do Windows
 * já é assim; os objetos dos testes, não).
 */
export function winEnvGet(env: WinEnv, key: string): string | undefined {
  const v = env[key]
  if (v !== undefined) return v
  const k = key.toLowerCase()
  for (const [name, val] of Object.entries(env)) if (name.toLowerCase() === k) return val
  return undefined
}

/** %SystemRoot% (padrão C:\Windows). */
export const systemRoot = (env: WinEnv): string =>
  winEnvGet(env, 'SystemRoot') || winEnvGet(env, 'windir') || 'C:\\Windows'

const unquote = (s: string): string =>
  s
    .trim()
    .replace(/^"(.*)"$/, '$1')
    .trim()

/** Pastas do PATH (só absolutas: nada relativo à pasta atual). */
export function winPathDirs(env: WinEnv): string[] {
  return (winEnvGet(env, 'PATH') ?? '')
    .split(';')
    .map(unquote)
    .filter((d) => d && win32.isAbsolute(d) && /^([a-zA-Z]:[\\/]|\\\\)/.test(d))
}

/** bash do WSL (System32\bash.exe e afins, o alias de WindowsApps): nunca. */
export function isWslBash(p: string, env: WinEnv): boolean {
  const n = win32.normalize(p).toLowerCase()
  const sys = win32.normalize(systemRoot(env)).toLowerCase().replace(/\\+$/, '')
  return (
    n.startsWith(sys + '\\') ||
    /\\(system32|sysnative|syswow64)\\/.test(n) ||
    n.includes('\\windowsapps\\')
  )
}

/** Pasta de um git.exe do PATH → bash do Git: `<raiz>\cmd`, `<raiz>\bin`, `<raiz>\mingw64\bin`. */
export function gitBashFromGitDir(dir: string): string | null {
  const d = win32.normalize(dir).replace(/[\\/]+$/, '')
  const base = win32.basename(d).toLowerCase()
  const parent = win32.dirname(d)
  let root: string | null = null
  if (base === 'cmd') root = parent
  else if (base === 'bin')
    root = win32.basename(parent).toLowerCase() === 'mingw64' ? win32.dirname(parent) : parent
  return root && root !== d ? win32.join(root, 'bin', 'bash.exe') : null
}

/** Pastas (variável + resto) onde o Git for Windows costuma instalar o bash, na ordem. */
const GIT_BASH_DIRS: readonly [string, ...string[]][] = [
  ['ProgramFiles', 'Git', 'bin', 'bash.exe'],
  ['ProgramW6432', 'Git', 'bin', 'bash.exe'],
  ['ProgramFiles(x86)', 'Git', 'bin', 'bash.exe'],
  ['LOCALAPPDATA', 'Programs', 'Git', 'bin', 'bash.exe'],
  ['USERPROFILE', 'scoop', 'apps', 'git', 'current', 'bin', 'bash.exe']
]

/**
 * Escolha pura do shell no Windows: Git Bash (CLAUDE_CODE_GIT_BASH_PATH, instalações conhecidas,
 * derivado de um git.exe do PATH) → PowerShell 7 → Windows PowerShell 5.1 → null.
 */
export function pickWindowsShell(env: WinEnv, exists: (p: string) => boolean): PickedShell | null {
  const usable = (p: string | null | undefined): p is string =>
    !!p && !isWslBash(p, env) && exists(p)
  const gitBash = (path: string): PickedShell => ({ path, name: 'bash', flavor: 'git-bash' })

  const custom = unquote(winEnvGet(env, 'CLAUDE_CODE_GIT_BASH_PATH') ?? '')
  if (custom && win32.isAbsolute(custom) && usable(custom)) return gitBash(custom)
  for (const [key, ...rest] of GIT_BASH_DIRS) {
    const base = winEnvGet(env, key)
    const p = base ? win32.join(unquote(base), ...rest) : null
    if (usable(p)) return gitBash(p)
  }
  const dirs = winPathDirs(env)
  for (const dir of dirs) {
    if (!exists(win32.join(dir, 'git.exe'))) continue
    const p = gitBashFromGitDir(dir)
    if (usable(p)) return gitBash(p)
  }

  const pf = winEnvGet(env, 'ProgramFiles')
  const pwsh7 = pf ? win32.join(unquote(pf), 'PowerShell', '7', 'pwsh.exe') : null
  if (pwsh7 && exists(pwsh7)) return { path: pwsh7, name: 'pwsh' }
  for (const dir of dirs) {
    const p = win32.join(dir, 'pwsh.exe')
    if (exists(p)) return { path: p, name: 'pwsh' }
  }

  const ps51 = win32.join(
    systemRoot(env),
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe'
  )
  if (exists(ps51)) return { path: ps51, name: 'pwsh', flavor: 'windows-powershell' }
  return null
}

// ---------------- versão ----------------

/** Argumentos para obter a versão: `--version` (bash/zsh) ou $PSVersionTable (PowerShell). */
export function shellVersionArgs(name: ShellKind): string[] {
  return name === 'pwsh'
    ? [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$PSVersionTable.PSVersion.ToString()'
      ]
    : ['--version']
}

/** Versão do PowerShell: "7.4.6"; no 5.1 só "5.1" (o resto é o build do Windows, que muda). */
export function parsePwshVersion(out: string): string | undefined {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(out)
  if (!m) return undefined
  return Number(m[1]) <= 5 || m[3] === undefined ? `${m[1]}.${m[2]}` : `${m[1]}.${m[2]}.${m[3]}`
}

// ---------------- scripts ----------------

/** Caminho com barras normais: o MSYS aceita `C:/x` e não trata `\` como escape. */
export const toSlashes = (p: string): string => p.replace(/\\/g, '/')

/**
 * Script do Git Bash. Primeiro plano (`pwd`): um trap EXIT grava o diretório final em
 * $CLEAR_PWD_FILE (`pwd -W` dá `C:/...`) e o cd cai no raiz se o diretório inicial sumiu. Segundo
 * plano: só o cd. Prólogo na MESMA linha do comando (números de linha dos erros batem).
 */
export function gitBashScript(command: string, pwd: boolean): string {
  return pwd
    ? `trap '{ builtin pwd -W 2>/dev/null || builtin pwd; } > "$CLEAR_PWD_FILE"' EXIT; ` +
        `cd -- "$CLEAR_START_DIR" 2>/dev/null || cd -- "$CLEAR_ROOT_DIR" || exit 1; ${command}\n`
    : `cd -- "$CLEAR_START_DIR" || exit 1; ${command}\n`
}

/**
 * Embrulho do PowerShell (só ASCII, igual para todo comando): roda o arquivo do comando
 * ($env:CLEAR_CMD_FILE) e sai com o exit code dele.
 * - Saída em UTF-8 ([Console]::OutputEncoding, $OutputEncoding), sem barras de progresso
 *   ($ProgressPreference — não há terminal, e no 5.1 elas deixam o Invoke-WebRequest lento) e sem
 *   cores ANSI ($PSStyle, no 7). No 5.1, `>`, Set-Content, Get-Content… usam UTF-8 por padrão, como
 *   no 7 (lá o `utf8` grava com BOM; o padrão dele seria UTF-16 no `>` e ANSI no resto).
 * - `| Out-Default`: o PowerShell segura os primeiros objetos (~300 ms) para calcular as colunas da
 *   tabela; um `exit` com eles pendentes PERDIA a saída inteira, com exit code 0 (2026-12-29:
 *   `Get-Location; 'texto'` voltava vazio). Fechar o pipeline antes de sair descarrega tudo.
 * - Erro que interrompe: capturado dentro do pipeline (o que já saiu é descarregado) e escrito como
 *   o PowerShell o formata — mensagem, linha e trecho — mais a pilha, se passou por funções. Nunca
 *   Write-Error: ele trocava a posição pela do embrulho e a categoria por [Write-Error].
 * - Diretório: $env:CLEAR_START_DIR (primeiro plano: se falhar, o raiz); no fim, o diretório final vai
 *   para $env:CLEAR_PWD_FILE (primeiro plano).
 * - Exit code: o do último programa nativo (ou do `exit N` do comando), se não for 0; 1 se um erro do
 *   PowerShell interrompeu o comando; senão 0. No 5.1 o stderr de um programa nativo vira erro
 *   "NativeCommandError" (com o programa tendo dado certo): isso sozinho não conta como erro.
 */
export function psScript(pwd: boolean): string {
  const fail = '[Console]::Error.WriteLine($_.Exception.Message); exit 1'
  return [
    "$ErrorActionPreference = 'Continue'",
    "$ProgressPreference = 'SilentlyContinue'",
    'try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch { }',
    '$OutputEncoding = [Text.UTF8Encoding]::new($false)',
    "if ($PSStyle) { $PSStyle.OutputRendering = 'PlainText' }",
    'if ($PSVersionTable.PSVersion.Major -lt 6) {',
    "  foreach ($__clearchatCmd in 'Out-File', 'Set-Content', 'Add-Content', 'Get-Content', 'Export-Csv') { $PSDefaultParameterValues[$__clearchatCmd + ':Encoding'] = 'utf8' }",
    '}',
    pwd
      ? `try { Set-Location -LiteralPath $env:CLEAR_START_DIR -ErrorAction Stop } catch { try { Set-Location -LiteralPath $env:CLEAR_ROOT_DIR -ErrorAction Stop } catch { ${fail} } }`
      : `try { Set-Location -LiteralPath $env:CLEAR_START_DIR -ErrorAction Stop } catch { ${fail} }`,
    '$__clearchatOk = $true',
    '$__clearchatFail = $null',
    '$__clearchatErrors = $Error.Count',
    'try {',
    '  & { try { & $env:CLEAR_CMD_FILE; $script:__clearchatOk = $? } catch { $script:__clearchatFail = $_ } } | Out-Default',
    '} finally {',
    pwd
      ? '  try { [IO.File]::WriteAllText($env:CLEAR_PWD_FILE, (Get-Location).ProviderPath) } catch { }'
      : '',
    '}',
    'if ($__clearchatFail) {',
    '  [Console]::Error.WriteLine(($__clearchatFail | Out-String -Width 1000).Trim())',
    '  $__clearchatStack = @("$($__clearchatFail.ScriptStackTrace)" -split \'\\r?\\n\' | Where-Object { $_ -and -not $_.Contains($PSCommandPath) })',
    "  if ($__clearchatStack.Count -gt 1) { [Console]::Error.WriteLine('Pilha:' + [Environment]::NewLine + ($__clearchatStack -join [Environment]::NewLine)) }",
    '  $__clearchatOk = $false',
    '} elseif (-not $__clearchatOk -and -not $LASTEXITCODE) {',
    '  $__clearchatNew = [Math]::Min($Error.Count - $__clearchatErrors, $Error.Count)',
    '  if ($__clearchatNew -gt 0 -and -not @($Error[0..($__clearchatNew - 1)] | Where-Object { "$($_.FullyQualifiedErrorId)" -notlike \'NativeCommandError*\' })) { $__clearchatOk = $true }',
    '}',
    'if ($LASTEXITCODE) { exit $LASTEXITCODE }',
    'if (-not $__clearchatOk) { exit 1 }',
    'exit 0',
    ''
  ].join('\r\n')
}

const PS_ARGS = [
  '-NoLogo',
  '-NoProfile',
  '-NonInteractive',
  '-ExecutionPolicy',
  'Bypass',
  '-OutputFormat',
  'Text'
]

// ---------------- execução ----------------

export interface WinRunPlan {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  /** Arquivos temporários a criar antes do spawn (e apagar ao terminar). */
  files: { path: string; content: string }[]
  /** Arquivo onde o shell grava o diretório final (primeiro plano). */
  pwdFile?: string
}

/**
 * Plano puro (testável): executável, argv, env e arquivos temporários para rodar `command` no
 * shell do Windows. `pwd` = primeiro plano (diretório final por arquivo e cd com fallback no raiz).
 * Os nomes têm um espaço de propósito: o Node então põe o caminho entre aspas duplas na linha de
 * comando, e o runtime do MSYS o lê como literal (sem aspas, um ' ou {} no %TEMP% viraria aspas/glob).
 */
export function windowsRunPlan(
  shell: PickedShell,
  command: string,
  o: { pwd: boolean; env: NodeJS.ProcessEnv; tmpDir: string; id: string }
): WinRunPlan {
  // separador da própria pasta (no Windows, `\`; os testes no Linux usam uma pasta POSIX de verdade)
  const sep = o.tmpDir.includes('\\') ? '\\' : '/'
  const base = `${o.tmpDir.replace(/[\\/]+$/, '')}${sep}ClearChat shell ${o.id}`
  const pwdFile = o.pwd ? `${base}.pwd` : undefined
  if (shell.name === 'pwsh') {
    // o nome do arquivo do comando aparece nos erros dele ("No C:\\…\\ClearChat shell <id>.ps1:3")
    const file = `${base}.ps1`
    const runner = `${base} run.ps1`
    return {
      command: shell.path,
      args: [...PS_ARGS, '-File', runner],
      env: {
        ...o.env,
        CLEAR_CMD_FILE: file,
        ...(pwdFile ? { CLEAR_PWD_FILE: pwdFile } : {})
      },
      files: [
        { path: file, content: `\uFEFF${command}\r\n` },
        { path: runner, content: psScript(o.pwd) }
      ],
      pwdFile
    }
  }
  const file = `${base}.sh`
  const env: NodeJS.ProcessEnv = { ...o.env, MSYS2_PATH_TYPE: 'inherit', CHERE_INVOKING: '1' }
  for (const k of ['CLEAR_START_DIR', 'CLEAR_ROOT_DIR']) {
    const v = env[k]
    if (v) env[k] = toSlashes(v)
  }
  if (pwdFile) env.CLEAR_PWD_FILE = toSlashes(pwdFile)
  return {
    command: shell.path,
    args: ['-l', toSlashes(file)],
    env,
    files: [{ path: file, content: gitBashScript(command, o.pwd) }],
    pwdFile
  }
}

export interface WinRun {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  pwdFile?: string
  /** Apaga os arquivos temporários (idempotente; nunca lança). */
  cleanup: () => void
}

/** Cria os arquivos temporários do plano (nome aleatório em os.tmpdir()) e devolve como rodar. */
export function prepareWindowsRun(
  shell: PickedShell,
  command: string,
  o: { pwd: boolean; env: NodeJS.ProcessEnv },
  tmpDir: string = tmpdir()
): WinRun {
  const plan = windowsRunPlan(shell, command, {
    ...o,
    tmpDir,
    id: randomBytes(8).toString('hex')
  })
  const owned = [...plan.files.map((f) => f.path), ...(plan.pwdFile ? [plan.pwdFile] : [])]
  let cleaned = false
  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    for (const f of owned)
      try {
        rmSync(f, { force: true })
      } catch {
        /* preso ou já apagado */
      }
  }
  try {
    for (const f of plan.files) writeFileSync(f.path, f.content, { flag: 'wx' })
  } catch (e) {
    cleanup()
    throw e
  }
  return { command: plan.command, args: plan.args, env: plan.env, pwdFile: plan.pwdFile, cleanup }
}

/**
 * Diretório informado pelo shell → forma do Windows: `C:/x/y` (pwd -W), `/c/x/y` (pwd sem -W) ou
 * `C:\x\y` (PowerShell) → `C:\x\y` (letra do drive maiúscula, sem barra no fim).
 */
export function normalizeWindowsPwd(p: string): string {
  let s = p.trim()
  const m = /^\/([A-Za-z])(\/.*)?$/.exec(s)
  if (m) s = `${m[1]}:${m[2] ?? '\\'}`
  s = win32.normalize(s)
  if (/^[a-z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1)
  if (!/^[A-Za-z]:\\$/.test(s)) s = s.replace(/\\+$/, '')
  return s
}

/** Mesmo caminho no Windows (sem diferenciar maiúsculas nem a barra do fim)? */
export function sameWindowsPath(a: string, b: string): boolean {
  return normalizeWindowsPwd(a).toLowerCase() === normalizeWindowsPwd(b).toLowerCase()
}

/** Lê o diretório final gravado pelo shell (última linha; BOM ignorado). undefined = nada. */
export function readWindowsPwd(file: string): string | undefined {
  try {
    const line = readFileSync(file, 'utf8')
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop()
    return line ? normalizeWindowsPwd(line) : undefined
  } catch {
    return undefined
  }
}

// ---------------- encerrar ----------------

export type SpawnSyncFn = (
  command: string,
  args: readonly string[],
  options: SpawnSyncOptions
) => unknown

/** Encerra a árvore do processo: `taskkill /PID <pid> /T /F` (síncrono, sem janela). */
export function taskkillTree(
  pid: number,
  env: WinEnv = process.env,
  run: SpawnSyncFn = spawnSync
): void {
  try {
    run(
      win32.join(systemRoot(env), 'System32', 'taskkill.exe'),
      ['/PID', String(pid), '/T', '/F'],
      { stdio: 'ignore', windowsHide: true, timeout: 10_000 }
    )
  } catch {
    /* já morreu / taskkill indisponível */
  }
}
