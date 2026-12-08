/* eslint-disable @typescript-eslint/no-explicit-any */
// Testes unitários (sem Electron): comandos do `shell` em segundo plano (protocolo 1.24.0 —
// background / wait_for / timeout que vira segundo plano; shell_logs / shell_list / shell_stop; aviso
// de término), shell do usuário (escolha, env -ilc, descrição da tool) e as migrações bash → shell e
// process_* → shell_*.
// Rodar: npm run test:unit
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import {
  _resetProcesses,
  exitedWithFailure,
  gcProcessLogs,
  isListed,
  killAllProcesses,
  listProcesses,
  recoverShellJobs,
  setProcessListener,
  setProcessLogDir,
  setShellJobEndHandler,
  shellList,
  shellLogs,
  shellStop,
  stopChatProcesses,
  stopProcess,
  type ShellJobEndEvent
} from '../src/main/tools/processes.ts'
import {
  _setShell,
  _setUserEnv,
  ENV_MARKER,
  ENV_SCRIPT,
  parseEnvOutput,
  parseShellVersion,
  pickShell,
  resolveUserEnv,
  shellLabel,
  withMacToolPaths
} from '../src/main/tools/shellEnv.ts'
import { shell } from '../src/main/tools/bash.ts'
import { setToolShellInfo, shellDescriptionPrefix } from '../src/shared/shellInfo.ts'
import { TOOL_DEFINITIONS, shellToolDefinition, toolDefinitionFor } from '../src/shared/tools.ts'
import {
  migrateShellJobTools,
  migrateToolShellRename,
  SHELL_JOB_TOOLS_FLAG,
  TOOL_SHELL_RENAME_FLAG
} from '../src/main/migrateTools.ts'
import { migrateConfigTools } from '../src/shared/toolRename.ts'
import { sanitizePresetConfig } from '../src/shared/presets.ts'
import { LIMITS } from '../src/shared/limits.ts'
import { processesChip, processFailed } from '../src/renderer/src/components/chat/processFormat.ts'

const TMP = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-proc-'))
const ROOT = join(TMP, 'root')
const OUTSIDE = join(TMP, 'outside')
const LOGS = join(TMP, 'logs')
mkdirSync(join(ROOT, 'sub'), { recursive: true })
mkdirSync(OUTSIDE, { recursive: true })

/** Avisos de término recebidos (o handler do runner, aqui só gravado). */
const ended: ShellJobEndEvent[] = []

before(() => {
  setProcessLogDir(LOGS)
  setShellJobEndHandler((e) => ended.push(e))
  // testes rápidos e determinísticos: bash sem resolver o env do usuário
  _setShell({ path: '/bin/bash', name: 'bash' })
  _setUserEnv({ env: null, error: 'teste', durationMs: 0 })
})
after(() => {
  killAllProcesses(0)
  setShellJobEndHandler(null)
  rmSync(TMP, { recursive: true, force: true })
})

