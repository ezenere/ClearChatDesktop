/* eslint-disable @typescript-eslint/no-explicit-any */
// Testes unitários (sem Electron, rodam no Linux): tool `shell` no Windows — escolha do shell (Git
// Bash → PowerShell 7 → Windows PowerShell 5.1; nunca WSL), argv/script do Git Bash e do PowerShell
// (arquivo do comando + embrulho, também num pwsh de verdade se houver), diretório final por arquivo
// (C:/… → C:\…), taskkill/groupAlive, descrição e rótulo de cada tipo, Linux/macOS inalterados e
// as regras da Read nativa do Claude Code com caminho do Windows.
// Rodar: node --import ./e2e/ts-hooks.mjs --test e2e/shellWindows.test.ts
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  gitBashFromGitDir,
  gitBashScript,
  isWslBash,
  NO_WINDOWS_SHELL,
  normalizeWindowsPwd,
  parsePwshVersion,
  pickWindowsShell,
  prepareWindowsRun,
  psScript,
  readWindowsPwd,
  sameWindowsPath,
  shellVersionArgs,
  taskkillTree,
  windowsRunPlan
} from '../src/main/tools/shellWindows.ts'
import {
  _setShell,
  _setUserEnv,
  parseShellVersion,
  pickShell,
  shellInfoLite,
  shellLabel,
  shellLaunch
} from '../src/main/tools/shellEnv.ts'
import { killGroup, shell } from '../src/main/tools/bash.ts'
import { findProgram, windowsContextLines, type WinProbe } from '../src/main/tools/winContext.ts'
import { environmentBlock } from '../src/main/agent/request.ts'
import { groupAlive } from '../src/main/tools/processes.ts'
import { shellDescriptionPrefix, shellInfoLabel } from '../src/shared/shellInfo.ts'
import { shellToolDefinition, TOOL_DEFINITIONS } from '../src/shared/tools.ts'
import { readRules, ruleAbs } from '../src/main/engines/claudeCode.ts'

const TMP = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-shellwin-'))
after(() => rmSync(TMP, { recursive: true, force: true }))

/** Ambiente típico de um Windows 11 x64 (chaves com a grafia real do Windows). */
const WIN_ENV = {
  SystemRoot: 'C:\\Windows',
  ProgramFiles: 'C:\\Program Files',
  ProgramW6432: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  LOCALAPPDATA: 'C:\\Users\\Eduardo\\AppData\\Local',
  USERPROFILE: 'C:\\Users\\Eduardo',
  Path: 'C:\\Windows\\system32;C:\\Windows;C:\\Users\\Eduardo\\AppData\\Local\\Microsoft\\WindowsApps'
}
const has =
  (...paths: string[]) =>
  (p: string): boolean =>
    paths.includes(p)
const GIT_PF = 'C:\\Program Files\\Git\\bin\\bash.exe'
const PS51 = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const PWSH7 = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'

// ---------------- escolha ----------------

test('Windows: Git Bash nas instalações conhecidas, na ordem; CLAUDE_CODE_GIT_BASH_PATH primeiro', () => {
  const gb = (path: string): any => ({ path, name: 'bash', flavor: 'git-bash' })
  // tudo existe: a variável vence
  const custom = 'D:\\Ferramentas\\Git\\bin\\bash.exe'
  const all = (): boolean => true
  assert.deepEqual(
    pickWindowsShell({ ...WIN_ENV, CLAUDE_CODE_GIT_BASH_PATH: custom }, all),
    gb(custom)
  )
  // variável com aspas também vale; inexistente é ignorada
  assert.deepEqual(
    pickWindowsShell({ ...WIN_ENV, CLAUDE_CODE_GIT_BASH_PATH: `"${custom}"` }, has(custom)),
    gb(custom)
  )
  assert.deepEqual(
    pickWindowsShell({ ...WIN_ENV, CLAUDE_CODE_GIT_BASH_PATH: custom }, has(GIT_PF)),
    gb(GIT_PF)
  )
  // cada local conhecido sozinho
  const cases: [Record<string, string>, string][] = [
    [{ ProgramFiles: 'C:\\Program Files' }, GIT_PF],
    [{ ProgramW6432: 'E:\\Apps' }, 'E:\\Apps\\Git\\bin\\bash.exe'],
    [
      { 'ProgramFiles(x86)': 'C:\\Program Files (x86)' },
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe'
    ],
    [
      { LOCALAPPDATA: 'C:\\Users\\Eduardo\\AppData\\Local' },
      'C:\\Users\\Eduardo\\AppData\\Local\\Programs\\Git\\bin\\bash.exe'
    ],
    [
      { USERPROFILE: 'C:\\Users\\Eduardo' },
      'C:\\Users\\Eduardo\\scoop\\apps\\git\\current\\bin\\bash.exe'
    ]
  ]
  for (const [env, expected] of cases)
    assert.deepEqual(
      pickWindowsShell({ ...env, SystemRoot: 'C:\\Windows' }, has(expected)),
      gb(expected)
    )
  // ordem: ProgramFiles antes de LOCALAPPDATA
  const local = 'C:\\Users\\Eduardo\\AppData\\Local\\Programs\\Git\\bin\\bash.exe'
  assert.deepEqual(pickWindowsShell(WIN_ENV, has(local, GIT_PF)), gb(GIT_PF))
  // chaves sem diferenciar maiúsculas (como o process.env do Windows)
  assert.deepEqual(
    pickWindowsShell({ PROGRAMFILES: 'C:\\Program Files', SYSTEMROOT: 'C:\\Windows' }, has(GIT_PF)),
    gb(GIT_PF)
  )
  // via pickShell com a plataforma injetada ($SHELL ignorado no Windows)
  assert.deepEqual(pickShell('/bin/zsh', has(GIT_PF, '/bin/zsh'), 'win32', WIN_ENV), gb(GIT_PF))
})

