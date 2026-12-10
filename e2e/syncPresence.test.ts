/* eslint-disable @typescript-eslint/no-explicit-any */
// Presença dos aparelhos no app (docs/SYNC_PROTOCOL.md §24, protocolo 1.29.0) — o motor do sync (sem
// Electron) contra o servidor FALSO com presença: `presence.update` (estado inteiro depois do welcome,
// só quando muda, juntando mudanças, reenvio na reconexão e depois de `rate_limited`, nada sem a cap),
// os avisos push do host pelas regras da §24.4 (o caso real: o host é uma VM ociosa e o usuário usa o
// chat por outro computador) e o aviso dentro do app das pendências de outro aparelho (§24.5), mais
// as regras puras dos toasts da tela. Rodar: npm run test:unit
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { SCHEMA } from '../src/main/dbSchema'
import { ensureMemorySchema } from '../src/main/memory/schema'
import { ensureSearchIndex } from '../src/main/searchIndex'
import { SyncEngine } from '../src/main/sync/engine'
import type { RunnerAdapter } from '../src/main/sync/host'
import type { Presence, TurnEndInfo } from '../src/main/sync/push'
import type { AgentEvent } from '../src/shared/types'
import type { AttentionNoticeView } from '../src/shared/sync'
import { attentionPlan, capToasts, MAX_TOASTS } from '../src/renderer/src/lib/toasts'
import { startFakeSyncServer, type FakeSyncServer } from './fakes/syncServer.ts'

let srv: FakeSyncServer
/** Servidor < 1.29.0 (sem a cap `presence`). */
let old: FakeSyncServer
const PASSWORD = 'senha de criptografia longa'
let emailN = 0
const devs: SyncEngine[] = []
const GRACE_MS = 500
const DEBOUNCE_MS = 60