let chatSeq = 0
const ctl = (over: Record<string, unknown> = {}): any => ({
  cwd: ROOT,
  confine: true,
  chatId: `chat${++chatSeq}`,
  sessionId: 's1',
  signal: new AbortController().signal,
  ...over
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until<T>(fn: () => T | null | undefined | false, ms = 8000, what = ''): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`)
    await sleep(20)
  }
}
/** `shell` já em segundo plano (o antigo process_start sem wait_for). */
const bg = (args: Record<string, unknown>, c: any): ReturnType<typeof shell> =>
  shell({ ...args, background: true }, c)
const endedOf = (chatId: string): ShellJobEndEvent[] => ended.filter((e) => e.chatId === chatId)

// ======================= shell em segundo plano =======================

test('shell em primeiro plano que termina: saída + código, nada em segundo plano', async () => {
  const c = ctl({ shell: { root: ROOT, dir: ROOT } })
  const r = await shell({ command: 'echo oi; cd sub' }, c)
  assert.equal(r.status, 'ok')
  assert.match(r.content, /^oi\n\[exit code: 0\]/)
  assert.equal(c.shell.dir, join(ROOT, 'sub'), 'cd persiste no primeiro plano')
  assert.equal(listProcesses(c.chatId).length, 0)
})

test('stdin fechado: comando interativo falha na hora em vez de esperar', async () => {
  const c = ctl()
  const t0 = Date.now()
  const r = await shell({ command: 'read -r x; echo "rc=$?"; cat; echo "cat=$?"' }, c)
  assert.ok(Date.now() - t0 < 3000, 'não travou')
  assert.match(r.content, /rc=1\ncat=0/)
  // em segundo plano também (sai logo, sem ficar esperando entrada)
  const b = await bg({ command: 'read -r x; echo "rc=$?"; exit 4' }, c)
  assert.equal(b.status, 'error')
  assert.match(b.content, /saiu logo após iniciar \(exit code 4\)/)
  assert.match(b.content, /1\trc=1/)
})

test('timeout_ms: passa do tempo e segue em segundo plano SEM ser encerrado; aviso no resultado; cwd não muda', async () => {
  const c = ctl({ shell: { root: ROOT, dir: ROOT } })
  const t0 = Date.now()
  const r = await shell(
    {
      command: 'cd sub; echo início; sleep 1.6; echo fim; exit 3',
      timeout_ms: 1000,
      name: 'lento'
    },
    c
  )
  const took = Date.now() - t0
  assert.ok(took >= 950 && took < 1500, `devolveu no timeout (${took} ms)`)
  assert.equal(r.status, 'ok')
  assert.match(r.content, /^início\n/)
  assert.ok(
    r.content.includes(
      '[passou de 1 s: continua em segundo plano como p1 — shell_logs id=p1 para acompanhar, shell_stop id=p1 para encerrar; você será avisado quando terminar]'
    ),
    r.content
  )
  assert.equal(r.meta?.shellCwd, undefined)
  assert.equal(c.shell.dir, ROOT, 'o cd do comando em segundo plano não muda o diretório da sessão')
  const [p] = listProcesses(c.chatId)
  assert.equal(p.id, 'p1')
  assert.equal(p.name, 'lento')
  assert.equal(p.status, 'running', 'continua rodando')
  // termina sozinho → aviso com o código, a duração e as últimas linhas (todas, numeradas)
  const e = await until(() => endedOf(c.chatId)[0], 6000, 'aviso de término')
  assert.equal(e.sessionId, 's1')
  assert.equal(e.job.id, 'p1')
  assert.equal(e.job.name, 'lento')
  assert.equal(e.job.exitCode, 3)
  assert.equal(e.job.endedBy, 'exit')
  assert.ok(e.job.durationMs >= 1500, `duração ${e.job.durationMs}`)
  assert.match(e.job.command, /^cd sub; echo início/)
  assert.equal(e.inMemory, true)
  assert.match(e.tail, /1\tinício\n2\tfim/)
  assert.ok(e.job.logPath && readFileSync(e.job.logPath, 'utf8') === 'início\nfim\n')
  assert.equal(c.shell.dir, ROOT)
  // shell_logs lê o que veio antes e depois do timeout
  const logs = await shellLogs({ id: 'p1' }, c)
  assert.match(logs.content, /encerrado com código 3/)
  await stopChatProcesses(c.chatId)
})

test('timeout sem chat (sem onde registrar): encerra como antes', async () => {
  const c = ctl({ chatId: undefined })
  const r = await shell({ command: 'echo a; sleep 30', timeout_ms: 1000 }, c)
  assert.equal(r.status, 'error')
  assert.match(r.content, /\[timeout: processo encerrado após 1\.000 ms\]/)
})

test('background=true: começa em segundo plano (id + 1º segundo); shell_stop do agente NÃO avisa', async () => {
  const c = ctl()
  const r = await bg({ command: 'echo pronto; sleep 30', name: 'srv' }, c)
  assert.equal(r.status, 'ok', r.content)
  assert.match(r.content, /^\[iniciado em segundo plano como p1\]\n\[processo p1 "srv" · rodando/)
  assert.match(r.content, /\n1\tpronto\n/)
  assert.match(
    r.content,
    /\[próximo: shell_logs id=p1 since_line=1 .*shell_stop id=p1 .*você será avisado/
  )
  const s = await shellStop({ id: 'p1' }, c)
  assert.match(s.content, /^Comando p1 "srv" parado: encerrado .*— removido da lista\./)
  await sleep(300)
  assert.deepEqual(endedOf(c.chatId), [], 'encerrado pelo agente: sem aviso')
  await stopChatProcesses(c.chatId)
})

test('parar pela UI (usuário) gera o aviso; apagar o chat não', async () => {
  const c = ctl()
  await bg({ command: 'echo vivo; sleep 30' }, c)
  const r = await stopProcess(c.chatId, 'p1', 'SIGTERM', 'user')
  assert.equal(r.removed, true)
  const e = await until(() => endedOf(c.chatId)[0], 4000, 'aviso (usuário)')
  assert.equal(e.job.endedBy, 'user')
  assert.ok(e.job.signal === 'SIGTERM' || e.job.exitCode === 143, JSON.stringify(e.job))
  assert.match(e.tail, /1\tvivo/)
  const d = ctl()
  await bg({ command: 'sleep 30' }, d)
  await stopChatProcesses(d.chatId)
  await sleep(300)
  assert.deepEqual(endedOf(d.chatId), [], 'chat apagado: sem aviso')
  await stopChatProcesses(c.chatId)
})

test('terminou antes de a tool devolver: o resultado já diz, sem aviso', async () => {
  const c = ctl()
  const r = await bg({ command: 'echo rapido' }, c)
  assert.match(r.content, /saiu logo após iniciar \(exit code 0\)/)
  const w = await shell({ command: 'exit 2', wait_for: 'nunca' }, c)
  assert.equal(w.status, 'error')
  await sleep(300)
  assert.deepEqual(endedOf(c.chatId), [])
  await stopChatProcesses(c.chatId)
})

test('fechar o app: sem aviso na hora; no próximo início vira app-closed (recoverShellJobs)', async () => {
  const c = ctl()
  rmSync(join(LOGS, 'shell-jobs.json'), { force: true })
  await bg({ command: 'echo antes de fechar; sleep 30', name: 'srv' }, c)
  const recs = JSON.parse(readFileSync(join(LOGS, 'shell-jobs.json'), 'utf8'))
  assert.deepEqual(
    recs.map((r: any) => [r.chatId, r.sessionId, r.id, r.name]),
    [[c.chatId, 's1', 'p1', 'srv']]
  )
  killAllProcesses(300)
  await sleep(400)
  assert.deepEqual(endedOf(c.chatId), [], 'fechando: nada')
  const after = JSON.parse(readFileSync(join(LOGS, 'shell-jobs.json'), 'utf8'))
  assert.equal(typeof after[0].closedAt, 'number')
  _resetProcesses() // "reinício"
  assert.equal(recoverShellJobs(), 1)
  const e = endedOf(c.chatId)[0]
  assert.equal(e.job.endedBy, 'app-closed')
  assert.equal(e.job.id, 'p1')
  assert.equal(e.job.name, 'srv')
  assert.equal(e.job.exitCode, null)
  assert.equal(e.inMemory, false)
  assert.match(e.tail, /^antes de fechar$/)
  assert.equal(existsSync(join(LOGS, 'shell-jobs.json')), false, 'registro consumido')
  assert.equal(recoverShellJobs(), 0)
})

test('wait_for: casa e segue em segundo plano; shell_list/logs/stop', async () => {
  const c = ctl()
  const r = await shell(
    {
      command:
        'echo iniciando; sleep 0.3; echo "Listening on 1234"; while true; do echo tick; sleep 0.1; done',
      name: 'srv',
      wait_for: 'Listening on \\d+',
      timeout_ms: 10_000
    },
    c
  )
  assert.equal(r.status, 'ok', r.content)
  assert.match(
    r.content,
    /^\[wait_for casou em .*: Listening on 1234 — o comando segue em segundo plano como p1\]/
  )
  assert.match(r.content, /processo p1 "srv" · rodando/)
  assert.match(r.content, /log completo: .*\.log/)
  const list = listProcesses(c.chatId)
  assert.equal(list.length, 1)
  assert.equal(list[0].status, 'running')
  await sleep(400)
  const l = await shellList({}, c)
  assert.match(l.content, /\[1 comando\(s\) em segundo plano; 1 rodando\]/)
  assert.match(l.content, /p1 "srv" · rodando há/)
  const logs = await shellLogs({ id: 'p1', tail: 3 }, c)
  assert.match(logs.content, /\n\d+\ttick\n\d+\ttick\n\d+\ttick\n/)
  const file = listProcesses(c.chatId)[0].logFile
  const s = await shellStop({ id: 'p1' }, c)
  assert.match(s.content, /Comando p1 "srv" parado: encerrado .*— removido da lista\./)
  assert.equal(listProcesses(c.chatId).length, 0, 'parado sai da lista')
  // arquivo de log completo
  assert.ok(existsSync(file))
  assert.match(readFileSync(file, 'utf8'), /^iniciando\nListening on 1234\ntick\n/)
})

test('wait_for: comando que sai antes → erro com exit code e fim do log', async () => {
  const c = ctl()
  const r = await shell(
    { command: 'echo "erro: porta ocupada" >&2; exit 3', wait_for: 'ready', timeout_ms: 10_000 },
    c
  )
  assert.equal(r.status, 'error')
  assert.match(r.content, /^Erro: o comando p1 saiu antes de casar o wait_for \(exit code 3\)/)
  assert.match(r.content, /--- fim do log ---\n1\terro: porta ocupada/)
  // sem wait_for e saída 0 logo de cara: ok, mas avisa que saiu
  const r2 = await bg({ command: 'echo pronto' }, c)
  assert.equal(r2.status, 'ok')
  assert.match(r2.content, /saiu logo após iniciar \(exit code 0\)/)
})

test('wait_for: timeout mantém o comando vivo; abort só para a espera', async () => {
  const c = ctl()
  const r = await shell({ command: 'echo a; sleep 30', wait_for: 'nunca', timeout_ms: 1000 }, c)
  assert.equal(r.status, 'ok')
  assert.match(r.content, /wait_for não casou em 1 s — o comando CONTINUA em segundo plano como p1/)
  assert.equal(listProcesses(c.chatId)[0].status, 'running')
  // abort durante a espera
  const ac = new AbortController()
  const p = shell(
    { command: 'sleep 30', wait_for: 'nunca', timeout_ms: 30_000 },
    { ...c, signal: ac.signal }
  )
  setTimeout(() => ac.abort(), 300)
  const r2 = await p
  assert.match(r2.content, /espera interrompida — o comando CONTINUA em segundo plano como p2/)
  assert.equal(listProcesses(c.chatId)[1].status, 'running')
  await stopChatProcesses(c.chatId)
  assert.equal(listProcesses(c.chatId).length, 0)
})

test('shell_logs: tail, pattern (case_insensitive), since_line, offset/limit', async () => {
  const c = ctl()
  await shell(
    {
      command: 'for i in $(seq 1 50); do echo "linha $i"; done; echo FIM; sleep 30',
      wait_for: '^FIM$'
    },
    c
  )
  const t = await shellLogs({ id: 'p1', tail: 2 }, c)
  assert.match(t.content, /rodando .*· 51 linhas\]/)
  assert.match(t.content, /\n50\tlinha 50\n51\tFIM\n\[próximo: since_line=51/)
  const pat = await shellLogs({ id: 'p1', pattern: 'LINHA 4\\d', case_insensitive: true }, c)
  assert.equal((pat.content.match(/\tlinha 4\d/g) ?? []).length, 10)
  const noCi = await shellLogs({ id: 'p1', pattern: 'LINHA' }, c)
  assert.match(noCi.content, /nenhuma linha casa/)
  const since = await shellLogs({ id: 'p1', since_line: 48, limit: 2 }, c)
  assert.match(
    since.content,
    /\n49\tlinha 49\n50\tlinha 50\n\[há mais — continue com since_line=50\]/
  )
  const none = await shellLogs({ id: 'p1', since_line: 51 }, c)
  assert.match(none.content, /nenhuma linha nova depois da linha 51/)
  const off = await shellLogs({ id: 'p1', offset: 1, limit: 1 }, c)
  assert.match(off.content, /\n1\tlinha 1\n/)
  const bad = await shellLogs({ id: 'p9' }, c).catch((e) => e)
  assert.match(String(bad.message ?? bad.content), /não encontrado/)
  await stopChatProcesses(c.chatId)
})

test('shell_logs: buffer circular descarta o começo e avisa; ANSI removido', async () => {
  const c = ctl()
  const n = LIMITS.processBufferLines + 3000
  await shell(
    {
      command: `printf '\\033[31mvermelho\\033[0m\\n'; seq 1 ${n}; echo FIM; sleep 30`,
      wait_for: '^FIM$',
      timeout_ms: 20_000
    },
    c
  )
  const r = await shellLogs({ id: 'p1', tail: 1 }, c)
  assert.match(
    r.content,
    /a memória guarda as linhas [\d.]+–[\d.]+; as [\d.]+ primeiras só no arquivo/
  )
  const file = listProcesses(c.chatId)[0].logFile
  assert.match(readFileSync(file, 'utf8'), /^vermelho\n1\n2\n/)
  await stopChatProcesses(c.chatId)
})

test('shell_stop: mata o grupo inteiro (filhos em segundo plano inclusos)', async () => {
  const c = ctl()
  const tag = `clear_stop_${process.pid}_${Date.now()}`
  await bg({ command: `sleep 301 & sleep 302 & exec -a ${tag} sleep 303`, name: tag }, c)
  await sleep(300)
  const pid = listProcesses(c.chatId)[0].pid!
  const kids = execFileSync('pgrep', ['-g', String(pid)], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
  assert.ok(kids.length >= 3, `grupo com ${kids.length}`)
  const r = await shellStop({ id: 'p1' }, c)
  assert.equal(r.status, 'ok')
  await sleep(200)
  let left: string[]
  try {
    left = execFileSync('pgrep', ['-g', String(pid)], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
  } catch {
    left = []
  }
  assert.deepEqual(left, [], 'nenhum processo do grupo sobra')
  // já parado
  const again = await shellStop({ id: 'p1' }, c)
  assert.match(again.content, /já tinha encerrado/)
  assert.equal((await shellStop({ id: 'p1', signal: 'SIGHUP' }, c)).status, 'error')
})

test('killAllProcesses: mata todos os grupos de todos os chats (síncrono)', async () => {
  const a = ctl()
  const b = { ...ctl(), chatId: 'outro-chat' }
  await bg({ command: 'sleep 311 & sleep 312' }, a)
  await bg({ command: "trap '' TERM; sleep 313" }, b) // ignora SIGTERM → SIGKILL
  const pids = [listProcesses(a.chatId)[0].pid!, listProcesses(b.chatId)[0].pid!]
  const n = killAllProcesses(300)
  assert.ok(n >= 2)
  await sleep(100)
  for (const pid of pids) {
    assert.throws(() => process.kill(-pid, 0), 'grupo morto')
  }
  await sleep(300)
  // fechar o app = parada pedida: não ficam como falha na lista
  assert.equal(listProcesses(a.chatId).length, 0)
  assert.equal(listProcesses(b.chatId).length, 0)
  rmSync(join(LOGS, 'shell-jobs.json'), { force: true })
})

test('limite por chat e escopo por chat', async () => {
  const c = ctl()
  for (let i = 0; i < LIMITS.processMaxPerChat; i++) {
    const r = await shell({ command: 'echo ok; sleep 30', name: `s${i}`, wait_for: 'ok' }, c)
    assert.equal(r.status, 'ok', r.content)
  }
  const over = await bg({ command: 'sleep 30' }, c)
  assert.equal(over.status, 'error')
  assert.match(over.content, /limite de 8 comandos em segundo plano rodando neste chat atingido/)
  // outro chat não vê nem é limitado
  const other = ctl()
  assert.match((await shellList({}, other)).content, /Nenhum comando em segundo plano/)
  // subagente (outra sessão, mesmo chat) vê os comandos
  const sub = await shellList({}, { ...c, sessionId: 's2' })
  assert.match(sub.content, /\(outra sessão\)/)
  await shellStop({ id: 'p1' }, c)
  assert.equal((await bg({ command: 'sleep 30' }, c)).status, 'ok')
  await stopChatProcesses(c.chatId)
})

test('diretório: o atual do shell da sessão (confinado); um comando em segundo plano não o muda', async () => {
  const c = ctl()
  const st = { root: ROOT, dir: join(ROOT, 'sub') }
  const r = await bg({ command: 'pwd; cd ..' }, { ...c, shell: st })
  assert.match(r.content, new RegExp(`cwd: ${join(ROOT, 'sub')}`))
  assert.match(r.content, new RegExp(`1\\t${join(ROOT, 'sub')}`))
  assert.equal(st.dir, join(ROOT, 'sub'), 'o cd do comando em segundo plano não vale para a sessão')
  // diretório fora do raiz (confinado) → raiz
  const out = { root: ROOT, dir: OUTSIDE }
  const r2 = await bg({ command: 'pwd' }, { ...c, shell: out })
  assert.match(r2.content, new RegExp(`cwd: ${ROOT}\n`))
  assert.equal((await shell({ command: 'x', wait_for: '(' }, c)).status, 'error')
  await stopChatProcesses(c.chatId)
})

test('evento processes-updated e gc de logs antigos', async () => {
  const c = ctl()
  const seen: number[] = []
  setProcessListener((chatId, list) => {
    if (chatId === c.chatId) seen.push(list.length)
  })
  await bg({ command: 'true' }, c)
  await sleep(300)
  setProcessListener(null)
  assert.ok(seen.length >= 2, `eventos: ${seen.length}`)
  const old = join(LOGS, 'velho.log')
  writeFileSync(old, 'x')
  const t = (Date.now() - 10 * 86_400_000) / 1000
  utimesSync(old, t, t)
  const del = gcProcessLogs(7)
  assert.deepEqual(del, [old])
  _resetProcesses()
})

// ======================= lista: parados saem, encerrados sozinhos ficam =======================

test('isListed/exitedWithFailure (puros): rodando e encerrados ficam; parado/dispensado sai', () => {
  const run = { status: 'running' as const, exitCode: null }
  const ok0 = { status: 'exited' as const, exitCode: 0 }
  const bad = { status: 'exited' as const, exitCode: 1 }
  const sig = { status: 'exited' as const, exitCode: null }
  const none = { stopRequested: false, dismissed: false }
  for (const i of [run, ok0, bad, sig]) assert.equal(isListed(i, none), true)
  // parada pedida que ainda não morreu continua (rodando)
  assert.equal(isListed(run, { stopRequested: true, dismissed: false }), true)
  for (const i of [ok0, bad, sig]) {
    assert.equal(isListed(i, { stopRequested: true, dismissed: false }), false)
    assert.equal(isListed(i, { stopRequested: false, dismissed: true }), false)
  }
  assert.equal(exitedWithFailure(run), false)
  assert.equal(exitedWithFailure(ok0), false)
  assert.equal(exitedWithFailure(bad), true)
  assert.equal(exitedWithFailure(sig), true)
})

test('chip do header (processesChip, puro): verde rodando; neutro com encerrados; aviso de falha', () => {
  const base = { status: 'exited', exitCode: 0, signal: null } as any
  const run = { ...base, status: 'running', exitCode: null }
  const bad = { ...base, exitCode: 1 }
  const sig = { ...base, exitCode: null, signal: 'SIGKILL' }
  assert.equal(processesChip([]), null)
  assert.deepEqual(processesChip([run, base, bad]), { kind: 'running', count: 1 })
  assert.deepEqual(processesChip([base]), { kind: 'finished', count: 1, failed: 0 })
  assert.deepEqual(processesChip([base, bad, sig]), { kind: 'finished', count: 3, failed: 2 })
  assert.equal(processFailed(base), false)
  assert.equal(processFailed(run), false)
  assert.equal(processFailed(sig), true)
})

test('lista: shell_stop tira da lista na hora (tool, evento); shell_logs ainda lê', async () => {
  const c = ctl()
  const events: string[][] = []
  setProcessListener((chatId, list) => {
    if (chatId === c.chatId) events.push(list.map((p) => `${p.id}:${p.status}`))
  })
  try {
    await shell({ command: 'echo oi; sleep 30', wait_for: 'oi' }, c)
    assert.deepEqual(
      listProcesses(c.chatId).map((p) => p.status),
      ['running']
    )
    const r = await shellStop({ id: 'p1' }, c)
    assert.equal(r.status, 'ok')
    assert.match(r.content, /removido da lista/)
    assert.match(r.content, /log completo: .*p1-\d+\.log \(fica no disco/)
    assert.equal(listProcesses(c.chatId).length, 0)
    assert.match((await shellList({}, c)).content, /^Nenhum comando em segundo plano/)
    await sleep(250) // eventos atrasados (exit/close) também sem o parado
    assert.deepEqual(events[events.length - 1], [])
    assert.ok(
      events.every((l) => l.every((x) => x === 'p1:running')),
      `nunca aparece como encerrado: ${JSON.stringify(events)}`
    )
    const logs = await shellLogs({ id: 'p1' }, c)
    assert.match(logs.content, /fora da lista \(parado\/dispensado\)/)
    assert.match(logs.content, /\n1\toi\n/)
  } finally {
    setProcessListener(null)
    await stopChatProcesses(c.chatId)
  }
})

test('lista: Parar pela UI (stopProcess, como no IPC) também tira da lista', async () => {
  const c = ctl()
  await shell({ command: 'echo oi; sleep 30', wait_for: 'oi' }, c)
  const r = await stopProcess(c.chatId, 'p1', 'SIGTERM')
  assert.equal(r.removed, true)
  assert.equal(r.already, false)
  assert.equal(listProcesses(c.chatId).length, 0)
  await stopChatProcesses(c.chatId)
})

test('lista: encerrados sozinhos ficam (código 0, código 1, sinal não pedido) com estado', async () => {
  const c = ctl()
  await bg({ command: 'echo pronto' }, c) // p1: código 0
  await bg({ command: 'echo "deu ruim" >&2; exit 1' }, c) // p2: código 1
  await shell({ command: 'echo vivo; sleep 30', wait_for: 'vivo' }, c) // p3
  const pid = listProcesses(c.chatId)[2].pid!
  process.kill(-pid, 'SIGKILL') // morto por fora (OOM killer, usuário no terminal…)
  await sleep(400)
  const list = listProcesses(c.chatId)
  assert.deepEqual(
    list.map((p) => [p.id, p.status, p.exitCode, p.signal]),
    [
      ['p1', 'exited', 0, null],
      ['p2', 'exited', 1, null],
      ['p3', 'exited', null, 'SIGKILL']
    ]
  )
  // o p3 já estava em segundo plano: morto por fora = terminou sozinho → aviso com o sinal
  const e = await until(() => endedOf(c.chatId).find((x) => x.job.id === 'p3'), 3000, 'aviso p3')
  assert.equal(e.job.signal, 'SIGKILL')
  assert.equal(e.job.endedBy, 'exit')
  const l = await shellList({}, c)
  assert.match(
    l.content,
    /^\[3 comando\(s\) em segundo plano; 0 rodando; 1 encerrado\(s\) com código 0; 2 com falha\]\n\[encerrados ficam na lista até shell_stop/
  )
  assert.match(l.content, /p1 · encerrado com código 0 há/)
  assert.match(l.content, /p2 · encerrado com código 1 há [^\n]*\n[^\n]*último: "deu ruim"/)
  assert.match(l.content, /p3 · encerrado pelo sinal SIGKILL há/)
  await stopChatProcesses(c.chatId)
})

test('lista: shell_stop num encerrado dispensa (sem erro) e dá o caminho do log', async () => {
  const c = ctl()
  await bg({ command: 'echo falhou; exit 2' }, c) // p1
  await bg({ command: 'echo pronto' }, c) // p2 (código 0)
  const file = listProcesses(c.chatId)[0].logFile
  const r = await shellStop({ id: 'p1' }, c)
  assert.equal(r.status, 'ok')
  assert.match(
    r.content,
    /^O comando p1 já tinha encerrado \(encerrado com código 2 .*\) — removido da lista\./
  )
  assert.ok(r.content.includes(`log completo: ${file} (fica no disco`))
  assert.match(r.content, /--- fim do log ---\n1\tfalhou/)
  assert.ok(existsSync(file), 'log continua no disco')
  assert.deepEqual(
    listProcesses(c.chatId).map((p) => p.id),
    ['p2']
  )
  const r2 = await shellStop({ id: 'p2' }, c)
  assert.match(r2.content, /já tinha encerrado \(encerrado com código 0 .*— removido da lista/)
  assert.equal(listProcesses(c.chatId).length, 0)
  // de novo: já fora da lista, sem erro
  const again = await shellStop({ id: 'p1' }, c)
  assert.equal(again.status, 'ok')
  assert.match(again.content, /já estava fora da lista/)
  // shell_logs pelo id continua
  assert.match((await shellLogs({ id: 'p1' }, c)).content, /\n1\tfalhou\n/)
  await stopChatProcesses(c.chatId)
})

test('lista: poda do registro lembra o id (erro com o caminho do log; stop sem erro)', async () => {
  const c = ctl()
  for (let i = 0; i < 21; i++) await bg({ command: `echo n${i}` }, c)
  await sleep(200)
  const list = listProcesses(c.chatId)
  assert.equal(list.length, 20, 'até 20 encerrados guardados')
  assert.equal(list[0].id, 'p2')
  const err = await shellLogs({ id: 'p1' }, c).catch((e) => e)
  assert.match(
    String(err.message),
    /o comando "p1" já encerrou e saiu da memória deste chat\. O log completo continua em .*p1-\d+\.log — leia com read_file/
  )
  const st = await shellStop({ id: 'p1' }, c)
  assert.equal(st.status, 'ok')
  assert.match(st.content, /não está mais na lista\. O log completo continua em/)
  // parado/dispensado sai primeiro na poda (antes dos listados)
  await shellStop({ id: 'p21' }, c)
  await bg({ command: 'echo n21' }, c) // p22
  await sleep(200)
  assert.deepEqual(
    listProcesses(c.chatId).map((p) => p.id)[0],
    'p2',
    'listado mais antigo continua; podado foi o dispensado'
  )
  const unknown = await shellLogs({ id: 'p99' }, c).catch((e) => e)
  assert.match(
    String(unknown.message),
    /não encontrado entre os em segundo plano deste chat\. Ids na lista: p2,/
  )
  // apagar o chat apaga também os logs dos podados
  const file = /continua em (\S+\.log)/.exec(st.content)![1]
  assert.ok(existsSync(file))
  await stopChatProcesses(c.chatId)
  assert.equal(existsSync(file), false)
})

// ======================= shell do usuário =======================

test('withMacToolPaths: no macOS acrescenta as pastas do Homebrew que existem e faltam', () => {
  const gui = '/usr/bin:/bin:/usr/sbin:/sbin'
  const exists = (p: string): boolean => p === '/opt/homebrew/bin'
  assert.equal(withMacToolPaths(gui, 'darwin', exists), `${gui}:/opt/homebrew/bin`)
  assert.equal(
    withMacToolPaths(`/opt/homebrew/bin:${gui}`, 'darwin', exists),
    `/opt/homebrew/bin:${gui}`
  )
  assert.equal(
    withMacToolPaths(gui, 'darwin', () => true),
    `${gui}:/opt/homebrew/bin:/usr/local/bin`
  )
  assert.equal(
    withMacToolPaths(gui, 'linux', () => true),
    gui
  )
})

test('pickShell: $SHELL zsh/bash existente; fish/inexistente → bash', () => {
  const exists = (p: string): boolean =>
    ['/bin/zsh', '/bin/bash', '/usr/local/bin/fish'].includes(p)
  assert.deepEqual(pickShell('/bin/zsh', exists), { path: '/bin/zsh', name: 'zsh' })
  assert.deepEqual(pickShell('/bin/bash', exists), { path: '/bin/bash', name: 'bash' })
  assert.deepEqual(pickShell('/usr/local/bin/fish', exists), { path: '/bin/bash', name: 'bash' })
  assert.deepEqual(pickShell('/opt/zsh-nao-existe/zsh', exists), {
    path: '/bin/bash',
    name: 'bash'
  })
  assert.deepEqual(pickShell(undefined, exists), { path: '/bin/bash', name: 'bash' })
  assert.deepEqual(
    pickShell('/bin/zsh', () => false),
    { path: 'bash', name: 'bash' }
  )
  assert.equal(parseShellVersion('zsh', 'zsh 5.9 (arm64-apple-darwin25.0)'), '5.9')
  assert.equal(
    parseShellVersion('bash', 'GNU bash, version 3.2.57(1)-release (arm64-apple-darwin25)'),
    '3.2.57'
  )
})

test('parseEnvOutput: ignora lixo antes/depois do marcador; descarta SHLVL/PWD/_', () => {
  const body = [
    'PATH=/a:/b',
    'MULTI=linha1\nlinha2',
    'SHLVL=2',
    'PWD=/x',
    '_=/usr/bin/env',
    'X=1=2'
  ].join('\0')
  const out = `Bem-vindo! motd\n${ENV_MARKER}${body}\0${ENV_MARKER}lixo do .zshrc no fim`
  const env = parseEnvOutput(out)!
  assert.deepEqual(env, { PATH: '/a:/b', MULTI: 'linha1\nlinha2', X: '1=2' })
  assert.equal(parseEnvOutput('sem marcador'), null)
  assert.equal(parseEnvOutput(`${ENV_MARKER}PATH=/a`), null, 'só um marcador')
  // sem NUL (env sem -0): uma por linha
  assert.deepEqual(parseEnvOutput(`${ENV_MARKER}A=1\nB=2\n${ENV_MARKER}`), { A: '1', B: '2' })
})

test('resolveUserEnv: shell real resolve; timeout cai no fallback', async () => {
  const r = await resolveUserEnv('/bin/bash', 10_000)
  assert.ok(r.env?.PATH, r.error)
  assert.ok(!('SHLVL' in r.env!))
  // "shell" que trava: timeout
  const fake = join(TMP, 'slowsh')
  writeFileSync(fake, '#!/bin/sh\nsleep 5\n', { mode: 0o755 })
  const t = await resolveUserEnv(fake, 300)
  assert.equal(t.env, null)
  assert.match(t.error ?? '', /tempo esgotado/)
  const bad = await resolveUserEnv(join(TMP, 'nao-existe'), 1000)
  assert.equal(bad.env, null)
  assert.ok(ENV_SCRIPT.includes(ENV_MARKER))
})

test(
  'shell em zsh (se existir): cd persiste, exit code e erros corretos; env resolvido usa -c',
  { skip: !existsSync('/bin/zsh') },
  async () => {
    _setShell({ path: '/bin/zsh', name: 'zsh', version: '5.9' })
    try {
      assert.equal(shellLabel(), 'zsh 5.9')
      for (const env of [null, { PATH: process.env.PATH ?? '/usr/bin:/bin', ZDOTDIR: TMP }]) {
        _setUserEnv({ env, durationMs: 0 })
        const st = { root: ROOT, dir: ROOT }
        const c = { cwd: ROOT, confine: true, signal: new AbortController().signal, shell: st }
        const r1 = await shell({ command: 'cd sub && echo $ZSH_VERSION' }, c as any)
        assert.match(r1.content, /^\d+\.\d+.*\n\[exit code: 0\]/, r1.content)
        assert.equal(st.dir, join(ROOT, 'sub'))
        const r2 = await shell({ command: 'pwd; cd .. && exit 4' }, c as any)
        assert.match(r2.content, new RegExp(`^${join(ROOT, 'sub')}\\n\\[exit code: 4\\]`))
        assert.equal(st.dir, ROOT)
        const r3 = await shell({ command: 'comando_que_nao_existe_xyz' }, c as any)
        assert.match(
          r3.content,
          /command not found: comando_que_nao_existe_xyz\n\[exit code: 127\]/
        )
        const r4 = await shell({ command: 'a=(x y z); echo ${a[1]}' }, c as any)
        assert.match(r4.content, /^x\n/, 'arrays 1-based no zsh')
      }
    } finally {
      _setShell({ path: '/bin/bash', name: 'bash' })
      _setUserEnv({ env: null, error: 'teste', durationMs: 0 })
    }
  }
)

test('descrição da tool shell: zsh / bash 3.2 / bash 5 / fallback; determinística', () => {
  const zsh = shellToolDefinition({ name: 'zsh', version: '5.9', os: 'macOS' }).function.description
  assert.match(
    zsh,
    /^Executa um comando no shell do usuário: zsh 5\.9 \(macOS\) — use sintaxe zsh: arrays começam em 1/
  )
  assert.match(zsh, /nullglob/)
  const b3 = shellToolDefinition({ name: 'bash', version: '3.2.57', os: 'macOS' }).function
    .description
  assert.match(b3, /bash 3\.2\.57 \(macOS\) — bash 3\.2 antigo: sem arrays associativos/)
  const b5 = shellToolDefinition({ name: 'bash', version: '5.2.37', os: 'Linux' }).function
    .description
  assert.match(b5, /^Executa um comando no shell do usuário: bash 5\.2\.37 \(Linux\)\. O ambiente/)
  const fb = TOOL_DEFINITIONS.shell.function.description
  assert.match(fb, /^Executa um comando no shell do usuário \(zsh ou bash\)\. O ambiente/)
  assert.equal(shellDescriptionPrefix(null), 'Executa um comando no shell do usuário (zsh ou bash)')
  for (const d of [zsh, b3, b5, fb]) {
    // 1.24.0: primeiro plano até timeout_ms (10 min) e depois segundo plano; background/wait_for;
    // aviso de término; shell_logs/shell_list/shell_stop; stdin fechado; cwd não muda
    assert.match(d, /timeout_ms \(padrão 10 min\); passando disso ele NÃO é encerrado/)
    assert.match(d, /background=true/)
    assert.match(d, /wait_for/)
    assert.match(d, /o aviso chega sozinho/)
    assert.match(d, /shell_logs.*shell_list.*shell_stop \(também se parecer travado\)/)
    assert.match(d, /stdin é fechado/)
    assert.match(d, /um comando que vai para o segundo plano não muda o diretório/)
    assert.doesNotMatch(d, /process_/)
  }
  const props = TOOL_DEFINITIONS.shell.function.parameters.properties
  assert.deepEqual(Object.keys(props), ['command', 'timeout_ms', 'background', 'wait_for', 'name'])
  assert.match(props.timeout_ms.description!, /padrão 600000 = 10 min; sem teto/)
  // injetado → toolDefinitionFor usa; mesma entrada → mesmo texto
  setToolShellInfo({ name: 'zsh', version: '5.9', os: 'macOS' })
  assert.equal(toolDefinitionFor('shell', []).function.description, zsh)
  assert.equal(toolDefinitionFor('shell', ['A', 'B']).function.description, zsh)
  setToolShellInfo(null)
  assert.equal(toolDefinitionFor('shell', []), TOOL_DEFINITIONS.shell)
})

// ======================= migração bash → shell =======================

test('migração bash→shell: mensagens, metas, chats, personas; idempotente', () => {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE chats (id TEXT PRIMARY KEY, config_json TEXT NOT NULL);
    CREATE TABLE presets (id TEXT PRIMARY KEY, config_json TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE messages (id TEXT PRIMARY KEY, message_json TEXT NOT NULL, meta_json TEXT NOT NULL DEFAULT '{}');
  `)
  const ins = db.prepare('INSERT INTO messages VALUES (?, ?, ?)')
  const call = (name: string): any => ({
    id: 'c',
    type: 'function',
    function: { name, arguments: '{"command":"echo \\"bash\\""}' }
  })
  ins.run(
    'm1',
    JSON.stringify({
      role: 'assistant',
      content: null,
      tool_calls: [call('bash'), call('read_file')]
    }),
    '{}'
  )
  ins.run('m2', JSON.stringify({ role: 'user', content: 'use "bash" por favor' }), '{}')
  ins.run(
    'm3',
    JSON.stringify({ role: 'tool', tool_call_id: 'c', content: 'ok "bash"' }),
    JSON.stringify({ toolStatus: 'ok', toolName: 'bash' })
  )
  db.prepare('INSERT INTO chats VALUES (?, ?)').run(
    'c1',
    JSON.stringify({
      enabledTools: ['read_file', 'bash', 'shell'],
      autoApprove: ['bash'],
      smartApprove: { enabled: true, tools: ['bash', 'web_search'] },
      systemPrompt: 'fale "bash"'
    })
  )
  db.prepare('INSERT INTO chats VALUES (?, ?)').run(
    'c2',
    JSON.stringify({ enabledTools: ['read_file'] })
  )
  db.prepare('INSERT INTO presets VALUES (?, ?)').run(
    'p1',
    JSON.stringify({ autoApprove: ['bash'] })
  )

  const r = migrateToolShellRename(db)
  assert.deepEqual(r, { skipped: false, messages: 1, metas: 1, chats: 1, presets: 1 })
  const msg = (id: string): any =>
    JSON.parse(
      (db.prepare('SELECT message_json FROM messages WHERE id = ?').get(id) as any).message_json
    )
  assert.deepEqual(
    msg('m1').tool_calls.map((t: any) => t.function.name),
    ['shell', 'read_file']
  )
  assert.equal(
    msg('m1').tool_calls[0].function.arguments,
    '{"command":"echo \\"bash\\""}',
    'argumentos intactos'
  )
  assert.equal(msg('m2').content, 'use "bash" por favor', 'texto do usuário intacto')
  const meta = JSON.parse(
    (db.prepare('SELECT meta_json FROM messages WHERE id = ?').get('m3') as any).meta_json
  )
  assert.equal(meta.toolName, 'shell')
  const cfg = JSON.parse(
    (db.prepare('SELECT config_json FROM chats WHERE id = ?').get('c1') as any).config_json
  )
  // quem tinha o `bash` ganha também as tools do shell em segundo plano (1.24.0: shell_*)
  assert.deepEqual(cfg.enabledTools, [
    'read_file',
    'shell',
    'shell_logs',
    'shell_list',
    'shell_stop'
  ])
  assert.deepEqual(cfg.autoApprove, ['shell'])
  assert.deepEqual(cfg.smartApprove.tools, ['shell', 'web_search'])
  assert.equal(cfg.systemPrompt, 'fale "bash"')
  const pcfg = JSON.parse(
    (db.prepare('SELECT config_json FROM presets WHERE id = ?').get('p1') as any).config_json
  )
  assert.deepEqual(pcfg.autoApprove, ['shell'])
  assert.ok(db.prepare('SELECT value FROM settings WHERE key = ?').get(TOOL_SHELL_RENAME_FLAG))
  // segunda vez: nada (flag)
  assert.equal(migrateToolShellRename(db).skipped, true)
  db.close()
})