test('Windows: derivado de um git.exe do PATH (cmd, bin, mingw64\\bin); relativo e WindowsApps ignorados', () => {
  const root = 'D:\\Tools\\Git'
  const bash = `${root}\\bin\\bash.exe`
  for (const dir of [
    `${root}\\cmd`,
    `${root}\\bin`,
    `${root}\\mingw64\\bin`,
    `"${root}\\cmd"`,
    `${root}\\cmd\\`
  ]) {
    const env = { SystemRoot: 'C:\\Windows', PATH: `C:\\Windows\\system32;${dir};C:\\x` }
    const clean = dir.replace(/"/g, '').replace(/\\$/, '')
    assert.deepEqual(
      pickWindowsShell(env, has(`${clean}\\git.exe`, bash)),
      { path: bash, name: 'bash', flavor: 'git-bash' },
      dir
    )
  }
  assert.equal(gitBashFromGitDir(`${root}\\mingw64\\bin`), bash)
  assert.equal(gitBashFromGitDir(`${root}\\cmd`), bash)
  assert.equal(gitBashFromGitDir(`${root}\\libexec`), null)
  // git.exe numa pasta relativa (seria a pasta atual): ignorado
  assert.equal(
    pickWindowsShell({ PATH: 'Git\\cmd' }, has('Git\\cmd\\git.exe', 'Git\\bin\\bash.exe')),
    null
  )
  // git.exe existe mas o bash derivado não: segue para o PowerShell
  assert.deepEqual(
    pickWindowsShell({ ...WIN_ENV, PATH: `${root}\\cmd` }, has(`${root}\\cmd\\git.exe`, PS51)),
    {
      path: PS51,
      name: 'pwsh',
      flavor: 'windows-powershell'
    }
  )
})

test('Windows: o bash do WSL nunca (System32, WindowsApps), nem pela variável nem pelo PATH', () => {
  const wsl = 'C:\\Windows\\System32\\bash.exe'
  const alias = 'C:\\Users\\Eduardo\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe'
  for (const p of [wsl, 'c:\\windows\\sysnative\\bash.exe', alias, 'C:/Windows/System32/bash.exe'])
    assert.ok(isWslBash(p, WIN_ENV), p)
  assert.ok(!isWslBash(GIT_PF, WIN_ENV))
  assert.ok(isWslBash('D:\\WinOS\\System32\\bash.exe', { SystemRoot: 'D:\\WinOS' }))
  const all = (): boolean => true
  // a variável aponta para o WSL: recusada, segue para o Git do Program Files
  assert.deepEqual(pickWindowsShell({ ...WIN_ENV, CLAUDE_CODE_GIT_BASH_PATH: wsl }, all), {
    path: GIT_PF,
    name: 'bash',
    flavor: 'git-bash'
  })
  // só o WSL "existe" (e um git.exe em WindowsApps): cai no PowerShell
  const env = { SystemRoot: 'C:\\Windows', CLAUDE_CODE_GIT_BASH_PATH: wsl, PATH: WIN_ENV.Path }
  const aliasGit = 'C:\\Users\\Eduardo\\AppData\\Local\\Microsoft\\WindowsApps\\git.exe'
  assert.deepEqual(
    pickWindowsShell(env, has(wsl, alias, aliasGit, 'C:\\Windows\\system32\\bash.exe', PS51)),
    { path: PS51, name: 'pwsh', flavor: 'windows-powershell' }
  )
})

test('Windows: sem Git Bash → PowerShell 7 (Program Files, depois PATH) → 5.1 → nada', () => {
  assert.deepEqual(pickWindowsShell(WIN_ENV, has(PWSH7, PS51)), { path: PWSH7, name: 'pwsh' })
  const scoopPwsh = 'C:\\Users\\Eduardo\\scoop\\shims\\pwsh.exe'
  assert.deepEqual(
    pickWindowsShell(
      { ...WIN_ENV, Path: `C:\\Users\\Eduardo\\scoop\\shims;${WIN_ENV.Path}` },
      has(scoopPwsh, PS51)
    ),
    { path: scoopPwsh, name: 'pwsh' }
  )
  assert.deepEqual(pickWindowsShell(WIN_ENV, has(PS51)), {
    path: PS51,
    name: 'pwsh',
    flavor: 'windows-powershell'
  })
  // %SystemRoot% ausente: C:\Windows
  assert.deepEqual(pickWindowsShell({}, has(PS51)), {
    path: PS51,
    name: 'pwsh',
    flavor: 'windows-powershell'
  })
  assert.equal(
    pickWindowsShell(WIN_ENV, () => false),
    null
  )
  assert.equal(
    pickShell(undefined, () => false, 'win32', WIN_ENV),
    null
  )
  // nunca cmd.exe
  assert.equal(pickWindowsShell(WIN_ENV, has('C:\\Windows\\System32\\cmd.exe')), null)
})

test('Linux/macOS: pickShell inalterado (env do Windows ignorado)', () => {
  const exists = has('/bin/zsh', '/bin/bash', '/usr/local/bin/fish', GIT_PF, PS51)
  for (const platform of ['linux', 'darwin'] as const) {
    assert.deepEqual(pickShell('/bin/zsh', exists, platform, WIN_ENV), {
      path: '/bin/zsh',
      name: 'zsh'
    })
    assert.deepEqual(pickShell('/usr/local/bin/fish', exists, platform, WIN_ENV), {
      path: '/bin/bash',
      name: 'bash'
    })
    assert.deepEqual(
      pickShell(undefined, () => false, platform, WIN_ENV),
      {
        path: 'bash',
        name: 'bash'
      }
    )
  }
})

test('versões: PowerShell 7 / 5.1 (sem o build) / Git Bash; argumentos', () => {
  assert.equal(parsePwshVersion('7.4.6\r\n'), '7.4.6')
  assert.equal(parsePwshVersion('5.1.26100.2161\r\n'), '5.1')
  assert.equal(parsePwshVersion('7.5.0-preview.3'), '7.5.0')
  assert.equal(parsePwshVersion('erro'), undefined)
  assert.equal(parseShellVersion('pwsh', '7.4.6'), '7.4.6')
  assert.equal(
    parseShellVersion('bash', 'GNU bash, version 5.2.37(1)-release (x86_64-pc-msys)'),
    '5.2.37'
  )
  assert.deepEqual(shellVersionArgs('bash'), ['--version'])
  const ps = shellVersionArgs('pwsh')
  assert.equal(ps.at(-1), '$PSVersionTable.PSVersion.ToString()')
  assert.ok(ps.includes('-NoProfile') && ps.includes('-NonInteractive'))
})

// ---------------- argv / scripts ----------------

const TEMP = 'C:\\Users\\Eduardo\\AppData\\Local\\Temp'
const ROOT = 'C:\\Users\\Eduardo\\Documents\\EAWARE\\eProdutor - Client'
const START = `${ROOT}\\src`
const baseEnv = { Path: 'C:\\Windows', CLEAR_START_DIR: START, CLEAR_ROOT_DIR: ROOT }
const GIT_BASH = { path: GIT_PF, name: 'bash', flavor: 'git-bash' } as const
const PWSH = { path: PWSH7, name: 'pwsh' } as const
const WINPS = { path: PS51, name: 'pwsh', flavor: 'windows-powershell' } as const
/** Comando com tudo que um parser de linha de comando mutilaria. */
const NASTY = `echo "a b" 'c\\d' *.txt {x,y} $HOME ação && grep -r "x" . | head -1`

test('Git Bash: bash.exe -l <arquivo>, script com o comando intacto, env MSYS e caminhos com /', () => {
  const p = windowsRunPlan(GIT_BASH, NASTY, { pwd: true, env: baseEnv, tmpDir: TEMP, id: 'abc' })
  assert.equal(p.command, GIT_PF)
  assert.deepEqual(p.args, ['-l', 'C:/Users/Eduardo/AppData/Local/Temp/ClearChat shell abc.sh'])
  assert.equal(p.files.length, 1)
  assert.equal(p.files[0].path, `${TEMP}\\ClearChat shell abc.sh`)
  assert.equal(
    p.files[0].content,
    `trap '{ builtin pwd -W 2>/dev/null || builtin pwd; } > "$CLEAR_PWD_FILE"' EXIT; cd -- "$CLEAR_START_DIR" 2>/dev/null || cd -- "$CLEAR_ROOT_DIR" || exit 1; ${NASTY}\n`
  )
  assert.equal(p.pwdFile, `${TEMP}\\ClearChat shell abc.pwd`)
  assert.equal(p.env.CLEAR_PWD_FILE, 'C:/Users/Eduardo/AppData/Local/Temp/ClearChat shell abc.pwd')
  assert.equal(p.env.CLEAR_START_DIR, 'C:/Users/Eduardo/Documents/EAWARE/eProdutor - Client/src')
  assert.equal(p.env.CLEAR_ROOT_DIR, 'C:/Users/Eduardo/Documents/EAWARE/eProdutor - Client')
  assert.equal(p.env.MSYS2_PATH_TYPE, 'inherit')
  assert.equal(p.env.CHERE_INVOKING, '1')
  assert.equal(p.env.Path, 'C:\\Windows', 'o resto do env vem como está')
  assert.ok(!p.args.some((a) => a.includes('echo')), 'o comando nunca vai na linha de comando')
  // segundo plano: sem trap nem arquivo de pwd
  const bg = windowsRunPlan(GIT_BASH, 'npm run dev', {
    pwd: false,
    env: baseEnv,
    tmpDir: TEMP,
    id: 'b'
  })
  assert.equal(bg.files[0].content, 'cd -- "$CLEAR_START_DIR" || exit 1; npm run dev\n')
  assert.equal(bg.pwdFile, undefined)
  assert.equal(bg.env.CLEAR_PWD_FILE, undefined)
  assert.equal(gitBashScript('x', false), 'cd -- "$CLEAR_START_DIR" || exit 1; x\n')
})

test('Git Bash: o script roda num bash de verdade — cd persiste por arquivo, fallback do pwd -W, exit code', () => {
  const root = join(TMP, 'raiz com espaço')
  mkdirSync(join(root, 'sub'), { recursive: true })
  writeFileSync(join(root, 'sub', "it's.txt"), '')
  const env = { ...process.env, CLEAR_START_DIR: join(TMP, 'sumiu'), CLEAR_ROOT_DIR: root }
  const run = prepareWindowsRun(
    GIT_BASH,
    `cd sub && printf '%s|' "a b" 'c\\d' *.txt; exit 3`,
    { pwd: true, env },
    TMP
  )
  try {
    assert.ok(existsSync(run.args[1]), 'script criado')
    // sem -l: não carrega o perfil desta máquina (no Git Bash o -l é o que vale)
    const r = spawnSync('/bin/bash', [run.args[1]], { env: run.env, encoding: 'utf8' })
    assert.equal(r.status, 3, r.stderr)
    assert.equal(r.stdout, "a b|c\\d|it's.txt|")
    // bash do Linux não tem `pwd -W`: o fallback grava o pwd comum
    assert.equal(readFileSync(run.pwdFile!, 'utf8').trim(), join(root, 'sub'))
  } finally {
    run.cleanup()
  }
  assert.ok(!existsSync(run.args[1]) && !existsSync(run.pwdFile!), 'arquivos apagados')
  run.cleanup() // idempotente
})

test('PowerShell (7 e 5.1): comando num .ps1 próprio com BOM + embrulho com -File; nada no comando muda', () => {
  for (const sh of [PWSH, WINPS]) {
    const p = windowsRunPlan(sh, NASTY, { pwd: true, env: baseEnv, tmpDir: TEMP, id: 'abc' })
    assert.equal(p.command, sh.path)
    assert.deepEqual(p.args, [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-OutputFormat',
      'Text',
      '-File',
      `${TEMP}\\ClearChat shell abc run.ps1`
    ])
    assert.deepEqual(p.files, [
      // BOM: sem ele o 5.1 leria o arquivo em ANSI
      { path: `${TEMP}\\ClearChat shell abc.ps1`, content: `\uFEFF${NASTY}\r\n` },
      { path: `${TEMP}\\ClearChat shell abc run.ps1`, content: psScript(true) }
    ])
    assert.equal(p.env.CLEAR_CMD_FILE, p.files[0].path)
    assert.equal(p.pwdFile, `${TEMP}\\ClearChat shell abc.pwd`)
    assert.equal(p.env.CLEAR_PWD_FILE, p.pwdFile, 'PowerShell: caminho do Windows')
    assert.equal(p.env.CLEAR_START_DIR, START)
    assert.equal(p.env.MSYS2_PATH_TYPE, undefined)
  }
  const script = psScript(true)
  assert.match(script, /^[\x20-\x7e\r\n]*$/, 'embrulho só ASCII')
  assert.doesNotMatch(script, /Write-Error/, 'reemitir o erro perdia a linha')
  // segundo plano: sem fallback no raiz e sem gravar o pwd
  const bg = windowsRunPlan(WINPS, 'npm run dev', {
    pwd: false,
    env: baseEnv,
    tmpDir: TEMP,
    id: 'w'
  })
  assert.equal(bg.pwdFile, undefined)
  assert.doesNotMatch(bg.files[1].content, /CLEAR_ROOT_DIR|WriteAllText|CLEAR_PWD_FILE/)
  assert.match(
    bg.files[1].content,
    /Set-Location -LiteralPath \$env:CLEAR_START_DIR -ErrorAction Stop \} catch \{ \[Console\]::Error\.WriteLine\(\$_\.Exception\.Message\); exit 1 \}/
  )
  // arquivos reais (pasta POSIX nos testes): criados e apagados
  const run = prepareWindowsRun(WINPS, 'Get-ChildItem', { pwd: true, env: baseEnv }, TMP)
  const cmd = run.env.CLEAR_CMD_FILE!
  assert.equal(readFileSync(cmd, 'utf8'), '\uFEFFGet-ChildItem\r\n')
  assert.equal(readFileSync(run.args.at(-1)!, 'utf8'), psScript(true))
  writeFileSync(run.pwdFile!, 'C:\\x') // o que o PowerShell gravaria
  run.cleanup()
  for (const f of [cmd, run.args.at(-1)!, run.pwdFile!]) assert.ok(!existsSync(f))
})