before(async () => {
  srv = await startFakeSyncServer({
    hostDropGraceMs: 400,
    commandTimeoutMs: 3000,
    push: true,
    presence: true
  })
  old = await startFakeSyncServer({ hostDropGraceMs: 400, commandTimeoutMs: 3000, push: true })
})
after(async () => {
  for (const d of devs) d.destroy()
  await srv.close()
  await old.close()
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor<T>(fn: () => T | Promise<T>, what: string, ms = 6000): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`)
    await sleep(25)
  }
}

function newDb(): Database.Database {
  const conn = new Database(':memory:')
  conn.pragma('foreign_keys = ON')
  conn.exec(SCHEMA)
  conn.exec('ALTER TABLE sessions ADD COLUMN provider_id TEXT')
  conn.exec("ALTER TABLE providers ADD COLUMN kind TEXT NOT NULL DEFAULT ''")
  ensureMemorySchema(conn)
  ensureSearchIndex(conn)
  return conn
}

function addChat(conn: Database.Database, title: string): { chatId: string; sessionId: string } {
  const chatId = randomUUID()
  const sessionId = randomUUID()
  conn
    .prepare(
      'INSERT INTO chats (id, title, config_json, main_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(
      chatId,
      title,
      JSON.stringify({ model: 'fake/m', providerId: '', cwd: '/tmp' }),
      sessionId,
      1,
      1
    )
  conn
    .prepare(
      `INSERT INTO sessions (id, chat_id, parent_session_id, parent_tool_call_id, depth, model, title, task, status, created_at)
       VALUES (?, ?, NULL, NULL, 0, 'fake/m', 'Principal', NULL, 'idle', 1)`
    )
    .run(sessionId, chatId)
  return { chatId, sessionId }
}

interface Dev {
  eng: SyncEngine
  conn: Database.Database
  id: string
  /** Evento "do runner local". */
  agent: (e: AgentEvent) => void
  turnEnd: (i: Partial<TurnEndInfo> & { chatId: string; sessionId: string }) => void
  presence: { value: Presence }
  screen: { visible: boolean }
  /** Eventos emitidos pelo motor (para a tela). */
  emitted: AgentEvent[]
}

function device(name: string, server: FakeSyncServer): Dev {
  const conn = newDb()
  const listeners = new Set<(e: AgentEvent) => void>()
  const turnListeners = new Set<(i: TurnEndInfo) => void>()
  const secrets = new Map<string, string>()
  const presence = { value: 'present' as Presence }
  const screen = { visible: true }
  const emitted: AgentEvent[] = []
  const fail = (): never => {
    throw new Error('não usado')
  }
  const runner: RunnerAdapter = {
    busyChats: () => new Set(),
    send: async () => ({ queued: false }),
    forceSend: () => {},
    removeQueued: () => {},
    getQueue: () => [],
    takeChatQueues: () => [],
    stop: async () => {},
    stopChat: async () => {},
    stopSubagents: async () => {},
    approve: () => {},
    smartOverride: fail,
    answerQuestion: fail,
    cancelQuestion: async () => {},
    retry: fail,
    cancelRetry: fail,
    regenerate: async () => {},
    editBranch: async () => {},
    selectBranch: fail,
    editMessage: fail,
    deleteMessage: async () => {},
    compact: () => ({ scheduled: false }),
    extractMemory: async () => ({ created: 0, updated: 0, deleted: 0, changes: [] }),
    approvals: () => [],
    questions: () => [],
    retries: () => [],
    processes: () => [],
    skillsFor: async () => [],
    onTurnEnd: (fn) => {
      turnListeners.add(fn)
      return () => turnListeners.delete(fn)
    }
  }
  const eng = new SyncEngine({
    conn,
    emit: (e) => {
      emitted.push(e)
      for (const l of listeners) l(e)
    },
    onAgentEvent: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    secrets: {
      get: (k) => secrets.get(k) ?? null,
      set: (k, v) => (v == null ? secrets.delete(k) : secrets.set(k, v)),
      available: () => true
    },
    appVersion: 'test',
    deviceName: name,
    platform: 'linux',
    runner,
    envUrl: server.url,
    presence: () => presence.value,
    windowVisible: () => screen.visible,
    pushGraceMs: GRACE_MS,
    timing: {
      pollMs: 40,
      pushDebounceMs: 20,
      retryMs: 150,
      ws: { backoffBaseMs: 80, backoffMaxMs: 400, pingMs: 2000, pongTimeoutMs: 2000 },
      presence: { debounceMs: DEBOUNCE_MS, refreshMs: 60_000, rateRetryMs: 150 }
    },
    log: process.env.SYNC_DEBUG ? (...a: unknown[]) => console.log(`[${name}]`, ...a) : () => {}
  })
  devs.push(eng)
  return {
    eng,
    conn,
    get id() {
      return eng.deviceId
    },
    presence,
    screen,
    emitted,
    agent: (e) => {
      for (const l of listeners) l(e)
    },
    turnEnd: (i) => {
      const full: TurnEndInfo = {
        depth: 0,
        outcome: 'final',
        text: '',
        userStopped: false,
        compactOnly: false,
        ...i
      }
      for (const l of turnListeners) l(full)
    }
  }
}

async function login(d: Dev, email: string, server: FakeSyncServer): Promise<void> {
  await d.eng.init()
  await d.eng.requestCode(email)
  await d.eng.verifyCode(email, server.lastCode(email)!)
  await d.eng.unlock(PASSWORD, true)
  await waitFor(() => d.eng.phase() === 'ready' && d.eng.status().connection === 'online', 'online')
}

/**
 * Conta com o host A (o chat "Refatorar **login**"), o outro computador B e, se pedido, o "celular" C
 * (com token de push).
 */
async function group(
  server: FakeSyncServer,
  opts: { phone?: boolean } = {}
): Promise<{ A: Dev; B: Dev; C: Dev | null; chatId: string; sessionId: string }> {
  const email = `presenca${++emailN}-${Date.now()}@teste.dev`
  await server.createAccount({ email, password: PASSWORD })
  const A = device('PC de casa', server)
  const { chatId, sessionId } = addChat(A.conn, 'Refatorar **login**')
  await login(A, email, server)
  await waitFor(() => A.eng.chatInfo(chatId).host?.self, 'A virou host')
  await waitFor(() => A.eng.pushAvailable(), 'features.push lido')
  const B = device('Notebook', server)
  await login(B, email, server)
  await waitFor(() => B.eng.host.mode(chatId) === 'remote', 'B é controle remoto')
  let C: Dev | null = null
  if (opts.phone) {
    C = device('Celular', server)
    await login(C, email, server)
    server.setPushToken(C.id, 'tok-celular')
  }
  await A.eng.host.ensureWindow(chatId, 'run')
  return { A, B, C, chatId, sessionId }
}

const updatesOf = (server: FakeSyncServer, id: string): any[] =>
  server.wsLog.filter((x) => x.dir === 'in' && x.t === 'presence.update' && x.deviceId === id)
const seenBy = (d: Dev, id: string): any => d.eng.presence.others().find((x) => x.device_id === id)

const approval = (id: string, chatId: string, sessionId: string): AgentEvent => ({
  type: 'approval-requested',
  request: {
    id,
    chatId,
    sessionId,
    toolCallId: 't',
    toolName: 'shell',
    args: { command: 'npm test' },
    createdAt: 1
  } as any
})
const question = (id: string, chatId: string, sessionId: string): AgentEvent => ({
  type: 'question-requested',
  request: {
    id,
    chatId,
    sessionId,
    toolCallId: 't',
    questions: [{ title: 'Qual banco?', multiple: false, options: [] }],
    createdAt: 1
  } as any
})
const retry = (id: string, chatId: string, sessionId: string): AgentEvent => ({
  type: 'retry-requested',
  request: { id, chatId, sessionId, error: 'ECONNRESET', model: 'x', createdAt: 1 }
})

/** Os aparelhos A e B se conhecem (presença de cada um já chegou ao outro). */
async function acquainted(...ds: Dev[]): Promise<void> {
  for (const a of ds)
    for (const b of ds)
      if (a !== b)
        await waitFor(() => seenBy(a, b.id), `${a.eng.deviceName} vê ${b.eng.deviceName}`)
}

// ---------------------------------------------------------------- presence.update

test('presence.update: estado inteiro depois do welcome, só quando muda, juntando mudanças; o outro aparelho recebe', async () => {
  const { A, B, chatId, sessionId } = await group(srv)
  assert.ok(A.eng.presence.enabled(), 'cap aceita no welcome')
  const hello = srv.wsLog.find((x) => x.dir === 'in' && x.t === 'hello')
  assert.ok(hello?.frame.caps.includes('presence'), 'hello declara a cap')
  assert.deepEqual(await waitFor(() => srv.presenceOf(A.id), 'estado de A'), {
    active: true,
    chats: [],
    attention: []
  })
  await acquainted(A, B)
  // chat aberto na tela (janela visível) → chats; o outro aparelho recebe pelo evento `presence`
  A.eng.host.setActive(chatId)
  await waitFor(() => srv.presenceOf(A.id)?.chats[0] === chatId, 'chat aberto em A')
  await waitFor(() => seenBy(B, A.id)?.chats[0] === chatId, 'B vê o chat aberto em A')
  assert.equal(seenBy(B, A.id).name, 'PC de casa')
  // várias mudanças seguidas → um envio só, com o estado final
  let n = updatesOf(srv, A.id).length
  A.presence.value = 'away'
  A.eng.presence.refresh()
  A.eng.host.setActive(null)
  A.eng.host.setActive(chatId)
  await sleep(DEBOUNCE_MS * 4)
  assert.equal(updatesOf(srv, A.id).length, n + 1, 'juntou as mudanças')
  assert.deepEqual(srv.presenceOf(A.id), { active: false, chats: [chatId], attention: [] })
  // nada mudou → nada vai
  n = updatesOf(srv, A.id).length
  A.eng.presence.refresh()
  A.eng.presence.refresh()
  await sleep(DEBOUNCE_MS * 4)
  assert.equal(updatesOf(srv, A.id).length, n, 'sem mudança, sem envio')
  // janela minimizada: o chat aberto não está à vista
  A.screen.visible = false
  A.eng.presence.refresh()
  await waitFor(() => srv.presenceOf(A.id)?.chats.length === 0, 'janela minimizada')
  A.screen.visible = true
  A.presence.value = 'present'
  A.eng.presence.refresh()
  // pendências dos chats que A executa (também de subagentes) → attention; resolvidas saem
  A.agent(approval('ap-1', chatId, sessionId))
  A.agent(question('q-1', chatId, randomUUID()))
  await waitFor(() => srv.presenceOf(A.id)?.attention.length === 2, 'duas pendências')
  assert.deepEqual(
    srv
      .presenceOf(A.id)!
      .attention.sort((x: any, y: any) => x.request_id.localeCompare(y.request_id)),
    [
      { chat_id: chatId, kind: 'approval', request_id: 'ap-1' },
      { chat_id: chatId, kind: 'question', request_id: 'q-1' }
    ]
  )
  await waitFor(() => seenBy(B, A.id)?.attention.length === 2, 'B vê as pendências')
  A.agent({ type: 'approval-resolved', id: 'ap-1' })
  await waitFor(
    () =>
      srv
        .presenceOf(A.id)
        ?.attention.map((a: any) => a.request_id)
        .join() === 'q-1',
    'aprovação resolvida sai'
  )
  // B não executa nada: attention vazio
  assert.deepEqual(srv.presenceOf(B.id)?.attention, [])
})

test('presence.update: reenvia depois de cada welcome; queda vira online:false no outro; rate_limited → reenvia depois', async () => {
  const { A, B, chatId } = await group(srv)
  await acquainted(A, B)
  A.eng.host.setActive(chatId)
  await waitFor(() => seenBy(B, A.id)?.chats[0] === chatId, 'B vê o chat aberto em A')
  // A cai (sem conseguir voltar): B recebe online:false e esquece A
  srv.setRefuseConnections(A.id, true)
  srv.dropDevice(A.id)
  await waitFor(() => !seenBy(B, A.id), 'B esqueceu A')
  assert.ok(
    srv.wsLog.some(
      (x) =>
        x.dir === 'out' &&
        x.deviceId === B.id &&
        x.t === 'presence' &&
        x.frame.device_id === A.id &&
        x.frame.online === false
    )
  )
  await waitFor(() => !A.eng.presence.enabled(), 'A sem conexão')
  assert.deepEqual(A.eng.presence.others(), [], 'A zerou a presença dos outros')
  // volta: o estado inteiro de novo logo depois do welcome; welcome.presence traz B
  const n = updatesOf(srv, A.id).length
  srv.setRefuseConnections(A.id, false)
  await waitFor(() => updatesOf(srv, A.id).length > n, 'reenvio depois do welcome')
  assert.deepEqual(srv.presenceOf(A.id), { active: true, chats: [chatId], attention: [] })
  await waitFor(() => seenBy(A, B.id), 'A conhece B pelo welcome.presence')
  await waitFor(() => seenBy(B, A.id)?.chats[0] === chatId, 'B vê A de novo')
  // rate_limited: o estado anterior continua; o cliente manda o atual depois
  srv.setPresenceLimit(0)
  A.eng.host.setActive(null)
  await waitFor(
    () =>
      srv.wsLog.some(
        (x) =>
          x.dir === 'out' &&
          x.deviceId === A.id &&
          x.t === 'error' &&
          x.frame.code === 'rate_limited'
      ),
    'rate_limited'
  )
  assert.deepEqual(srv.presenceOf(A.id)?.chats, [chatId])
  srv.setPresenceLimit(60)
  await waitFor(() => srv.presenceOf(A.id)?.chats.length === 0, 'reenviou depois do rate_limited')
})

test('servidor sem a cap (< 1.29.0): nada de presence.update e os avisos seguem a §22.5', async () => {
  const { A, B, chatId, sessionId } = await group(old)
  assert.equal(A.eng.presence.enabled(), false)
  assert.equal(B.eng.presence.enabled(), false)
  // B "vendo o chat" não importa sem a cap: A ausente avisa na hora (regra antiga)
  B.eng.host.setActive(chatId)
  A.presence.value = 'away'
  const n = old.pushes.length
  A.agent(approval('old-1', chatId, sessionId))
  const ap = await waitFor(
    () => old.pushes.slice(n).find((p) => p.kind === 'approval'),
    'aviso na hora'
  )
  assert.equal(ap.to, 'all')
  assert.ok(Date.now() - ap.at < GRACE_MS, 'sem espera')
  A.turnEnd({ chatId, sessionId, text: 'feito' })
  await waitFor(() => old.pushes.slice(n).some((p) => p.kind === 'reply'), 'reply (ausente)')
  await sleep(200)
  assert.equal(old.wsLog.filter((x) => x.t === 'presence.update').length, 0)
  assert.equal(old.wsLog.filter((x) => x.t === 'presence').length, 0)
})

// ---------------------------------------------------------------- avisos push (§24.4)

test('host ausente (VM ociosa) e outro computador ativo com o chat aberto: pendência e fim de turno não avisam', async () => {
  const { A, B, C, chatId, sessionId } = await group(srv, { phone: true })
  // o celular está no bolso (app em segundo plano)
  C!.presence.value = 'away'
  C!.eng.presence.refresh()
  A.presence.value = 'away'
  A.eng.presence.refresh()
  await acquainted(A, B, C!)
  B.eng.host.setActive(chatId)
  await waitFor(() => seenBy(A, B.id)?.chats[0] === chatId, 'A sabe que B está no chat')
  await waitFor(() => !seenBy(A, C!.id)?.active, 'A sabe que o celular está inativo')
  const n = srv.pushes.length
  A.agent(approval('vm-1', chatId, sessionId))
  A.agent(retry('vm-r', chatId, randomUUID()))
  await sleep(GRACE_MS * 2.5)
  A.turnEnd({ chatId, sessionId, text: 'Pronto.' })
  await sleep(400)
  assert.deepEqual(
    srv.pushes.slice(n).map((p) => p.kind),
    [],
    'nada vai ao celular: o usuário está vendo o chat no outro computador'
  )
  // as pendências continuam publicadas (os outros aparelhos as mostram)
  assert.deepEqual(
    srv
      .presenceOf(A.id)!
      .attention.map((a: any) => a.request_id)
      .sort(),
    ['vm-1', 'vm-r']
  )
  // vista → resolvida sem dismiss (o aviso não saiu)
  A.agent({ type: 'approval-resolved', id: 'vm-1' })
  await sleep(200)
  assert.equal(srv.pushes.length, n)
  // e B não mostra aviso dentro do app: o chat está aberto lá
  assert.deepEqual(B.eng.presence.noticeViews(), [])
})

test('outro computador ativo em outro chat: pendência espera e avisa se ninguém abrir; não avisa se alguém abrir durante a espera', async () => {
  const { A, B, C, chatId, sessionId } = await group(srv, { phone: true })
  C!.presence.value = 'away'
  C!.eng.presence.refresh()
  A.presence.value = 'away'
  A.eng.presence.refresh()
  await acquainted(A, B, C!)
  await waitFor(() => !seenBy(A, C!.id)?.active && seenBy(A, B.id)?.active, 'presenças')
  const n = srv.pushes.length
  const t0 = Date.now()
  A.agent(question('w-1', chatId, sessionId))
  await sleep(GRACE_MS / 2)
  assert.equal(srv.pushes.length, n, 'espera antes de avisar')
  const q = await waitFor(() => srv.pushes.slice(n).find((p) => p.kind === 'question'), 'aviso')
  assert.equal(q.to, 'all')
  assert.ok(q.at - t0 >= GRACE_MS - 50, 'depois da espera')
  assert.deepEqual(q.targets, [C!.id])
  // fim de turno com alguém ativo (e ninguém vendo): não avisa
  A.turnEnd({ chatId, sessionId, text: 'ok' })
  await sleep(300)
  assert.deepEqual(
    srv.pushes.slice(n).map((p) => p.kind),
    ['question'],
    'fim de turno com alguém ativo não avisa'
  )
  // alguém abre o chat durante a espera → não avisa, nem depois de fechar sem responder
  const m = srv.pushes.length
  A.agent(approval('w-2', chatId, sessionId))
  await sleep(GRACE_MS / 3)
  B.eng.host.setActive(chatId)
  await waitFor(() => seenBy(A, B.id)?.chats[0] === chatId, 'A vê B no chat')
  await sleep(GRACE_MS / 4)
  B.eng.host.setActive(null)
  await sleep(GRACE_MS * 2)
  assert.deepEqual(
    srv.pushes.slice(m).map((p) => p.kind),
    [],
    'vista durante a espera: não avisa'
  )
  // o próprio host com a conversa à vista, presente → também conta como "vendo"
  A.presence.value = 'present'
  A.eng.host.setActive(chatId)
  A.agent(approval('w-3', chatId, sessionId))
  await sleep(GRACE_MS * 2)
  assert.equal(srv.pushes.length, m, 'host vendo o chat: não avisa')
})

test('ninguém ativo: pendência na hora para todos (dismiss ao resolver) e fim de turno também', async () => {
  const { A, B, C, chatId, sessionId } = await group(srv, { phone: true })
  for (const d of [A, B, C!]) {
    d.presence.value = 'away'
    d.eng.presence.refresh()
  }
  await acquainted(A, B, C!)
  await waitFor(() => !seenBy(A, B.id)?.active && !seenBy(A, C!.id)?.active, 'todos inativos')
  const n = srv.pushes.length
  const t0 = Date.now()
  A.agent(approval('n-1', chatId, sessionId))
  const ap = await waitFor(() => srv.pushes.slice(n).find((p) => p.kind === 'approval'), 'aviso')
  assert.equal(ap.to, 'all')
  assert.ok(ap.at - t0 < GRACE_MS, 'na hora')
  A.agent({ type: 'approval-resolved', id: 'n-1' })
  const dm = await waitFor(() => srv.pushes.slice(n).find((p) => p.kind === 'dismiss'), 'dismiss')
  assert.equal(dm.tag, ap.tag)
  A.turnEnd({ chatId, sessionId, outcome: 'error', error: 'HTTP 500' })
  const er = await waitFor(() => srv.pushes.slice(n).find((p) => p.kind === 'error'), 'error')
  assert.equal(er.to, 'all')
})

test('celular vendo o chat fica fora dos destinos (pendência e fim de turno, também no turno vindo dele)', async () => {
  const { A, B, C, chatId, sessionId } = await group(srv, { phone: true })
  A.presence.value = 'away'
  A.eng.presence.refresh()
  B.presence.value = 'away'
  B.eng.presence.refresh()
  // o celular com o app em primeiro plano e a conversa aberta
  C!.eng.host.setActive(chatId)
  await acquainted(A, B, C!)
  await waitFor(() => seenBy(A, C!.id)?.chats[0] === chatId, 'A vê o celular no chat')
  const n = srv.pushes.length
  A.agent(approval('c-1', chatId, sessionId))
  await sleep(GRACE_MS * 2)
  A.turnEnd({ chatId, sessionId, text: 'ok' })
  // turno vindo do próprio celular (comando remoto): ainda vendo → nada
  await C!.eng.host.sendCommand(chatId, 'send', {
    sessionId,
    text: 'continue',
    attachments: [],
    skills: [],
    createdAt: Date.now()
  })
  A.agent(question('c-2', chatId, sessionId))
  A.turnEnd({ chatId, sessionId, text: 'feito' })
  await sleep(GRACE_MS * 2)
  assert.deepEqual(
    srv.pushes.slice(n).filter((p) => p.targets.includes(C!.id)),
    [],
    'nada para o celular que está vendo'
  )
  // o celular sai do chat e ninguém está ativo → avisa na hora, com ele entre os destinos
  C!.eng.host.setActive(null)
  C!.presence.value = 'away'
  C!.eng.presence.refresh()
  await waitFor(() => !seenBy(A, C!.id)?.active && !seenBy(A, C!.id)?.chats.length, 'celular saiu')
  A.agent(approval('c-3', chatId, sessionId))
  const ap = await waitFor(() => srv.pushes.slice(n).find((p) => p.kind === 'approval'), 'aviso')
  assert.deepEqual(ap.targets, [C!.id])
})

// ---------------------------------------------------------------- aviso dentro do app (§24.5)

test('aviso dentro do app: entra, sai quando a pendência some ou o aparelho cai; não aparece para o chat aberto', async () => {
  const { A, B, chatId, sessionId } = await group(srv)
  await acquainted(A, B)
  const notices = (): AttentionNoticeView[] => B.eng.presence.noticeViews()
  const lastEmitted = (): AttentionNoticeView[] | undefined =>
    (B.emitted.filter((e) => e.type === 'sync-attention').at(-1) as any)?.notices
  A.agent(approval('ia-1', chatId, sessionId))
  await waitFor(() => notices().length === 1, 'aviso de aprovação')
  assert.deepEqual(notices(), [
    {
      key: 'ia-1',
      chatId,
      kind: 'approval',
      deviceId: A.id,
      text: 'PC de casa está pedindo aprovação em “Refatorar **login**”',
      live: false
    }
  ])
  assert.deepEqual(lastEmitted(), notices(), 'a tela recebe a lista inteira')
  // resolvida no host → sai
  A.agent({ type: 'approval-resolved', id: 'ia-1' })
  await waitFor(() => notices().length === 0, 'aviso saiu')
  assert.deepEqual(lastEmitted(), [])
  // pergunta; o host cai (online:false) → sai; volta com ela pendente → volta
  A.agent(question('ia-q', chatId, sessionId))
  await waitFor(
    () => notices()[0]?.text === 'PC de casa tem uma pergunta em “Refatorar **login**”',
    'pergunta'
  )
  srv.setRefuseConnections(A.id, true)
  srv.dropDevice(A.id)
  await waitFor(() => notices().length === 0, 'host offline: aviso saiu')
  srv.setRefuseConnections(A.id, false)
  await waitFor(() => notices()[0]?.key === 'ia-q', 'host voltou com a pergunta pendente')
  // o usuário abre o chat aqui → o aviso sai e não volta ao sair do chat
  B.eng.host.setActive(chatId)
  await waitFor(() => notices().length === 0, 'chat aberto: aviso saiu')
  B.eng.host.setActive(null)
  await sleep(200)
  assert.deepEqual(notices(), [])
  // pendência nova de um chat que está aberto aqui: não vira aviso (nem depois)
  B.eng.host.setActive(chatId)
  A.agent(retry('ia-r', chatId, sessionId))
  await waitFor(
    () => seenBy(B, A.id)?.attention.some((a: any) => a.request_id === 'ia-r'),
    'B recebeu'
  )
  assert.deepEqual(notices(), [])
  B.eng.host.setActive(null)
  await sleep(200)
  assert.deepEqual(notices(), [], 'continua sem aviso')
  // janela minimizada com o chat aberto: não está à vista → aviso; restaurar → sai
  B.screen.visible = false
  B.eng.host.setActive(chatId)
  B.eng.presence.refresh()
  A.agent(approval('ia-2', chatId, sessionId))
  await waitFor(() => notices()[0]?.key === 'ia-2', 'aviso com a janela minimizada')
  B.screen.visible = true
  B.eng.presence.refresh()
  await waitFor(() => notices().length === 0, 'janela restaurada no chat: aviso saiu')
  // duas pendências do mesmo tipo no mesmo chat → um aviso (chave = a mais antiga)
  B.eng.host.setActive(null)
  A.agent(approval('ia-3', chatId, sessionId))
  A.agent(approval('ia-4', chatId, randomUUID()))
  await waitFor(
    () => seenBy(B, A.id)?.attention.some((a: any) => a.request_id === 'ia-4'),
    'B recebeu as duas'
  )
  assert.deepEqual(
    notices().map((x) => x.key),
    ['ia-3']
  )
  A.agent({ type: 'approval-resolved', id: 'ia-3' })
  await waitFor(() => notices()[0]?.key === 'ia-4', 'fica a outra')
  // logout/bloqueio: tudo some
  B.eng.stop()
  assert.deepEqual(lastEmitted(), [])
})

// ---------------------------------------------------------------- toasts (renderer, puro)

test('toasts: teto da pilha mantém os fixos; avisos de pendência entram, saem e respeitam o X', () => {
  const t = (id: number, sticky = false): { id: number; sticky: boolean } => ({ id, sticky })
  assert.deepEqual(
    capToasts([t(1, true), t(2), t(3), t(4, true), t(5)]).map((x) => x.id),
    [1, 3, 4, 5],
    'sai o mais velho que some sozinho'
  )
  assert.equal(capToasts([1, 2, 3, 4, 5, 6].map((i) => t(i, true))).length, MAX_TOASTS)
  const n = (key: string): AttentionNoticeView => ({
    key,
    chatId: 'c',
    kind: 'approval',
    deviceId: 'd',
    text: `t-${key}`,
    live: false
  })
  const shown = [{ key: 'attention:a' }, { key: 'attention:b' }, { key: 'outro' }, {}]
  const plan = attentionPlan(
    shown,
    [n('b'), n('c'), n('d')],
    new Set(['attention:d', 'attention:x'])
  )
  assert.deepEqual(plan.remove, ['attention:a'], 'saiu da lista → some (os outros toasts ficam)')
  assert.deepEqual(
    plan.add.map((x) => x.key),
    ['attention:c'],
    'novo entra; o fechado pelo X não volta; o que já está na tela não repete'
  )
  assert.deepEqual(plan.keepClosed, ['attention:d'], 'fechados que saíram da lista são esquecidos')
})
