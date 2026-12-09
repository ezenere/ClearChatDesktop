/* eslint-disable @typescript-eslint/no-explicit-any */
// Compactação no meio do turno do motor Claude Code (pedido do usuário 2026-12-07 — "ele nunca
// compacta (no claude code), ele fica eterno"): o turno inteiro do CLI era UM passo do runner, então
// a compactação agendada/automática só rodava quando ele acabava. Agora o turno é cortado no limite
// de passo do CLI (as tools de uma resposta com o resultado gravado), o runner compacta e continua
// com um turno novo. Com o `claude` FALSO (e2e/fakes/fakeClaude.mjs, cenário 'tools') — HOME e PATH
// numa pasta temporária: o `claude` de verdade nunca roda.
// Rodar: node --import ./e2e/ts-hooks.mjs --test e2e/engineCompact.test.ts
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { autoCompactThreshold, compactThreshold } from '../src/shared/context.ts'

// caminho real: no macOS o tmpdir é /var/… → /private/var/… e o CLI vê o cwd resolvido
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'cc-compact-')))
const BIN = join(TMP, 'bin')
mkdirSync(BIN)
symlinkSync(resolve('e2e/fakes/fakeClaude.mjs'), join(BIN, 'claude'))
process.env.HOME = TMP
process.env.PATH = [BIN, dirname(process.execPath), '/usr/bin', '/bin'].join(':')
process.env.CLEARCHAT_TEST_USERDATA = TMP
process.env.CLEARCHAT_SKIP_SHELL_ENV = '1'
delete process.env.ANTHROPIC_API_KEY
const LOG = join(TMP, 'claude.log')
const scenario = (s: string, extra: Record<string, unknown> = {}): void =>
  writeFileSync(join(TMP, '.fake-claude.json'), JSON.stringify({ log: LOG, scenario: s, ...extra }))
const logLines = (): any[] =>
  existsSync(LOG)
    ? readFileSync(LOG, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
    : []
/** Execuções do CLI (turnos e chamadas avulsas), na ordem. */
const runs = (): any[] => logLines().filter((l) => l.args)
const stdinText = (r: any): string =>
  (r.stdin?.message?.content ?? [])
    .filter((b: any) => b.type === 'text')
    .map((b: any) => b.text)
    .join('\n')
const isCompactCall = (r: any): boolean => stdinText(r).includes('RESUMO DENSO')

const ELECTRON_STUB =
  'data:text/javascript,' +
  encodeURIComponent(`
export const app = { getPath: () => process.env.CLEARCHAT_TEST_USERDATA, getVersion: () => '0.0.0', isPackaged: false }
export class BrowserWindow { static getAllWindows() { return [] } }
export const session = { fromPartition: () => ({}) }
export const dialog = {}
export const ipcMain = { handle() {} }
export const nativeImage = {}
export default { app, BrowserWindow, session, dialog, ipcMain, nativeImage }
`)
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === 'electron') return { url: ELECTRON_STUB, shortCircuit: true }
    return next(spec, ctx)
  }
})