// PowerShell de verdade (o 7 roda no Linux/macOS): `pwsh` do PATH ou CLEARCHAT_TEST_PWSH=<caminho>.
const REAL_PWSH = process.env.CLEARCHAT_TEST_PWSH || 'pwsh'
const hasPwsh = spawnSync(REAL_PWSH, ['-NoProfile', '-Command', 'exit 0']).status === 0

test(
  'PowerShell de verdade: saída formatada não se perde, erro com linha e trecho, exit code',
  { skip: !hasPwsh && 'sem pwsh' },
  () => {
    const root = join(TMP, 'ps')
    mkdirSync(root, { recursive: true })
    const run = (
      command: string
    ): { out: string; err: string; code: number | null; pwd: string } => {
      const env = { ...process.env, CLEAR_START_DIR: root, CLEAR_ROOT_DIR: root }
      const r = prepareWindowsRun(
        { path: REAL_PWSH, name: 'pwsh' },
        command,
        { pwd: true, env },
        TMP
      )
      const p = spawnSync(r.command, r.args, { env: r.env, encoding: 'utf8' })
      const pwd = readFileSync(r.pwdFile!, 'utf8')
      r.cleanup()
      return { out: p.stdout, err: p.stderr, code: p.status, pwd }
    }
    // objetos sem formato predefinido + fim do script (2026-12-29: voltava vazio com exit code 0)
    for (const tail of ['', '\nexit 0', '; Start-Sleep -Milliseconds 600']) {
      const r = run(`[pscustomobject]@{ aa = 11; bb = 22 }${tail}`)
      assert.match(r.out, /aa bb[\s\S]*11 22/, `saída com "${tail}"`)
      assert.equal(r.code, 0)
    }
    assert.match(run("Get-Location; 'texto depois'").out, /Path[\s\S]*texto depois/)
    const three = run('[pscustomobject]@{ aa = 11 }\nexit 3')
    assert.match(three.out, /11/)
    assert.equal(three.code, 3)
    // erro que interrompe: a linha e o trecho do comando, e o que já tinha saído
    const e = run("'antes ação'\n$b = 2\n[int]'abc'\n'nunca'")
    assert.equal(e.code, 1)
    assert.match(e.out, /antes ação/)
    assert.doesNotMatch(e.out, /nunca/)
    assert.match(e.err, /ClearChat shell [0-9a-f]+\.ps1:3/)
    assert.ok(e.err.includes("[int]'abc'"))
    assert.doesNotMatch(e.err, /Write-Error|Pilha:/)
    // dentro de funções: a pilha, sem as linhas do embrulho
    const f = run("function f {\n  [int]'abc'\n}\nf")
    assert.match(f.err, /Pilha:\r?\n.*f, .*line 2\r?\n.*line 4\s*$/)
    assert.doesNotMatch(f.err, / run\.ps1/)
    // sintaxe, erro que não interrompe, cd
    const s = run("'linha 1'\nif (1 {")
    assert.equal(s.code, 1)
    assert.match(s.err, /\.ps1:2/)
    const c = run("Get-Item ./nao-existe\n'depois'")
    assert.equal(c.code, 0)
    assert.match(c.out, /depois/)
    assert.match(c.err, /\.ps1:1/)
    assert.ok(!c.err.includes('\u001b['), 'sem cores ANSI')
    assert.equal(run('Set-Location /').pwd, '/')
  }
)

