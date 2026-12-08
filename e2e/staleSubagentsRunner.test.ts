/* eslint-disable @typescript-eslint/no-explicit-any */
// Limpeza automática de subagentes parados há mais de 30 dias — o caminho de exclusão (item D,
// 2026-12-08). A escolha em si está em e2e/staleSubagents.test.ts; aqui o runner REAL
// (`purgeStaleSubagents` → `deleteSessionTrees`, o mesmo caminho da UI) com o módulo `electron`
// trocado por um stub, banco e HOME temporários e um provedor falso em 127.0.0.1 (nenhuma chave
// real). Cobre: só o parado/entregue/local é apagado (e só ele: o recente, o ocupado, o com callback
// na fila e o de chat alheio ficam), o evento `session-deleted`, o JSONL do Claude Code que sai
// junto, e o que sobra no pai — a mensagem do `delegate_task` com `subSessionId` de uma sessão que
// não existe mais não quebra a request nem a lista, e o `check_subagents` com all=true não a lista.
// Rodar: npm run test:unit
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TMP = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-stale-'))
process.env.CLEARCHAT_TEST_USERDATA = TMP
process.env.CLEARCHAT_SKIP_SHELL_ENV = '1'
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

const DAY = 24 * 3_600_000
const MODEL = 'fake/agent'
const PROJECTS = join(TMP, 'home', '.claude', 'projects', '-tmp-engine')
const U = (n: number): string =>
  `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`

// ---------------- provedor falso ----------------
// "cheque" → chama check_subagents {all:true}; depois de um resultado de tool → "FIM"; resto "OK".
let server: Server
let base = ''
const textOf = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => p.text ?? '').join('') : ''
async function readBody(req: IncomingMessage): Promise<string> {
  let d = ''
  for await (const c of req) d += c
  return d
}
const chunk = (model: string, delta: any, finish?: string): string =>
  `data: ${JSON.stringify({ id: 'f', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }], ...(finish ? { usage: { prompt_tokens: 50, completion_tokens: 5 } } : {}) })}\n\n`

before(async () => {
  server = createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && (req.url ?? '').endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: MODEL, context_length: 64000 }] }))
        return
      }
      const body = JSON.parse((await readBody(req)) || '{}')
      const msgs: any[] = body.messages ?? []
      const last = msgs[msgs.length - 1]
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
      const key = textOf(lastUser?.content).trim().split(/\s+/)[0] || ''
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (last?.role !== 'tool' && key === 'cheque') {
        res.write(
          chunk(body.model, {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_cheque',
                type: 'function',
                function: { name: 'check_subagents', arguments: JSON.stringify({ all: true }) }
              }
            ]
          })
        )
        res.end(chunk(body.model, {}, 'tool_calls') + 'data: [DONE]\n\n')
        return
      }
      res.write(
        chunk(body.model, { role: 'assistant', content: last?.role === 'tool' ? 'FIM' : 'OK' })
      )
      res.end(chunk(body.model, {}, 'stop') + 'data: [DONE]\n\n')
    })()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
  mkdirSync(PROJECTS, { recursive: true })
})

type Mods = {
  runner: typeof import('../src/main/agent/runner.ts')
  repo: typeof import('../src/main/repo.ts')
  events: typeof import('../src/main/events.ts')
  request: typeof import('../src/main/agent/request.ts')
  queue: typeof import('../src/main/agent/queue.ts')
  cursors: typeof import('../src/main/engines/cursorRepo.ts')
  native: typeof import('../src/main/engines/nativeSessions.ts')
  sessions: typeof import('../src/main/engines/claudeSessions.ts')
  db: typeof import('../src/main/db.ts')
}
let m: Mods
async function load(): Promise<Mods> {
  if (m) return m
  m = {
    runner: await import('../src/main/agent/runner.ts'),
    repo: await import('../src/main/repo.ts'),
    events: await import('../src/main/events.ts'),
    request: await import('../src/main/agent/request.ts'),
    queue: await import('../src/main/agent/queue.ts'),
    cursors: await import('../src/main/engines/cursorRepo.ts'),
    native: await import('../src/main/engines/nativeSessions.ts'),
    sessions: await import('../src/main/engines/claudeSessions.ts'),
    db: await import('../src/main/db.ts')
  }
  // o apagador do app (janitor.ts) sem o Electron: o JSONL do Claude Code
  m.native.setNativeSessionRemover((refs) => {
    for (const r of refs)
      if (r.engine === 'claude-code') m.sessions.removeClaudeSession(PROJECTS, r.id)
  })
  return m
}
after(async () => {
  if (m) {
    for (const sid of m.runner.runningSessions()) await m.runner.stop(sid).catch(() => {})
    m.native.setNativeSessionRemover(null)
    m.db.closeDb()
  }
  server?.close()
  rmSync(TMP, { recursive: true, force: true })
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor<T>(fn: () => T | null | undefined | false, ms = 8000): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await sleep(20)
  }
}