interface Mods {
  runner: typeof import('../src/main/agent/runner.ts')
  repo: typeof import('../src/main/repo.ts')
  cursors: typeof import('../src/main/engines/cursorRepo.ts')
  bridge: typeof import('../src/main/engines/bridge.ts')
  events: typeof import('../src/main/events.ts')
}
let mods: Mods | null = null
async function load(): Promise<Mods> {
  if (mods) return mods
  ;(await import('../src/main/attachments.ts')).setAttachmentsDir(join(TMP, 'attachments'))
  const llm = await import('../src/main/agent/llm.ts')
  const complete = await import('../src/main/engines/complete.ts')
  llm.setEngineStreamer(complete.engineComplete)
  mods = {
    runner: await import('../src/main/agent/runner.ts'),
    repo: await import('../src/main/repo.ts'),
    cursors: await import('../src/main/engines/cursorRepo.ts'),
    bridge: await import('../src/main/engines/bridge.ts'),
    events: await import('../src/main/events.ts')
  }
  return mods
}
after(async () => {
  if (mods) await mods.bridge.mcpBridge.close()
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor<T>(
  fn: () => T | null | undefined | false,
  what: string,
  ms = 15_000
): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`)
    await sleep(20)
  }
}

async function newChat(cfg: Record<string, unknown> = {}): Promise<string> {
  const { repo } = await load()
  const p = repo.providersRepo.create({
    name: 'Claude Code',
    kind: 'claude-code',
    baseUrl: 'claude-code://local',
    apiKey: '',
    headers: {}
  } as any)
  const { session } = repo.chatsRepo.create({
    config: {
      providerId: p.id,
      model: 'haiku',
      cwd: TMP,
      // sem a read_file: nenhuma Read nativa (só a ponte)
      enabledTools: ['list_dir'],
      ...cfg
    } as any
  })
  return session.id
}

/** Estados do evento `compaction` da sessão (agendada / compactando / fim), na ordem. */
async function compactionStates(
  sid: string
): Promise<{ states: (string | null)[]; off: () => void }> {
  const { events } = await load()
  const states: (string | null)[] = []
  const off = events.onAgentEvent((e: any) => {
    if (e.type === 'compaction' && e.sessionId === sid && states.at(-1) !== e.state)
      states.push(e.state)
  })
  return { states, off }
}

async function waitIdle(sid: string, what: string): Promise<any[]> {
  const { repo, runner } = await load()
  await waitFor(
    () =>
      !runner.isRunning(sid) &&
      ['idle', 'error'].includes(repo.sessionsRepo.get(sid)!.status) &&
      repo.sessionsRepo.get(sid),
    what
  )
  return repo.messagesRepo.path(sid)
}

/** Resumo do histórico: papel + id da tool / tipo — fácil de comparar. */
const shape = (msgs: any[]): string[] =>
  msgs.map((m) => {
    if (m.meta?.kind === 'compaction') return 'fronteira'
    if (m.meta?.kind === 'error') return 'erro'
    if (m.message.role === 'tool') return `tool:${m.message.tool_call_id}`
    if (m.message.role === 'assistant' && m.message.tool_calls?.length)
      return `assistant:${m.message.tool_calls.map((t: any) => t.id).join(',')}`
    if (m.message.role === 'assistant') return `assistant:${m.message.content}`
    return m.meta?.kind ? `user(${m.meta.kind})` : 'user'
  })

/** Cada tool call do histórico tem o seu resultado, nenhum cancelado. */
function assertPaired(msgs: any[]): void {
  const results = new Map(
    msgs.filter((m) => m.message.role === 'tool').map((m) => [m.message.tool_call_id, m])
  )
  for (const m of msgs)
    for (const t of m.message.tool_calls ?? []) {
      const r = results.get(t.id)
      assert.ok(r, `resultado de ${t.id}`)
      assert.notEqual(r.meta?.kind, 'tool-cancelled', `${t.id} não foi cancelada`)
    }
}

test('limite da compactação automática: o próprio quando definido, senão o da sugestão (1.21.0)', () => {
  assert.equal(autoCompactThreshold({ compactThreshold: 0.85 }), 0.85)
  assert.equal(autoCompactThreshold({ compactThreshold: 0.85, autoCompactThreshold: null }), 0.85)
  assert.equal(autoCompactThreshold({ compactThreshold: 0.85, autoCompactThreshold: 0.95 }), 0.95)
  assert.equal(autoCompactThreshold({ compactThreshold: 0.85, autoCompactThreshold: 0.5 }), 0.5)
  // fora de (0, 1] → o da sugestão (e o da sugestão inválido → o padrão)
  assert.equal(autoCompactThreshold({ compactThreshold: 0.85, autoCompactThreshold: 0 }), 0.85)
  assert.equal(autoCompactThreshold({ compactThreshold: 0.85, autoCompactThreshold: 1.5 }), 0.85)
  assert.equal(
    autoCompactThreshold({ compactThreshold: NaN as any, autoCompactThreshold: undefined }),
    compactThreshold({ compactThreshold: NaN as any })
  )
})

test('(a) compactação agendada no meio de um turno com várias tools: corta no próximo limite, compacta e o turno continua até a resposta final', async () => {
  scenario('tools', { toolName: 'list_dir', toolArgs: { path: '.' }, rounds: 3, toolDelayMs: 300 })
  const { runner, repo, cursors } = await load()
  const sid = await newChat()
  const ev = await compactionStates(sid)
  const n0 = runs().length
  runner.send(sid, 'faça a tarefa longa')
  await waitFor(
    () => repo.messagesRepo.path(sid).some((m) => m.message.tool_calls?.[0]?.id === 'toolu_T1'),
    'a 1ª chamada gravada'
  )
  assert.deepEqual(runner.compact(sid), { scheduled: true })
  const msgs = await waitIdle(sid, 'fim do turno')
  ev.off()
  assert.equal(repo.sessionsRepo.get(sid)!.status, 'idle')
  assert.deepEqual(shape(msgs), [
    'user',
    'assistant:toolu_T1',
    'tool:toolu_T1',
    'fronteira',
    'assistant:toolu_S1',
    'tool:toolu_S1',
    'assistant:terminei depois do resumo'
  ])
  assertPaired(msgs)
  const b = msgs[3]
  assert.equal(b.message.role, 'user')
  assert.match(String(b.message.content), /<conversation_summary>\nresumo do fake\n/)
  assert.equal(b.meta.summaryOf.toSeq, msgs[2].seq, 'resume até o resultado da tool')
  assert.deepEqual(ev.states, ['scheduled', 'running', null], 'agendada → compactando → some')

  const logged = runs().slice(n0)
  assert.equal(logged.length, 3, 'turno cortado + resumo + turno novo')
  const [t1, c, t2] = logged
  assert.equal(stdinText(t1), 'faça a tarefa longa')
  assert.ok(isCompactCall(c), 'a 2ª execução é o pedido de resumo')
  assert.ok(
    !logLines().some((l) => l.toolUseId === 'toolu_T1'),
    'o CLI cortado nunca recebeu o resultado da tool (morreu antes)'
  )
  assert.ok(
    !logLines().some((l) => l.toolUseId === 'toolu_T2') &&
      !msgs.some((m) => m.message.tool_calls?.[0]?.id === 'toolu_T2'),
    'nenhuma chamada ao modelo depois do corte'
  )
  // pedido de resumo: os resultados ficam na sessão importada; o stdin leva só o prompt
  assert.deepEqual(
    c.stdin.message.content.map((x: any) => x.type),
    ['text'],
    'stdin sem tool_result'
  )
  assert.deepEqual(c.transcript.at(-1).types, ['tool_result'])
  assert.deepEqual(c.transcript.at(-2).types, ['tool_use'])
  // turno novo: sessão nova só com a fronteira (sem "continue" sintético — a fronteira já diz)
  assert.ok(t2.args.includes('--session-id'), 'sessão nova (nada a importar antes da fronteira)')
  assert.match(stdinText(t2), /<conversation_summary>[\s\S]*Continue o trabalho a partir daqui\./)
  assert.notEqual(t2.pid, t1.pid)
  assert.deepEqual(runner.getQueue(sid), [])
  assert.equal(
    cursors.engineCursors.get(sid)?.lastMessageId,
    msgs.at(-1).id,
    'o turno novo terminou bem: cursor na resposta final'
  )
})

test('(b) compactação automática pelo limite próprio no meio do turno (sugestão 85%, auto 95%: 90% não compacta, 96% compacta)', async () => {
  scenario('tools', {
    toolName: 'list_dir',
    toolArgs: { path: '.' },
    rounds: 3,
    // usage de cada resposta = input + 7 de saída: 1,7% · 90% · 96% da janela de 1000
    tokens: [10, 893, 953]
  })
  const { runner, repo } = await load()
  const sid = await newChat({
    autoCompact: true,
    contextWindow: 1000,
    compactThreshold: 0.85,
    autoCompactThreshold: 0.95
  })
  const ev = await compactionStates(sid)
  const n0 = runs().length
  runner.send(sid, 'faça a tarefa longa')
  const msgs = await waitIdle(sid, 'fim do turno')
  ev.off()
  assert.equal(repo.sessionsRepo.get(sid)!.status, 'idle')
  assert.deepEqual(shape(msgs), [
    'user',
    'assistant:toolu_T1',
    'tool:toolu_T1',
    'assistant:toolu_T2',
    'tool:toolu_T2',
    'assistant:toolu_T3',
    'tool:toolu_T3',
    'fronteira',
    'assistant:toolu_S1',
    'tool:toolu_S1',
    'assistant:terminei depois do resumo'
  ])
  assertPaired(msgs)
  assert.equal(msgs[7].meta.usageBefore, 960, 'compactou com 96% em uso')
  assert.deepEqual(ev.states, ['running', null])
  const logged = runs().slice(n0)
  assert.equal(logged.filter(isCompactCall).length, 1, 'uma compactação só (sem laço)')
  assert.equal(logged.length, 3)
})

test('(b3) resposta só com a Read NATIVA (o CLI roda sozinho): o limite é quando o último resultado entra no histórico — corta ali', async () => {
  scenario('builtin', { tokens: [10] })
  const { runner } = await load()
  // 17 de 20 em uso depois da 1ª resposta (≥ 50%)
  const sid = await newChat({
    enabledTools: ['read_file'],
    autoCompact: true,
    contextWindow: 20,
    autoCompactThreshold: 0.5
  })
  const n0 = runs().length
  runner.send(sid, 'leia o pdf')
  const msgs = await waitIdle(sid, 'fim do turno')
  assert.deepEqual(shape(msgs), [
    'user',
    'assistant:toolu_R',
    'tool:toolu_R',
    'fronteira',
    'assistant:terminei depois do resumo'
  ])
  assertPaired(msgs)
  assert.ok(
    !msgs.some((m) => /o código é X/.test(String(m.message.content))),
    'nada depois do corte'
  )
  const logged = runs().slice(n0)
  assert.equal(logged.length, 3)
  assert.ok(isCompactCall(logged[1]))
})

test('(b2) automática desligada no chat: o limite não corta o turno (como antes)', async () => {
  scenario('tools', {
    toolName: 'list_dir',
    toolArgs: { path: '.' },
    rounds: 2,
    tokens: [990, 995]
  })
  const { runner } = await load()
  const sid = await newChat({ autoCompact: false, contextWindow: 1000, compactThreshold: 0.5 })
  const n0 = runs().length
  runner.send(sid, 'faça a tarefa')
  const msgs = await waitIdle(sid, 'fim do turno')
  assert.deepEqual(shape(msgs), [
    'user',
    'assistant:toolu_T1',
    'tool:toolu_T1',
    'assistant:toolu_T2',
    'tool:toolu_T2',
    'assistant:terminei'
  ])
  assert.equal(runs().slice(n0).length, 1)
})

test('(c) fila no meio do turno junto com a compactação: a mensagem não se perde — entra depois da fronteira e vai ao turno novo', async () => {
  scenario('tools', { toolName: 'list_dir', toolArgs: { path: '.' }, rounds: 2, toolDelayMs: 400 })
  const { runner, repo } = await load()
  const sid = await newChat()
  const n0 = runs().length
  runner.send(sid, 'faça a tarefa')
  await waitFor(
    () => repo.messagesRepo.path(sid).some((m) => m.message.tool_calls?.[0]?.id === 'toolu_T1'),
    'a 1ª chamada gravada'
  )
  assert.deepEqual(runner.compact(sid), { scheduled: true })
  assert.deepEqual(runner.send(sid, 'e mais isto'), { queued: true })
  const msgs = await waitIdle(sid, 'fim do turno')
  assert.deepEqual(shape(msgs), [
    'user',
    'assistant:toolu_T1',
    'tool:toolu_T1',
    'fronteira',
    'user(queued)',
    'assistant:toolu_S1',
    'tool:toolu_S1',
    'assistant:terminei depois do resumo'
  ])
  assertPaired(msgs)
  assert.match(JSON.stringify(msgs[4].message.content), /e mais isto/)
  assert.deepEqual(runner.getQueue(sid), [], 'a fila esvaziou')
  const logged = runs().slice(n0)
  assert.equal(logged.length, 3)
  const [t1, c, t2] = logged
  assert.ok(isCompactCall(c))
  assert.doesNotMatch(JSON.stringify(c.stdin), /e mais isto/, 'a da fila não foi resumida')
  assert.ok(!logLines().some((l) => l.absorbed?.includes('e mais isto') && l.pid === t1.pid))
  // turno novo: fronteira + a mensagem da fila (mesmo papel → uma mensagem só, como na compactação
  // do começo do turno) numa sessão nova
  assert.ok(t2.args.includes('--session-id'))
  assert.match(stdinText(t2), /<conversation_summary>[\s\S]*\n[\s\S]*e mais isto$/)
})

test('(d) Parar durante a compactação no meio do turno: cancela sem salvar nada, nada de tool perdida, nenhum turno novo; a próxima mensagem segue normal', async () => {
  scenario('tools', {
    toolName: 'list_dir',
    toolArgs: { path: '.' },
    rounds: 2,
    toolDelayMs: 300,
    compactHang: true
  })
  const { runner, repo } = await load()
  const sid = await newChat()
  const ev = await compactionStates(sid)
  const n0 = runs().length
  runner.send(sid, 'faça a tarefa')
  await waitFor(
    () => repo.messagesRepo.path(sid).some((m) => m.message.tool_calls?.[0]?.id === 'toolu_T1'),
    'a 1ª chamada gravada'
  )
  runner.compact(sid)
  await waitFor(() => runs().slice(n0).some(isCompactCall), 'o pedido de resumo começou')
  await waitFor(() => ev.states.includes('running'), 'estado compactando')
  await runner.stop(sid)
  let msgs = await waitIdle(sid, 'parado')
  ev.off()
  assert.equal(repo.sessionsRepo.get(sid)!.status, 'idle')
  assert.ok(!msgs.some((m) => m.meta?.kind === 'compaction'), 'nenhuma fronteira salva')
  assertPaired(msgs)
  assert.deepEqual(shape(msgs).slice(0, 3), ['user', 'assistant:toolu_T1', 'tool:toolu_T1'])
  assert.ok(!shape(msgs).includes('assistant:toolu_T2'), 'o CLI não seguiu para a 2ª chamada')
  assert.equal(ev.states.at(-1), null, 'o estado de compactação some')
  await sleep(300)
  assert.equal(runs().slice(n0).length, 2, 'nenhum turno novo depois de Parar')

  // a próxima mensagem: histórico importado terminando nos resultados, stdin só com o texto
  scenario('text')
  const n1 = runs().length
  runner.send(sid, 'continue')
  msgs = await waitIdle(sid, 'turno seguinte')
  const r = runs()[n1]
  assert.ok(r.args.includes('--resume'), 'importado')
  assert.ok(
    r.stdin.message.content.every((x: any) => x.type === 'text'),
    'stdin sem tool_result'
  )
  assert.ok(
    r.transcript.some((t: any) => t.types.includes('tool_result')),
    'os resultados ficam na sessão importada'
  )
  assert.match(stdinText(r), /continue/)
  assert.equal(msgs.at(-1).message.content, 'olá do fake')
})

test('(e) turno que termina antes de um limite (sem tools): compacta no fim, como antes', async () => {
  scenario('text', { textDelayMs: 500 })
  const { runner, repo } = await load()
  const sid = await newChat()
  const ev = await compactionStates(sid)
  const n0 = runs().length
  runner.send(sid, 'oi')
  await waitFor(() => runs().length > n0, 'o CLI começou')
  assert.deepEqual(runner.compact(sid), { scheduled: true })
  const msgs = await waitIdle(sid, 'fim do turno')
  ev.off()
  assert.equal(repo.sessionsRepo.get(sid)!.status, 'idle')
  assert.deepEqual(shape(msgs), ['user', 'assistant:olá do fake', 'fronteira'])
  assert.deepEqual(ev.states, ['scheduled', 'running', null])
  const logged = runs().slice(n0)
  assert.equal(logged.length, 2, 'o turno + o resumo; nenhum turno novo')
  assert.ok(isCompactCall(logged[1]))
})

test('compactação no meio do turno que falha: o turno termina com o erro (o histórico fica consistente)', async () => {
  scenario('tools', {
    toolName: 'list_dir',
    toolArgs: { path: '.' },
    rounds: 3,
    toolDelayMs: 300,
    compactError: true
  })
  const { runner, repo } = await load()
  const sid = await newChat()
  const n0 = runs().length
  runner.send(sid, 'faça a tarefa')
  await waitFor(
    () => repo.messagesRepo.path(sid).some((m) => m.message.tool_calls?.[0]?.id === 'toolu_T1'),
    'a 1ª chamada gravada'
  )
  runner.compact(sid)
  const msgs = await waitIdle(sid, 'fim do turno')
  assert.equal(repo.sessionsRepo.get(sid)!.status, 'error')
  assert.deepEqual(shape(msgs), ['user', 'assistant:toolu_T1', 'tool:toolu_T1', 'erro'])
  assert.match(String(msgs.at(-1).message.content), /Falha ao compactar/)
  assertPaired(msgs)
  await sleep(200)
  assert.equal(runs().slice(n0).length, 2, 'turno cortado + resumo; o CLI não é retomado')
})