test('diretório final: C:/… e /c/… → C:\\…; mesmo caminho do raiz não gera [cwd]', () => {
  assert.equal(
    normalizeWindowsPwd('C:/Users/Eduardo/Documents/EAWARE/eProdutor - Client'),
    'C:\\Users\\Eduardo\\Documents\\EAWARE\\eProdutor - Client'
  )
  assert.equal(normalizeWindowsPwd('/c/Users/Eduardo'), 'C:\\Users\\Eduardo')
  assert.equal(normalizeWindowsPwd('c:\\x\\y\\'), 'C:\\x\\y')
  assert.equal(normalizeWindowsPwd('/c'), 'C:\\')
  assert.equal(normalizeWindowsPwd('C:/'), 'C:\\')
  assert.equal(normalizeWindowsPwd('//server/share/x'), '\\\\server\\share\\x')
  assert.ok(sameWindowsPath('C:/Users/Eduardo/Documents/EAWARE/eProdutor - Client', `${ROOT}\\`))
  assert.ok(sameWindowsPath('c:/users/eduardo/documents/eaware/eprodutor - client', ROOT))
  assert.ok(!sameWindowsPath('C:/Users/Eduardo/Documents/EAWARE/eProdutor - Client/src', ROOT))
  // arquivo: BOM, CRLF, linhas em branco; inexistente → undefined
  const f = join(TMP, 'pwd.txt')
  writeFileSync(f, '\uFEFFC:/Users/Eduardo/Documents/EAWARE/eProdutor - Client/src\r\n\r\n')
  assert.equal(readWindowsPwd(f), START)
  writeFileSync(f, '')
  assert.equal(readWindowsPwd(f), undefined)
  assert.equal(readWindowsPwd(join(TMP, 'nao-existe.pwd')), undefined)
})