let providerId = ''
let seed = 1000
/**
 * Chat com a principal e N subagentes diretos já "entregues" (a tool do `delegate_task` no pai tem o
 * `subSessionId`), cada um com mensagens `ageDays` atrás, o status dado e uma sessão nativa em disco.
 */
async function world(subs: { title: string; ageDays: number; status?: string }[]): Promise<{
  chatId: string
  main: string
  subs: { id: string; title: string; native: string }[]
}> {
  const { repo, cursors } = await load()
  if (!providerId)
    providerId = repo.providersRepo.create({
      name: 'Falso',
      baseUrl: base,
      apiKey: 'k',
      headers: {}
    } as any).id
  const { chat, session } = repo.chatsRepo.create({
    config: {
      providerId,
      model: MODEL,
      cwd: TMP,
      enabledTools: ['delegate_task', 'check_subagents'] as any
    }
  })
  const db = m.db.getDb()
  const out: { id: string; title: string; native: string }[] = []
  for (const s of subs) {
    const callId = `call_${++seed}`
    const sub = repo.sessionsRepo.create({
      chatId: chat.id,
      parentSessionId: session.id,
      parentToolCallId: callId,
      depth: 1,
      model: MODEL,
      title: s.title,
      task: 'tarefa',
      status: (s.status ?? 'done') as any
    })
    const a = repo.messagesRepo.append(sub.id, { role: 'user', content: 'tarefa' })
    const b = repo.messagesRepo.append(sub.id, { role: 'assistant', content: 'pronto' })
    const t = Date.now() - s.ageDays * DAY
    db.prepare('UPDATE messages SET created_at = ? WHERE id IN (?, ?)').run(t, a.id, b.id)
    db.prepare('UPDATE sessions SET created_at = ? WHERE id = ?').run(t - 1000, sub.id)
    // o pai: a chamada do delegate_task e o resultado (com o id da subsessão)
    repo.messagesRepo.append(session.id, {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          id: callId,
          type: 'function',
          function: { name: 'delegate_task', arguments: '{"task":"x"}' }
        }
      ]
    })
    repo.messagesRepo.append(
      session.id,
      { role: 'tool', tool_call_id: callId, content: `resultado de ${s.title}` },
      { toolStatus: 'ok', subSessionId: sub.id }
    )
    const native = U(++seed)
    cursors.engineCursors.set(sub.id, {
      engine: 'claude-code',
      nativeSessionId: native,
      lastMessageId: b.id
    })
    writeFileSync(join(PROJECTS, `${native}.jsonl`), '{"type":"user"}\n')
    mkdirSync(join(PROJECTS, native, 'tool-results'), { recursive: true })
    out.push({ id: sub.id, title: s.title, native })
  }
  return { chatId: chat.id, main: session.id, subs: out }
}
const hasNative = (id: string): boolean =>
  existsSync(join(PROJECTS, `${id}.jsonl`)) || existsSync(join(PROJECTS, id))

test('só o parado há mais de 30 dias, entregue e deste computador é apagado — e o resto fica', async () => {
  const { runner, repo, events } = await load()
  const w = await world([
    { title: 'subagente-velho', ageDays: 45 },
    { title: 'subagente-recente', ageDays: 3 },
    { title: 'subagente-velho-ocupado', ageDays: 90, status: 'awaiting_approval' }
  ])
  const [velho, recente, ocupado] = w.subs
  const seen: any[] = []
  const off = events.onAgentEvent((e) => seen.push(e))
  try {
    // chat de outro computador: nada sai
    assert.equal(await runner.purgeStaleSubagents(() => false), 0)
    assert.ok(repo.sessionsRepo.get(velho.id), 'chat alheio: o subagente fica')
    assert.ok(hasNative(velho.native))
    // chat daqui: só o velho e livre
    const n = await runner.purgeStaleSubagents((c) => c === w.chatId)
    assert.equal(n, 1)
  } finally {
    off()
  }
  assert.equal(repo.sessionsRepo.get(velho.id), null, 'apagado')
  assert.ok(repo.sessionsRepo.get(recente.id), 'recente fica')
  assert.ok(repo.sessionsRepo.get(ocupado.id), 'esperando aprovação fica, por mais velho que seja')
  assert.ok(
    seen.some(
      (e) => e.type === 'session-deleted' && e.sessionId === velho.id && e.chatId === w.chatId
    ),
    'o evento que a tela usa para sumir com a sessão'
  )
  assert.ok(!seen.some((e) => e.type === 'session-deleted' && e.sessionId === recente.id))
  await sleep(30) // a entrega ao apagador roda no ciclo seguinte
  assert.ok(!hasNative(velho.native), 'o JSONL e a pasta do Claude Code saíram junto')
  assert.ok(hasNative(recente.native) && hasNative(ocupado.native))
  // de novo: nada mais a apagar
  assert.equal(await runner.purgeStaleSubagents(() => true), 0)
})

