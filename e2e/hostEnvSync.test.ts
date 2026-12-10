/* eslint-disable @typescript-eslint/no-explicit-any */
// Ambiente do host de ponta a ponta (protocolo 1.28.0, §8.6 "Ambiente do host"): o motor do sync REAL
// (src/main/sync/engine.ts + host.ts, sem Electron) em vários "dispositivos" contra o servidor FALSO
// (e2e/fakes/syncServer.ts). O host responde `host.env`, `models.list`, `fs.dirs` e `chat.root` com
// fontes falsas sobre o próprio banco; o controle remoto valida, mapeia as falhas e cai na dedução:
// - chat online com host computador: os quatro comandos, sem janela nem dedupe, no máximo 3 em voo,
//   `chat.root` grava e publica o `hostCwd` novo (chega ao controle remoto pelo registro `chat`);
//   `send` com `meta.voice` do ditado chega ao runner do host; host offline → `host-offline`;
// - host < 1.28.0 (`comando desconhecido`) e servidor < 1.28.0 (`invalid_request`): ambiente deduzido
//   pela plataforma, listas de API buscadas no controle remoto, motor/pastas `unsupported`;
// - host celular: nada vai ao host (deduzido pela plataforma `android`);
// - chat só ao vivo: os comandos vão ao host do vínculo e `chat.root` sai num anúncio novo.
// Rodar: npm run test:unit
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SCHEMA } from '../src/main/dbSchema'
import { ensureMemorySchema } from '../src/main/memory/schema'
import { ensureSearchIndex } from '../src/main/searchIndex'
import { SyncEngine } from '../src/main/sync/engine'
import type { RunnerAdapter } from '../src/main/sync/host'
import type { HostEnvSources } from '../src/main/sync/hostEnv'
import { isOutdatedHostEnv } from '../src/shared/hostEnv'
import type { AgentEvent, ModelInfo } from '../src/shared/types'
import { startFakeSyncServer, type FakeSyncServer } from './fakes/syncServer.ts'

let srv: FakeSyncServer
let oldSrv: FakeSyncServer
const PASSWORD = 'senha de criptografia do teste'
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'cc-hostenv-sync-')))
const HOME = join(TMP, 'home')
const ROOT = join(TMP, 'home', 'proj')
const NEW_ROOT = join(TMP, 'home', 'outra')
for (const d of [join(ROOT, 'src'), join(ROOT, '.git'), NEW_ROOT, join(HOME, 'docs')])
  mkdirSync(d, { recursive: true })
let emailN = 0
const engines: SyncEngine[] = []