// ---------------- encerrar ----------------

test('Windows: killGroup = taskkill /PID <pid> /T /F (caminho absoluto, sem janela); groupAlive', () => {
  const calls: { cmd: string; args: readonly string[]; opts: any }[] = []
  const run = (cmd: string, args: readonly string[], opts: any): unknown => {
    calls.push({ cmd, args, opts })
    return { status: 0 }
  }
  killGroup(1234, 'SIGTERM', 'win32', run)
  killGroup(1234, 'SIGKILL', 'win32', run)
  killGroup(undefined, 'SIGTERM', 'win32', run)
  assert.equal(calls.length, 2)
  for (const c of calls) {
    assert.equal(c.cmd, `${process.env.SystemRoot || 'C:\\Windows'}\\System32\\taskkill.exe`)
    assert.deepEqual(c.args, ['/PID', '1234', '/T', '/F'])
    assert.equal(c.opts.windowsHide, true)
  }
  calls.length = 0
  taskkillTree(55, { SystemRoot: 'D:\\WinOS' }, run)
  assert.equal(calls[0].cmd, 'D:\\WinOS\\System32\\taskkill.exe')
  // taskkill que falha não derruba nada
  taskkillTree(55, {}, () => {
    throw new Error('ENOENT')
  })

  const kills: [number, number][] = []
  const kill = (pid: number, sig: number): unknown => {
    kills.push([pid, sig])
    return true
  }
  assert.equal(groupAlive(77, 'win32', kill), true)
  assert.equal(groupAlive(77, 'linux', kill), true)
  assert.deepEqual(kills, [
    [77, 0],
    [-77, 0]
  ])
  assert.equal(
    groupAlive(77, 'win32', () => {
      throw new Error('ESRCH')
    }),
    false
  )
  assert.equal(groupAlive(null, 'win32', kill), false)
})