test('callback do subagente ainda na fila do pai: não sai; entregue, sai', async () => {
  const { runner, repo, queue } = await load()
  const w = await world([{ title: 'com-callback-na-fila', ageDays: 60 }])
  const [s] = w.subs
  const item = queue.enqueue(w.main, 'resultado do subagente', undefined, {
    kind: 'subagent-callback',
    subSessionId: s.id
  })
  assert.equal(await runner.purgeStaleSubagents(() => true), 0)
  assert.ok(repo.sessionsRepo.get(s.id), 'o pai ainda não recebeu o resultado')
  queue.takeQueued(item.id) // o pai recebeu
  assert.equal(await runner.purgeStaleSubagents(() => true), 1)
  assert.equal(repo.sessionsRepo.get(s.id), null)
})

test('subagente com descendente: a subárvore inteira sai junto, JSONL de cada um', async () => {
  const { runner, repo, cursors } = await load()
  const w = await world([{ title: 'pai-velho', ageDays: 50 }])
  const [pai] = w.subs
  const neto = repo.sessionsRepo.create({
    chatId: w.chatId,
    parentSessionId: pai.id,
    parentToolCallId: 'call_neto',
    depth: 2,
    model: MODEL,
    title: 'neto-velho',
    task: 't',
    status: 'done'
  })
  const old = Date.now() - 50 * DAY
  m.db.getDb().prepare('UPDATE sessions SET created_at = ? WHERE id = ?').run(old, neto.id)
  const nativeNeto = U(++seed)
  cursors.engineCursors.set(neto.id, {
    engine: 'claude-code',
    nativeSessionId: nativeNeto,
    lastMessageId: 'x'
  })
  writeFileSync(join(PROJECTS, `${nativeNeto}.jsonl`), '{}\n')
  assert.equal(await runner.purgeStaleSubagents(() => true), 2)
  assert.equal(repo.sessionsRepo.get(pai.id), null)
  assert.equal(repo.sessionsRepo.get(neto.id), null)
  await sleep(30)
  assert.ok(!hasNative(pai.native) && !hasNative(nativeNeto))
})

test('o pai aguenta a sessão apagada: a request monta, o histórico fica e o check_subagents (all=true) não a lista', async () => {
  const { runner, repo, request } = await load()
  const w = await world([
    { title: 'apagado-pela-limpeza', ageDays: 40 },
    { title: 'continua-aqui', ageDays: 2 }
  ])
  const [gone, kept] = w.subs
  assert.equal(await runner.purgeStaleSubagents(() => true), 1)
  assert.equal(repo.sessionsRepo.get(gone.id), null)

  // o histórico do pai segue com a chamada e o resultado do delegate_task (o `subSessionId` aponta
  // para uma sessão que não existe mais)
  const path = repo.messagesRepo.path(w.main)
  const toolMsg = path.find((x) => x.meta.subSessionId === gone.id)
  assert.ok(toolMsg, 'a mensagem do delegate_task continua no pai')
  assert.equal(toolMsg.message.role, 'tool')
  const chat = repo.chatsRepo.get(w.chatId)!
  const session = repo.sessionsRepo.get(w.main)!
  const prov = repo.providersRepo.get(providerId)!
  const built = request.buildRequest(chat, session, path, prov)
  assert.ok(JSON.stringify(built.body.messages).includes('resultado de apagado-pela-limpeza'))

  // check_subagents all=true (uma chamada de verdade, pelo runner): só o que existe
  runner.send(w.main, 'cheque')
  const res = await waitFor(
    () =>
      !runner.isRunning(w.main) &&
      repo.messagesRepo
        .path(w.main)
        .find((x) => x.message.role === 'tool' && (x.message as any).tool_call_id === 'call_cheque')
  )
  const text = textOf((res.message as any).content)
  assert.ok(text.includes('continua-aqui') && text.includes(kept.id), text)
  assert.ok(!text.includes('apagado-pela-limpeza') && !text.includes(gone.id), text)
  assert.match(text, /^\[1 subagentes; /)
})

test('no desligamento a limpeza não faz nada (retorna 0 sem tocar no banco)', async () => {
  const { runner } = await load()
  const w = await world([{ title: 'velho-no-desligamento', ageDays: 80 }])
  runner.shutdownRunner()
  try {
    assert.equal(await runner.purgeStaleSubagents(() => true), 0)
    assert.ok(m.repo.sessionsRepo.get(w.subs[0].id))
  } finally {
    // shutdownRunner é definitivo neste processo: este teste fica por último
  }
})