test('alias de leitura: configs com "bash" viram "shell"', () => {
  const c = migrateConfigTools({ enabledTools: ['bash', 'list_dir'], autoApprove: [] } as any)
  assert.deepEqual(c.enabledTools, ['shell', 'shell_logs', 'shell_list', 'shell_stop', 'list_dir'])
  const same = { enabledTools: ['shell'] } as any
  assert.equal(migrateConfigTools(same), same, 'sem mudança → mesmo objeto')
  // alias de leitura nas personas: bash → shell → modo do item (autoApprove ≤ 0.3.0)
  assert.deepEqual(sanitizePresetConfig({ autoApprove: ['bash'] } as any).approvalModes, {
    commands: 'always'
  })
})

// ======================= 1.24.0: process_* → shell / shell_* =======================

test('alias de leitura 1.24.0: listas, toolsFull, voz e overrides com os nomes novos', () => {
  const c = migrateConfigTools({
    enabledTools: ['read_file', 'process_start', 'process_logs', 'process_list', 'process_stop'],
    toolsFull: ['shell', 'process_logs'],
    voice: { enabled: true, tools: { enabledTools: ['process_list'], maxToolOutputChars: null } },
    overrides: {
      'enabledTools.process_start': true,
      'enabledTools.process_stop': true,
      model: true
    }
  } as any) as any
  // process_start ligada (sem o shell) liga o shell
  assert.deepEqual(c.enabledTools, ['read_file', 'shell', 'shell_logs', 'shell_list', 'shell_stop'])
  assert.deepEqual(c.toolsFull, ['shell', 'shell_logs'])
  assert.deepEqual(c.voice.tools, { enabledTools: ['shell_list'], maxToolOutputChars: null })
  assert.equal(c.voice.enabled, true)
  assert.deepEqual(c.overrides, {
    'enabledTools.shell': true,
    'enabledTools.shell_stop': true,
    model: true
  })
  // shell já ligado + process_start: sem duplicar; ordem preservada
  const d = migrateConfigTools({ enabledTools: ['shell', 'process_start', 'web_search'] } as any)
  assert.deepEqual(d.enabledTools, ['shell', 'web_search'])
  // process_start desligado (ausente) não liga o shell
  const e = migrateConfigTools({ enabledTools: ['process_logs', 'web_search'] } as any)
  assert.deepEqual(e.enabledTools, ['shell_logs', 'web_search'])
  // o nome novo fica próprio se algum dos dois era
  const o = migrateConfigTools({
    overrides: { 'enabledTools.shell': false, 'enabledTools.process_start': true }
  } as any) as any
  assert.deepEqual(o.overrides, { 'enabledTools.shell': true })
  // nada a mudar → o mesmo objeto
  const same = { enabledTools: ['shell', 'shell_logs'], overrides: { 'enabledTools.shell': true } }
  assert.equal(migrateConfigTools(same as any), same)
})