// ---------------- descrição / rótulo ----------------

test('descrição da tool shell: Git Bash, PowerShell 7 e Windows PowerShell 5.1', () => {
  const git = shellToolDefinition({
    name: 'bash',
    version: '5.2.37',
    os: 'Windows',
    flavor: 'git-bash'
  }).function.description
  assert.match(
    git,
    /^Executa um comando no shell do usuário: bash 5\.2\.37 \(Windows, Git Bash\) — é o Git Bash \(MSYS2\) do Git for Windows, não o WSL/
  )
  assert.ok(git.includes('/c/Users/...') && git.includes('"C:/Users/..."'))
  assert.ok(git.includes('`cmd //c ...`') && git.includes('(git, node, npm, python)'))
  // resto: o mesmo texto do bash do Linux
  const linux = shellToolDefinition({ name: 'bash', version: '5.2.37', os: 'Linux' }).function
    .description
  const rest = (d: string): string => d.slice(d.indexOf(' O ambiente do shell'))
  assert.equal(rest(git), rest(linux))
  assert.ok(git.includes('`stdbuf -oL cmd`') && git.includes('nunca `&`/nohup'))

  const ps7 = shellToolDefinition({ name: 'pwsh', version: '7.4.6', os: 'Windows' }).function
    .description
  assert.match(
    ps7,
    /^Executa um comando no shell do usuário: PowerShell 7\.4\.6 \(Windows\) — use sintaxe PowerShell, não bash: \$env:VAR/
  )
  assert.ok(ps7.includes('Select-String') && ps7.includes('`&&`/`||` funcionam'))
  const ps51 = shellToolDefinition({
    name: 'pwsh',
    version: '5.1',
    os: 'Windows',
    flavor: 'windows-powershell'
  }).function.description
  assert.match(
    ps51,
    /^Executa um comando no shell do usuário: Windows PowerShell 5\.1 \(Windows\) — use sintaxe PowerShell/
  )
  assert.ok(ps51.includes('sem `&&`/`||` (use `;` e `if ($?) { ... }`)'))
  assert.ok(ps51.includes('gravam em UTF-8 com BOM e Get-Content lê UTF-8'))
  for (const d of [ps7, ps51]) {
    // nada só-Unix no resto; o que vale no PowerShell
    assert.doesNotMatch(d, /stdbuf|nohup|shell de login\/interativo|nvm/)
    assert.ok(d.includes('sem o perfil do PowerShell (-NoProfile)'))
    assert.ok(d.includes('nunca `Start-Process`, `Start-Job` nem `&` no fim do comando'))
    assert.ok(d.includes('(ex.: `python -u`)'))
    // o resto de sempre continua
    assert.match(d, /timeout_ms \(padrão 10 min\); passando disso ele NÃO é encerrado/)
    assert.match(d, /shell_logs.*shell_list.*shell_stop \(também se parecer travado\)/)
    assert.match(d, /stdin é fechado/)
  }
  // determinística; sem info: a genérica de sempre
  assert.equal(
    shellToolDefinition({ name: 'pwsh', version: '7.4.6', os: 'Windows' }).function.description,
    ps7
  )
  assert.equal(shellDescriptionPrefix(null), 'Executa um comando no shell do usuário (zsh ou bash)')
  assert.equal(
    TOOL_DEFINITIONS.shell.function.description,
    shellToolDefinition(null).function.description
  )
  assert.equal(shellInfoLabel({ name: 'zsh', version: '5.9', os: 'macOS' }), 'zsh 5.9 (macOS)')
  assert.equal(shellInfoLabel({ name: 'pwsh', os: 'Windows' }), 'PowerShell (Windows)')
})