before(async () => {
  srv = await startFakeSyncServer({ hostDropGraceMs: 400, commandTimeoutMs: 5000, liveChats: true })
  oldSrv = await startFakeSyncServer({
    hostDropGraceMs: 400,
    commandTimeoutMs: 5000,
    hostEnv: false
  })
})
after(async () => {
  for (const e of engines) e.destroy()
  await srv.close()
  await oldSrv.close()
  rmSync(TMP, { recursive: true, force: true })
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor<T>(fn: () => T | Promise<T>, what: string, ms = 8000): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`)
    await sleep(30)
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

function stubRunner(log: any[]): RunnerAdapter {
  const fail = (): never => {
    throw new Error('não usado')
  }
  return {
    busyChats: () => new Set(),
    send: async (sid, text, _a, _s, _m, extra) => {
      log.push({ sid, text, ...(extra ?? {}) })
      return { queued: false }
    },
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
    skillsFor: async () => []
  }
}

/** Fontes do host sobre o banco do "dispositivo" (as do app ficam em sync/hostEnvSources.ts). */
function hostSources(
  conn: Database.Database,
  stats: { inFlight: number; max: number; calls: number }
): HostEnvSources {
  const cfgOf = (chatId: string): any => {
    const r = conn.prepare('SELECT config_json FROM chats WHERE id = ?').get(chatId) as any
    return r ? JSON.parse(r.config_json) : null
  }
  return {
    device: () => ({
      client: 'desktop',
      platform: 'linux',
      os: 'Linux 6.1 (x64)',
      appVersion: 'test',
      protocol: '1.28.0'
    }),
    home: () => HOME,
    chatRoot(chatId) {
      const c = cfgOf(chatId)
      return c ? { cwd: c.cwd || HOME, confine: c.confineToRoot !== false } : null
    },
    shell: () => ({ name: 'bash', version: '5.2' }),
    bwrap: () => true,
    async providers() {
      stats.calls++
      stats.inFlight++
      stats.max = Math.max(stats.max, stats.inFlight)
      await sleep(60)
      stats.inFlight--
      return (conn.prepare('SELECT id, kind FROM providers').all() as any[]).map((p) =>
        p.kind === 'claude-code'
          ? { id: p.id, available: false, reason: 'O Claude Code não está instalado no PC.' }
          : { id: p.id, available: true }
      )
    },
    skills: async () => [{ name: 'pdf', description: 'PDFs', origin: 'usuário', enabled: true }],
    mcp: () => [],
    quota: () => [],
    toolSearch: () => ({ mode: 'local', reason: 'modelo sem busca nativa' }),
    contextWindow: async () => 64000,
    hasProvider: (id) => !!conn.prepare('SELECT 1 FROM providers WHERE id = ?').get(id),
    availability: async (id) => {
      const p = conn.prepare('SELECT kind FROM providers WHERE id = ?').get(id) as any
      return p?.kind === 'claude-code'
        ? { available: false, reason: 'O Claude Code não está instalado no PC.' }
        : { available: true }
    },
    listModels: async (_id, refresh) => ({
      models: [
        { id: 'host/m1', name: refresh ? 'Do host (relido)' : 'Do host', contextLength: 64000 }
      ],
      fetchedAt: 7
    }),
    applyRoot(chatId, cwd) {
      const c = cfgOf(chatId)
      conn
        .prepare('UPDATE chats SET config_json = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify({ ...c, cwd }), Date.now(), chatId)
    }
  }
}

interface Dev {
  name: string
  conn: Database.Database
  eng: SyncEngine
  log: any[]
  stats: { inFlight: number; max: number; calls: number }
}

const HERE_MODELS: ModelInfo[] = [{ id: 'aqui/m', name: 'Lista daqui' }]

function device(
  name: string,
  opts: { platform?: string; hostEnv?: boolean; server?: FakeSyncServer } = {}
): Dev {
  const conn = newDb()
  const log: any[] = []
  const stats = { inFlight: 0, max: 0, calls: 0 }
  const listeners = new Set<(e: AgentEvent) => void>()
  const secrets = new Map<string, string>()
  const eng = new SyncEngine({
    conn,
    emit: (e) => {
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
    platform: opts.platform ?? 'linux',
    runner: stubRunner(log),
    ...(opts.hostEnv === false ? {} : { hostEnv: hostSources(conn, stats) }),
    localModels: async () => HERE_MODELS,
    envUrl: (opts.server ?? srv).url,
    timing: {
      pollMs: 40,
      pushDebounceMs: 20,
      retryMs: 150,
      ws: { backoffBaseMs: 80, backoffMaxMs: 400, pingMs: 2000, pongTimeoutMs: 2000 }
    },
    log: process.env.SYNC_DEBUG ? (...a: unknown[]) => console.log(`[${name}]`, ...a) : () => {}
  })
  eng.live.limits = { ...eng.live.limits, recDebounceMs: 20, announceMinIntervalMs: 60 }
  engines.push(eng)
  return { name, conn, eng, log, stats }
}

async function account(server: FakeSyncServer = srv): Promise<string> {
  const email = `hostenv${++emailN}-${Date.now()}@teste.dev`
  await server.createAccount({ email, password: PASSWORD })
  return email
}

async function login(d: Dev, email: string, server: FakeSyncServer = srv): Promise<void> {
  await d.eng.init()
  await d.eng.requestCode(email)
  await d.eng.verifyCode(email, server.lastCode(email)!)
  await d.eng.unlock(PASSWORD, true)
  await waitFor(
    () =>
      d.eng.phase() === 'ready' &&
      d.eng.status().connection === 'online' &&
      d.eng.pendingCount() === 0,
    `${d.name} online`
  )
}

function addProvider(conn: Database.Database, kind: string, name: string): string {
  const id = randomUUID()
  conn
    .prepare(
      'INSERT INTO providers (id, name, base_url, kind, api_key, headers_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .run(
      id,
      name,
      kind === 'claude-code' ? 'claude-code://local' : 'https://openrouter.ai/api/v1',
      kind,
      kind === 'claude-code' ? '' : 'sk-1',
      '{}',
      Date.now()
    )
  return id
}

function addChat(
  conn: Database.Database,
  title: string,
  storage: 'live' | null = null
): { chatId: string; sessionId: string } {
  const chatId = randomUUID()
  const sessionId = randomUUID()
  conn
    .prepare(
      'INSERT INTO chats (id, title, config_json, main_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(
      chatId,
      title,
      JSON.stringify({ model: 'fake/m', providerId: '', cwd: ROOT, enabledTools: ['shell'] }),
      sessionId,
      1,
      Date.now()
    )
  conn
    .prepare(
      `INSERT INTO sessions (id, chat_id, parent_session_id, parent_tool_call_id, depth, model, title, task, status, created_at)
       VALUES (?, ?, NULL, NULL, 0, 'fake/m', 'Principal', NULL, 'idle', 1)`
    )
    .run(sessionId, chatId)
  conn
    .prepare(
      'INSERT INTO messages (id, session_id, seq, message_json, meta_json, created_at) VALUES (?, ?, 1, ?, ?, ?)'
    )
    .run(randomUUID(), sessionId, JSON.stringify({ role: 'user', content: 'oi' }), '{}', Date.now())
  if (storage) conn.prepare('UPDATE chats SET storage = ? WHERE id = ?').run(storage, chatId)
  return { chatId, sessionId }
}

/** Um chat online hospedado por `host`, com `remote` como controle remoto. */
async function onlinePair(
  hostOpts: Parameters<typeof device>[1] = {},
  server: FakeSyncServer = srv
): Promise<{ A: Dev; B: Dev; chatId: string; sessionId: string; or: string; cc: string }> {
  const email = await account(server)
  const A = device(`PC ${emailN}`, { ...hostOpts, server })
  const or = addProvider(A.conn, 'openrouter', 'OpenRouter')
  const cc = addProvider(A.conn, 'claude-code', 'Claude Code')
  const { chatId, sessionId } = addChat(A.conn, 'Projeto')
  await login(A, email, server)
  await waitFor(() => A.eng.chatInfo(chatId).host?.self, 'A virou host')
  const B = device(`Notebook ${emailN}`, { server })
  await login(B, email, server)
  await waitFor(() => B.eng.host.mode(chatId) === 'remote', 'B é controle remoto')
  await waitFor(
    () => (B.conn.prepare('SELECT COUNT(*) AS n FROM providers').get() as any).n === 2,
    'provedores em B'
  )
  return { A, B, chatId, sessionId, or, cc }
}

test('chat online, host computador: host.env / models.list / fs.dirs / chat.root, sem janela nem dedupe', async () => {
  const { A, B, chatId, sessionId, or, cc } = await onlinePair()
  // a plataforma do host não é mais descartada (ChatHostInfo.host.platform)
  assert.equal(B.eng.chatInfo(chatId).host?.platform, 'linux')
  const seen = (A.conn.prepare('SELECT COUNT(*) AS n FROM sync_commands_seen').get() as any).n

  const env = await B.eng.host.hostEnv(chatId)
  assert.ok(env.ok, JSON.stringify(env))
  if (!env.ok) return
  assert.equal(env.source, 'host')
  assert.equal(isOutdatedHostEnv(env), false)
  assert.deepEqual(env.root, { cwd: ROOT, confine: true })
  assert.equal(env.home, HOME)
  assert.equal(env.bwrap, true)
  assert.equal(env.contextWindow, 64000)
  assert.deepEqual(env.toolSearch, { mode: 'local', reason: 'modelo sem busca nativa' })
  assert.deepEqual(
    env.providers.find((p) => p.id === cc),
    { id: cc, available: false, reason: 'O Claude Code não está instalado no PC.' }
  )
  assert.deepEqual(
    env.providers.find((p) => p.id === or),
    { id: or, available: true }
  )

  const ml = await B.eng.host.hostModels(chatId, or)
  assert.ok(
    ml.ok && ml.models[0].id === 'host/m1' && ml.models[0].name === 'Do host',
    JSON.stringify(ml)
  )
  const fresh = await B.eng.host.hostModels(chatId, or, true)
  assert.ok(fresh.ok && fresh.models[0].name === 'Do host (relido)')
  const un = await B.eng.host.hostModels(chatId, cc)
  assert.ok(!un.ok && un.reason === 'error' && /não está instalado no PC/.test(un.message))
  const miss = await B.eng.host.hostModels(chatId, 'nao-existe')
  assert.ok(!miss.ok && miss.reason === 'missing')

  const dirs = await B.eng.host.hostDirs(chatId, '')
  assert.ok(dirs.ok, JSON.stringify(dirs))
  if (!dirs.ok) return
  assert.equal(dirs.dir, ROOT)
  assert.equal(dirs.parent, HOME)
  assert.deepEqual(dirs.entries, [{ name: '.git', hidden: true }, { name: 'src' }])
  const home = await B.eng.host.hostDirs(chatId, '~')
  assert.ok(
    home.ok && home.dir === HOME && home.entries.map((e) => e.name).join() === 'docs,outra,proj'
  )
  const rel = await B.eng.host.hostDirs(chatId, 'relativo')
  assert.ok(!rel.ok && rel.reason === 'error' && /absoluto/.test(rel.message))
  const gone = await B.eng.host.hostDirs(chatId, join(HOME, 'sumiu'))
  assert.ok(!gone.ok && gone.reason === 'missing')

  // chat.root: grava no host e publica o hostCwd novo (registro `chat` → controle remoto)
  const set = await B.eng.host.hostSetRoot(chatId, NEW_ROOT)
  assert.deepEqual(set, { ok: true, cwd: NEW_ROOT })
  const cfgA = JSON.parse(
    (A.conn.prepare('SELECT config_json FROM chats WHERE id = ?').get(chatId) as any).config_json
  )
  assert.equal(cfgA.cwd, NEW_ROOT)
  assert.equal(JSON.parse(A.eng.chatRow(chatId).host_cwd!).path, NEW_ROOT)
  await waitFor(() => B.eng.chatInfo(chatId).hostCwd?.path === NEW_ROOT, 'hostCwd novo em B')
  const bad = await B.eng.host.hostSetRoot(chatId, join(HOME, 'sumiu'))
  assert.ok(!bad.ok && bad.reason === 'missing')
  const again = await B.eng.host.hostEnv(chatId)
  assert.ok(again.ok && again.root?.cwd === NEW_ROOT)

  // nenhum dos quatro entra no dedupe nem abre janela
  assert.equal(
    (A.conn.prepare('SELECT COUNT(*) AS n FROM sync_commands_seen').get() as any).n,
    seen
  )
  assert.equal(A.eng.host.windowOpen(chatId), false)

  // no máximo 3 em voo no controle remoto
  A.stats.max = 0
  const many = await Promise.all(Array.from({ length: 7 }, () => B.eng.host.hostEnv(chatId)))
  assert.ok(many.every((r) => r.ok))
  assert.ok(A.stats.max <= 3 && A.stats.max >= 2, `em voo: ${A.stats.max}`)

  // ditado num chat remoto: `meta.voice` chega ao runner do host (com o arquivo selecionado)
  const r = await B.eng.host.sendCommand(chatId, 'send', {
    sessionId,
    text: 'falado',
    attachments: [],
    skills: [],
    createdAt: Date.now(),
    meta: {
      openFile: { path: 'src/a.ts' },
      voice: { source: 'dictation', durationMs: 2100, sttModel: 'whisper-1' }
    }
  })
  assert.equal(r.status, 'accepted')
  const call = { source: 'call' }
  await B.eng.host.sendCommand(chatId, 'send', {
    sessionId,
    text: 'marca inválida',
    attachments: [],
    skills: [],
    createdAt: Date.now(),
    meta: { voice: call }
  })
  assert.deepEqual(A.log, [
    {
      sid: sessionId,
      text: 'falado',
      openFile: { path: 'src/a.ts' },
      voice: { source: 'dictation', durationMs: 2100, sttModel: 'whisper-1' }
    },
    { sid: sessionId, text: 'marca inválida' }
  ])

  // host offline → falha `host-offline` sem ir à rede
  srv.setRefuseConnections(A.eng.deviceId, true)
  srv.dropDevice(A.eng.deviceId)
  await waitFor(() => B.eng.host.mode(chatId) === 'host-offline', 'B vê o host offline')
  const off = await B.eng.host.hostEnv(chatId)
  assert.ok(!off.ok && off.reason === 'host-offline' && off.deviceName === A.name)
  const offM = await B.eng.host.hostModels(chatId, or)
  assert.ok(!offM.ok && offM.reason === 'host-offline')
  srv.setRefuseConnections(A.eng.deviceId, false)
  A.eng.destroy()
  B.eng.destroy()
})

test('host < 1.28.0 (comando desconhecido): ambiente deduzido, listas de API daqui, motor e pastas sem suporte', async () => {
  const { A, B, chatId, or, cc } = await onlinePair({ hostEnv: false })
  const env = await B.eng.host.hostEnv(chatId)
  assert.ok(env.ok && env.source === 'inferred' && isOutdatedHostEnv(env), JSON.stringify(env))
  if (!env.ok) return
  assert.equal(env.device.platform, 'linux')
  assert.ok(
    env.providers.every((p) => p.available),
    'computador antigo: não se sabe → disponíveis'
  )
  const api = await B.eng.host.hostModels(chatId, or)
  assert.deepEqual(api, {
    ok: true,
    providerId: or,
    fetchedAt: (api as any).fetchedAt,
    truncated: false,
    models: HERE_MODELS
  })
  const engine = await B.eng.host.hostModels(chatId, cc)
  assert.ok(!engine.ok && engine.reason === 'unsupported' && /atualize o app/.test(engine.message))
  const dirs = await B.eng.host.hostDirs(chatId, '')
  assert.ok(!dirs.ok && dirs.reason === 'unsupported')
  const root = await B.eng.host.hostSetRoot(chatId, NEW_ROOT)
  assert.ok(!root.ok && root.reason === 'unsupported')
  A.eng.destroy()
  B.eng.destroy()
})

test('servidor < 1.28.0 (invalid_request): o controle remoto trata como host antigo', async () => {
  const { A, B, chatId, or } = await onlinePair({}, oldSrv)
  const env = await B.eng.host.hostEnv(chatId)
  assert.ok(env.ok && env.source === 'inferred' && isOutdatedHostEnv(env))
  const api = await B.eng.host.hostModels(chatId, or)
  assert.ok(api.ok && api.models[0].id === 'aqui/m')
  assert.equal(A.stats.calls, 0, 'nada chegou ao host')
  A.eng.destroy()
  B.eng.destroy()
})

test('host celular: deduzido pela plataforma, sem mandar comando', async () => {
  const { A, B, chatId, or, cc } = await onlinePair({ platform: 'android' })
  assert.equal(B.eng.chatInfo(chatId).host?.platform, 'android')
  const env = await B.eng.host.hostEnv(chatId)
  assert.ok(env.ok, JSON.stringify(env))
  if (!env.ok) return
  assert.equal(env.source, 'inferred')
  assert.equal(env.device.client, 'mobile')
  assert.equal(env.root, null)
  assert.equal(isOutdatedHostEnv(env), false)
  assert.deepEqual(
    env.providers.map((p) => [p.id, p.available]),
    [
      [or, true],
      [cc, false]
    ]
  )
  const api = await B.eng.host.hostModels(chatId, or)
  assert.ok(api.ok && api.models[0].id === 'aqui/m')
  const engine = await B.eng.host.hostModels(chatId, cc)
  assert.ok(!engine.ok && engine.reason === 'unsupported' && /celular/.test(engine.message))
  const dirs = await B.eng.host.hostDirs(chatId, '')
  assert.ok(!dirs.ok && dirs.reason === 'unsupported' && /celular/.test(dirs.message))
  assert.equal(A.stats.calls, 0, 'nada foi ao celular')
  A.eng.destroy()
  B.eng.destroy()
})

test('chat só ao vivo: os comandos vão ao host do vínculo; chat.root sai num anúncio novo', async () => {
  const email = await account()
  const A = device('PC ao vivo')
  const { chatId } = addChat(A.conn, 'Ao vivo', 'live')
  await login(A, email)
  const B = device('Notebook ao vivo')
  await login(B, email)
  const view = await waitFor(
    () => B.eng.liveViewer.views().find((v) => v.chatId === chatId),
    'B vê o chat ao vivo'
  )
  assert.equal(view.hostCwd, ROOT)
  assert.equal(B.eng.chatInfo(chatId).host?.platform, 'linux')
  const env = await B.eng.host.hostEnv(chatId)
  assert.ok(env.ok && env.source === 'host' && env.root?.cwd === ROOT, JSON.stringify(env))
  const dirs = await B.eng.host.hostDirs(chatId, '~')
  assert.ok(dirs.ok && dirs.dir === HOME)
  const set = await B.eng.host.hostSetRoot(chatId, NEW_ROOT)
  assert.deepEqual(set, { ok: true, cwd: NEW_ROOT })
  await waitFor(
    () => B.eng.liveViewer.views().find((v) => v.chatId === chatId)?.hostCwd === NEW_ROOT,
    'anúncio com a raiz nova'
  )
  assert.equal(B.eng.chatInfo(chatId).hostCwd?.path, NEW_ROOT)
  A.eng.destroy()
  B.eng.destroy()
})