test('aprovações ≤ 0.3.0: process_start em autoApprove continua sendo o item Processos (não Comandos)', () => {
  // o renome de 1.24.0 não toca nessas listas legadas: process_start → processes, não commands
  const cfg = sanitizePresetConfig({ autoApprove: ['process_start'] } as any)
  assert.deepEqual(cfg.approvalModes, { processes: 'always' })
  const c2 = migrateConfigTools({ autoApprove: ['process_start', 'bash'] } as any)
  assert.deepEqual(c2.autoApprove, ['process_start', 'shell'])
})

test('migração 1.24.0 (banco): chats e personas com os nomes novos; histórico intacto; uma vez', () => {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE chats (id TEXT PRIMARY KEY, config_json TEXT NOT NULL);
    CREATE TABLE presets (id TEXT PRIMARY KEY, config_json TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE messages (id TEXT PRIMARY KEY, message_json TEXT NOT NULL, meta_json TEXT NOT NULL DEFAULT '{}');
  `)
  const call = JSON.stringify({
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        id: 'c',
        type: 'function',
        function: { name: 'process_start', arguments: '{"command":"x"}' }
      }
    ]
  })
  db.prepare('INSERT INTO messages VALUES (?, ?, ?)').run('m1', call, '{}')
  db.prepare('INSERT INTO chats VALUES (?, ?)').run(
    'c1',
    JSON.stringify({
      enabledTools: ['process_start', 'process_logs', 'read_file'],
      overrides: { 'enabledTools.process_logs': true }
    })
  )
  db.prepare('INSERT INTO chats VALUES (?, ?)').run(
    'c2',
    JSON.stringify({ enabledTools: ['read_file'], systemPrompt: 'use process_start' })
  )
  db.prepare('INSERT INTO presets VALUES (?, ?)').run(
    'p1',
    JSON.stringify({ toolsFull: ['process_list'] })
  )
  const r = migrateShellJobTools(db)
  assert.deepEqual(r, { skipped: false, chats: 1, presets: 1 })
  const cfg = (t: string, id: string): any =>
    JSON.parse((db.prepare(`SELECT config_json FROM ${t} WHERE id = ?`).get(id) as any).config_json)
  assert.deepEqual(cfg('chats', 'c1').enabledTools, ['shell', 'shell_logs', 'read_file'])
  assert.deepEqual(cfg('chats', 'c1').overrides, { 'enabledTools.shell_logs': true })
  assert.equal(cfg('chats', 'c2').systemPrompt, 'use process_start', 'texto livre intacto')
  assert.deepEqual(cfg('presets', 'p1').toolsFull, ['shell_list'])
  assert.equal(
    (db.prepare('SELECT message_json FROM messages WHERE id = ?').get('m1') as any).message_json,
    call,
    'histórico não é regravado (conversão só na cópia enviada)'
  )
  assert.ok(db.prepare('SELECT value FROM settings WHERE key = ?').get(SHELL_JOB_TOOLS_FLAG))
  assert.equal(migrateShellJobTools(db).skipped, true)
  db.close()
})