test('shellLabel / shellInfoLite / shellLaunch no Windows; Linux inalterado', async () => {
  try {
    _setShell({ path: GIT_PF, name: 'bash', flavor: 'git-bash', version: '5.2.37' })
    assert.equal(shellLabel('win32'), 'bash 5.2.37 (Windows, Git Bash)')
    assert.equal(shellInfoLite()?.flavor, 'git-bash')
    _setShell({ path: PWSH7, name: 'pwsh', version: '7.4.6' })
    assert.equal(shellLabel('win32'), 'PowerShell 7.4.6 (Windows)')
    _setShell({ path: PS51, name: 'pwsh', flavor: 'windows-powershell', version: '5.1' })
    assert.equal(shellLabel('win32'), 'Windows PowerShell 5.1 (Windows)')
    assert.deepEqual(
      { ...shellInfoLite(), os: undefined },
      { name: 'pwsh', version: '5.1', flavor: 'windows-powershell', os: undefined }
    )
    _setShell({ path: '/bin/bash', name: 'bash', version: '5.2.37' })
    assert.equal(shellLabel('linux'), 'bash 5.2.37')
    assert.equal(shellLabel('darwin'), 'bash 5.2.37')

    // Windows: sem captura de env, process.env + extras, sem ELECTRON_RUN_AS_NODE
    _setShell({ path: GIT_PF, name: 'bash', flavor: 'git-bash' })
    _setUserEnv({ env: { CAPTURADO: '1' }, durationMs: 0 })
    const prev = process.env.ELECTRON_RUN_AS_NODE
    process.env.ELECTRON_RUN_AS_NODE = '1'
    try {
      const w = await shellLaunch({ CLEAR_START_DIR: START }, 'win32')
      assert.equal(w.windows, true)
      assert.equal(w.flag, '-l')
      assert.equal(w.env.CLEAR_START_DIR, START)
      assert.equal(w.env.CAPTURADO, undefined, 'env capturado não é usado no Windows')
      assert.equal(w.env.ELECTRON_RUN_AS_NODE, undefined)
      const l = await shellLaunch({ CLEAR_START_DIR: '/x' }, 'linux')
      assert.equal(l.windows, false)
      assert.equal(l.flag, '-c')
      assert.equal(l.env.CAPTURADO, '1')
    } finally {
      if (prev === undefined) delete process.env.ELECTRON_RUN_AS_NODE
      else process.env.ELECTRON_RUN_AS_NODE = prev
    }
  } finally {
    _setShell(null)
    _setUserEnv({ env: null, error: 'teste', durationMs: 0 })
  }
})

test('Windows sem nenhum shell: a tool devolve o erro explicando o que instalar (não ENOENT)', async () => {
  const desc = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { ...desc, value: 'win32' })
  try {
    _setShell(null) // força a detecção: nada de C:\… existe nesta máquina
    assert.equal(pickShell(process.env.SHELL), null)
    assert.equal(shellInfoLite(), undefined)
    assert.match(shellLabel(), /^nenhum shell encontrado/)
    const ctx: any = { cwd: TMP, confine: true, signal: new AbortController().signal }
    const r = await shell({ command: 'echo oi' }, ctx)
    assert.equal(r.status, 'error')
    assert.equal(r.content, NO_WINDOWS_SHELL)
    assert.match(r.content, /git-scm\.com\/download\/win/)
    const bg = await shell({ command: 'echo oi', background: true }, { ...ctx, chatId: 'c1' })
    assert.equal(bg.content, NO_WINDOWS_SHELL)
  } finally {
    Object.defineProperty(process, 'platform', desc)
    _setShell(null)
  }
})

// ---------------- contexto do Windows no <environment> ----------------

test('contexto do Windows: formato regional, atalho falso do Python, Office; leitura que falha some', () => {
  // saídas reais de um Windows 11 pt-BR (2026-12-29)
  const intl =
    '\r\nHKEY_CURRENT_USER\\Control Panel\\International\r\n    LocaleName    REG_SZ    pt-BR\r\n    s1159    REG_SZ    \r\n    sDecimal    REG_SZ    ,\r\n    sList    REG_SZ    ;\r\n    sShortDate    REG_SZ    dd/MM/yyyy\r\n    sThousand    REG_SZ    .\r\n\r\nHKEY_CURRENT_USER\\Control Panel\\International\\Geo\r\n'
  const K = 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\'
  const apps = `${K}excel.exe\r\n${K}OUTLOOK.EXE\r\n${K}Winword.exe\r\n`
  const APPS = 'C:\\Users\\Eduardo\\AppData\\Local\\Microsoft\\WindowsApps'
  const store = 'C:\\Program Files\\WindowsApps\\Microsoft.DesktopAppInstaller_1.30\\'
  const probe = (over: Partial<WinProbe> = {}): WinProbe => ({
    env: WIN_ENV,
    reg: (k) => (k.startsWith('HKCU') ? intl : apps),
    exists: () => false, // o stat dos atalhos de WindowsApps dá EACCES
    link: (p) => (p === `${APPS}\\python.exe` ? `${store}AppInstallerPythonRedirector.exe` : null),
    ...over
  })
  assert.deepEqual(windowsContextLines(probe()), [
    'formato regional: pt-BR (data dd/MM/yyyy, decimal ",", milhar ".", lista ";")',
    'programas no PATH: nenhum destes; ausentes: python (só o atalho da Microsoft Store, não roda), py, node, git, pwsh',
    'office: Excel, Word, Outlook'
  ])
  // Python de verdade instalado pela Store: também é atalho, mas com outro destino
  assert.equal(findProgram('python', probe({ link: () => 'C:\\x\\python3.12.exe' })), 'ok')
  // um Python real antes do atalho no PATH ganha
  const real = probe({
    env: { ...WIN_ENV, Path: `C:\\Py;${WIN_ENV.Path}` },
    exists: has('C:\\Py\\python.exe')
  })
  assert.equal(findProgram('python', real), 'ok')
  // registro ilegível: só o que se sabe; sem Office
  assert.equal(windowsContextLines(probe({ reg: () => '' })).length, 1)
  assert.equal(
    windowsContextLines(probe({ reg: () => `${K}7zFM.exe\r\n` })).at(-1),
    'office: não instalado'
  )
  // no bloco, logo depois do shell; sem `extra` (Linux/macOS) nada muda
  const cfg = { cwd: 'C:\\w', confineToRoot: false, sandboxBash: false }
  const env = { os: 'Windows', shell: 'PowerShell' }
  assert.match(
    environmentBlock(cfg, { ...env, extra: ['office: Excel'] }),
    /shell: PowerShell\noffice: Excel\nDiretório raiz/
  )
  assert.match(environmentBlock(cfg, env), /shell: PowerShell\nDiretório raiz/)
})

// ---------------- Claude Code: regras da Read ----------------

test('Claude Code: regras da Read com caminho do Windows na forma POSIX (//c/…); POSIX inalterado', () => {
  assert.equal(ruleAbs(ROOT), '//c/Users/Eduardo/Documents/EAWARE/eProdutor - Client')
  assert.equal(ruleAbs('D:/Dados/x/'), '//d/Dados/x')
  assert.equal(ruleAbs('C:\\'), '//c')
  assert.equal(ruleAbs('/home/u/raiz'), '//home/u/raiz')
  assert.equal(ruleAbs('relativo/x'), '//relativo/x')
  assert.deepEqual(
    readRules({
      projectsDir:
        'C:\\Users\\Eduardo\\.claude\\projects\\C--Users-Eduardo-Documents-EAWARE-eProdutor---Client',
      dirs: [ROOT, 'C:\\Users\\Eduardo\\AppData\\Roaming\\ClearChat\\processes\\chat_1-*.log', '']
    }),
    [
      'Read(//c/Users/Eduardo/Documents/EAWARE/eProdutor - Client/**)',
      'Read(//c/Users/Eduardo/AppData/Roaming/ClearChat/processes/chat_1-*.log)',
      'Read(//c/Users/Eduardo/.claude/projects/C--Users-Eduardo-Documents-EAWARE-eProdutor---Client/*/tool-results/**)'
    ]
  )
  assert.deepEqual(
    readRules({ projectsDir: '/home/u/.claude/projects/-w', dirs: ['/raiz/do/chat'] }),
    ['Read(//raiz/do/chat/**)', 'Read(//home/u/.claude/projects/-w/*/tool-results/**)']
  )
})
