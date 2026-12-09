/* eslint-disable @typescript-eslint/no-explicit-any */
// Mensagens entre chats de DISPOSITIVOS DIFERENTES (protocolo 1.26.0, docs/SYNC_PROTOCOL.md §8.6
// "Destinos entre dispositivos"): o runner REAL (list_chats / send_to_chat, banco e HOME temporários,
// módulo `electron` trocado por um stub, provedor falso em 127.0.0.1 — nenhuma chave real) ligado ao
// motor do sync REAL deste "computador" (SyncEngine sobre o mesmo banco) contra o servidor de sync
// FALSO, com outros dois dispositivos na mesma conta: "PC de casa" (executa chats só ao vivo e um chat
// online) e "Celular" (executa um chat online; a recusa em segundo plano é simulada pelo runner dele).
// Cobre: lista com as duas seções e a nota; chat só ao vivo de outro PC resolvido por prefixo e o `send`
// saindo com o meta `inter-chat` (e o `epoch` ao vivo conferido); online em outro PC e no celular;
// `wait_for_reply` remoto → envia sem esperar; host offline/em tolerância fora da lista e o envio
// falhando; a dica "se precisar responder" só quando o destino tem send_to_chat e a origem é
// alcançável; dispositivo sem login. Rodar: npm run test:unit
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'

const TMP = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-interdev-'))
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

import { SCHEMA } from '../src/main/dbSchema.ts'
import { ensureMemorySchema } from '../src/main/memory/schema.ts'
import { ensureSearchIndex } from '../src/main/searchIndex.ts'
import { SyncEngine } from '../src/main/sync/engine.ts'
import type { RunnerAdapter } from '../src/main/sync/host.ts'
import { createInterChatSync } from '../src/main/sync/interChat.ts'
import { setInterChatSync } from '../src/main/agent/interChatSync.ts'
import { REMOTE_CHATS_NOTE, interChatRates } from '../src/shared/interChat.ts'

// a janela por par de chats (1.27.0) é do processo: cada teste começa sem mensagens recentes
beforeEach(() => interChatRates.clear())
import { startFakeSyncServer, type FakeSyncServer } from './fakes/syncServer.ts'

const MODEL = 'fake/agent'
const PASSWORD = 'senha de criptografia do teste'
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor<T>(
  fn: () => T | null | undefined | false,
  what = 'condição',
  ms = 10_000
): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v as T
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`)
    await sleep(25)
  }
}

// ---------------- provedor falso ----------------
// "CALL <n> {json}" → chama a tool {name, args} com o id call_<n>; depois do resultado → "FIM";
// o resto (a mensagem entre chats que chega a um chat daqui) → "OK".
let provider: Server
let baseUrl = ''
const textOf = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => p.text ?? '').join('') : ''
const chunk = (model: string, delta: any, finish?: string): string =>
  `data: ${JSON.stringify({ id: 'f', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }], ...(finish ? { usage: { prompt_tokens: 50, completion_tokens: 5 } } : {}) })}\n\n`
async function readBody(req: IncomingMessage): Promise<string> {
  let d = ''
  for await (const c of req) d += c
  return d
}

before(async () => {
  provider = createServer((req, res) => {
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
      const m = /^CALL (\d+) (\{.*\})$/s.exec(textOf(lastUser?.content).trim())
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (last?.role !== 'tool' && m) {
        const call = JSON.parse(m[2])
        res.write(
          chunk(body.model, {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `call_${m[1]}`,
                type: 'function',
                function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) }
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
  await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r))
  baseUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`
})

// ---------------- módulos reais ----------------
type Mods = {
  runner: typeof import('../src/main/agent/runner.ts')
  repo: typeof import('../src/main/repo.ts')
  events: typeof import('../src/main/events.ts')
  db: typeof import('../src/main/db.ts')
}
let m: Mods
async function load(): Promise<Mods> {
  if (m) return m
  m = {
    runner: await import('../src/main/agent/runner.ts'),
    repo: await import('../src/main/repo.ts'),
    events: await import('../src/main/events.ts'),
    db: await import('../src/main/db.ts')
  }
  return m
}

// ---------------- dispositivos de sync ----------------
let srv: FakeSyncServer
const engines: SyncEngine[] = []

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

interface Sent {
  sid: string
  text: string
  meta: any
}
interface Dev {
  eng: SyncEngine
  conn: Database.Database
  sent: Sent[]
  /** Próximo `send` entra na fila (o chat está ocupado). */
  queueNext: boolean
  /** Recusa os próximos `send` com este texto (o celular em segundo plano). */
  refuse: string | null
}

function device(name: string, opts: { conn?: Database.Database; runner?: boolean } = {}): Dev {
  const conn = opts.conn ?? newDb()
  const secrets = new Map<string, string>()
  const fail = (): never => {
    throw new Error('não usado')
  }
  const dev = { sent: [] as Sent[], queueNext: false, refuse: null as string | null }
  const runner: RunnerAdapter = {
    busyChats: () => new Set(),
    send: async (sid, text, _atts, _sk, meta) => {
      if (dev.refuse) throw new Error(dev.refuse)
      dev.sent.push({ sid, text, meta })
      const queued = dev.queueNext
      dev.queueNext = false
      return { queued }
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
    skillsFor: async () => [],
    updateChat: () => {}
  }
  const listeners = new Set<(e: any) => void>()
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
    platform: 'linux',
    runner,
    envUrl: srv.url,
    timing: {
      pollMs: 40,
      pushDebounceMs: 20,
      retryMs: 150,
      ws: { backoffBaseMs: 80, backoffMaxMs: 400, pingMs: 2000, pongTimeoutMs: 2000 }
    },
    log: () => {}
  })
  eng.live.limits = { ...eng.live.limits, recDebounceMs: 20, announceMinIntervalMs: 60 }
  engines.push(eng)
  return Object.assign(dev, { eng, conn }) as Dev
}

async function login(d: Dev, email: string): Promise<void> {
  await d.eng.init()
  await d.eng.requestCode(email)
  await d.eng.verifyCode(email, srv.lastCode(email)!)
  await d.eng.unlock(PASSWORD, true)
  // conta que já tem dados + chats locais: o primeiro login pede o merge (aqui: os locais valem)
  if (d.eng.phase() === 'merge') await d.eng.resolveMerge('local')
  await waitFor(
    () => d.eng.phase() === 'ready' && d.eng.status().connection === 'online',
    `${d.eng.deviceName} online`
  )
}

/** Chat num banco de "outro dispositivo": só ao vivo (`storage: 'live'`) ou online (null). */
function addChat(
  conn: Database.Database,
  title: string,
  storage: 'live' | null,
  tools: string[]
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
      JSON.stringify({
        model: 'fake/m',
        providerId: '',
        cwd: '/tmp/host-root',
        enabledTools: tools
      }),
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

// ---------------- o mundo: este computador (S), o PC de casa (A) e o celular (P) ----------------
let S: Dev
let A: Dev
let P: Dev
let live1: { chatId: string; sessionId: string } // PC de casa · só ao vivo · com send_to_chat
let live2: { chatId: string; sessionId: string } // PC de casa · só ao vivo · SEM send_to_chat
let onlineA: { chatId: string; sessionId: string } // PC de casa · online
let onlineP: { chatId: string; sessionId: string } // Celular · online
let me: { chatId: string; mainSessionId: string } // o chat do agente que fala (neste computador)
let local1: string // outro chat deste computador, com send_to_chat
let local2: string // outro chat deste computador, sem send_to_chat
let providerId = ''
let callN = 0

before(async () => {
  srv = await startFakeSyncServer({ hostDropGraceMs: 600, commandTimeoutMs: 8000, liveChats: true })
  const { repo } = await load()
  const email = `interdev-${Date.now()}@teste.dev`
  await srv.createAccount({ email, password: PASSWORD })
  // PC de casa e celular entram primeiro (com os chats) → viram host por replay / anunciam
  A = device('PC de casa')
  live1 = addChat(A.conn, 'Build do site', 'live', ['send_to_chat'])
  live2 = addChat(A.conn, 'Rascunho sem tools', 'live', [])
  onlineA = addChat(A.conn, 'Relatório mensal', null, ['send_to_chat'])
  await login(A, email)
  P = device('Celular')
  onlineP = addChat(P.conn, 'Projeto no celular', null, ['send_to_chat'])
  await login(P, email)
  await waitFor(() => P.eng.chatInfo(onlineP.chatId).host?.self, 'o celular virou host')
  await waitFor(() => A.eng.chatInfo(onlineA.chatId).host?.self, 'o PC de casa virou host')
  // este computador: runner REAL + motor do sync REAL sobre o MESMO banco, e a ponte instalada como no app
  S = device('Este PC', { conn: m.db.getDb() })
  await login(S, email)
  setInterChatSync(createInterChatSync(() => S.eng))
  providerId = repo.providersRepo.create({
    name: 'Falso',
    baseUrl,
    apiKey: 'k',
    headers: {}
  } as any).id
  const mk = (title: string, tools: string[]): { chatId: string; mainSessionId: string } => {
    const { chat } = repo.chatsRepo.create({
      config: { providerId, model: MODEL, cwd: TMP, enabledTools: tools as any }
    })
    repo.chatsRepo.update(chat.id, { title })
    return { chatId: chat.id, mainSessionId: chat.mainSessionId }
  }
  me = mk('Agente do carro', ['list_chats', 'send_to_chat'])
  local1 = mk('Conversa local com tools', ['send_to_chat']).chatId
  local2 = mk('Conversa local sem tools', []).chatId
  // os chats online daqui chegam ao servidor (a origem do `send` é alcançável)
  await waitFor(() => S.eng.record('chat', me.chatId)?.base, 'o chat do agente subiu')
  await waitFor(
    () => S.eng.liveViewer.views().filter((v) => v.host.name === 'PC de casa').length >= 2,
    'S vê os chats ao vivo do PC de casa'
  )
  await waitFor(() => S.eng.host.mode(onlineP.chatId) === 'remote', 'S vê o chat do celular')
  await waitFor(() => S.eng.host.mode(onlineA.chatId) === 'remote', 'S vê o chat online do PC')
})

after(async () => {
  setInterChatSync(null)
  for (const e of engines) e.destroy()
  if (m) {
    for (const sid of m.runner.runningSessions()) await m.runner.stop(sid).catch(() => {})
    m.db.closeDb()
  }
  provider?.close()
  await srv?.close()
  rmSync(TMP, { recursive: true, force: true })
})

/** O agente de `me` chama a tool pelo runner de verdade e devolve o resultado dela. */
async function callTool(
  name: string,
  args: Record<string, unknown>,
  from = me
): Promise<{ text: string; status: string; ms: number }> {
  const { runner, repo } = await load()
  const n = ++callN
  const t0 = Date.now()
  void runner.send(from.mainSessionId, `CALL ${n} ${JSON.stringify({ name, args })}`)
  const msg = await waitFor(
    () =>
      !runner.isRunning(from.mainSessionId) &&
      repo.messagesRepo
        .path(from.mainSessionId)
        .find((x) => x.message.role === 'tool' && (x.message as any).tool_call_id === `call_${n}`),
    `resultado de ${name}`,
    20_000
  )
  return {
    text: textOf((msg.message as any).content),
    status: msg.meta.toolStatus ?? '',
    ms: Date.now() - t0
  }
}

const HEADER = (id: string): RegExp =>
  new RegExp(`^\\[Mensagem do chat "Agente do carro" \\(id ${id}\\)`)

// ============================================================================================

test('list_chats: seção deste dispositivo + "Rodam em outros dispositivos" (ao vivo, online no PC e no celular), nota e última linha', async () => {
  const r = await callTool('list_chats', {})
  assert.equal(r.status, 'ok')
  const t = r.text
  const [aqui, outros] = t.split('[Rodam em outros dispositivos')
  assert.ok(outros, t)
  // seção 1: os deste computador (como hoje), sem os que rodam lá fora
  assert.match(aqui, /^\[3 chats deste dispositivo; mostrando 3\]/)
  assert.match(aqui, new RegExp(`${me.chatId} \\(este chat\\) · "Agente do carro"`))
  assert.match(aqui, /"Conversa local com tools"/)
  assert.doesNotMatch(aqui, /Build do site|Projeto no celular|Relatório mensal/)
  // seção 2: o título, a nota ANTES das linhas e o nome do dispositivo em cada uma
  assert.ok(outros.startsWith(` — 4 chats; mostrando 4]\n${REMOTE_CHATS_NOTE}\n`), outros)
  assert.match(REMOTE_CHATS_NOTE, /^Estes rodam em outros dispositivos: sem wait_for_reply/)
  assert.match(REMOTE_CHATS_NOTE, /read_history só lê os que também ficam salvos aqui/)
  assert.match(
    outros,
    new RegExp(
      `^${live1.chatId} · "Build do site" · fake/m · ocioso · atualizado .* · em PC de casa$`,
      'm'
    )
  )
  assert.match(
    outros,
    new RegExp(`^${live2.chatId} · "Rascunho sem tools" .* · em PC de casa$`, 'm')
  )
  assert.match(
    outros,
    new RegExp(`^${onlineA.chatId} · "Relatório mensal" .* · em PC de casa$`, 'm')
  )
  assert.match(
    outros,
    new RegExp(`^${onlineP.chatId} · "Projeto no celular" .* · em Celular$`, 'm')
  )
  // sempre no fim
  assert.ok(
    t.endsWith(
      '[Um chat que te mandou mensagem e não aparece aqui provavelmente foi apagado ou está num dispositivo offline: a resposta não chega.]'
    ),
    t.slice(-200)
  )
})

test('list_chats: a busca por título vale nas duas seções (e a nota final continua)', async () => {
  const live = await callTool('list_chats', { query: 'build' })
  assert.doesNotMatch(live.text, /deste dispositivo/, 'nada daqui casa: só a seção 2')
  assert.match(
    live.text,
    /^\[Rodam em outros dispositivos — 1 chat com "build"; mostrando 1\]\nEstes rodam/
  )
  assert.match(live.text, /Build do site/)
  const both = await callTool('list_chats', { query: 'conversa' })
  assert.match(both.text, /^\[2 chats deste dispositivo com "conversa"; mostrando 2\]/)
  assert.doesNotMatch(both.text, /Rodam em outros/, 'nenhum remoto casa: sem a seção')
  const cel = await callTool('list_chats', { query: 'celular' })
  assert.match(cel.text, /"Projeto no celular" .* · em Celular/)
  const none = await callTool('list_chats', { query: 'zzzz-nada' })
  assert.match(none.text, /^\[nenhum chat de 7 tem "zzzz-nada" no título\]/)
  assert.match(none.text, /a resposta não chega\.\]$/)
})

test('send_to_chat: chat só ao vivo de outro PC — prefixo do id, meta inter-chat, texto com cabeçalho + dica e o epoch ao vivo conferido', async () => {
  const before = A.sent.length
  const r = await callTool('send_to_chat', {
    chat_id: live1.chatId.slice(0, 8),
    message: 'como está o build?'
  })
  assert.equal(r.status, 'ok', r.text)
  assert.equal(A.sent.length, before + 1)
  const got = A.sent.at(-1)!
  assert.equal(got.sid, live1.sessionId, 'a sessão principal vem do host (history.list chat)')
  assert.deepEqual(got.meta, {
    kind: 'inter-chat',
    fromChatId: me.chatId,
    fromSessionId: me.mainSessionId,
    fromChatTitle: 'Agente do carro',
    interChatHops: 1
  })
  // o destino tem send_to_chat e a origem está no servidor: a dica de resposta
  assert.equal(
    got.text,
    `[Mensagem do chat "Agente do carro" (id ${me.chatId}) — se precisar responder, use send_to_chat com chat_id "${me.chatId}"]\ncomo está o build?`
  )
  assert.match(
    r.text,
    /entregue ao chat "Build do site" \(id .*\), que roda em outro dispositivo \(PC de casa\): iniciou um turno lá\./
  )
  assert.match(r.text, /Não há espera pela resposta de chats de outros dispositivos/)
  assert.match(r.text, /a resposta chega como mensagem e te acorda\. Não reenvie\./)
  // o epoch do resultado do host é o do anúncio (mesmo valor nos dois lados)
  const peek = await S.eng.liveViewer.peekChat(live1.chatId)
  assert.equal(peek.epoch, A.eng.live.epochOf(live1.chatId))
  assert.equal(peek.epoch, S.eng.liveViewer.entry(live1.chatId)!.epoch)
  assert.equal(peek.mainSessionId, live1.sessionId)
  // anúncio velho (o host reiniciou no meio): falha em vez de mandar
  const entry = S.eng.liveViewer.entry(live1.chatId)!
  const real = entry.epoch
  entry.epoch = real - 1
  try {
    await assert.rejects(S.eng.liveViewer.peekChat(live1.chatId), /reiniciado em PC de casa/)
    const r2 = await callTool('send_to_chat', { chat_id: live1.chatId, message: 'x' })
    assert.equal(r2.status, 'error')
    assert.match(
      r2.text,
      /não foi possível entregar ao chat "Build do site".*\(roda em PC de casa\).*reiniciado.*NÃO foi enviada/s
    )
  } finally {
    entry.epoch = real
  }
  assert.equal(A.sent.length, before + 1, 'nada saiu com o epoch velho')
})

test('send_to_chat: destino ao vivo sem send_to_chat → mensagem sem a dica de resposta, e o resultado avisa que a resposta não volta', async () => {
  const r = await callTool('send_to_chat', { chat_id: live2.chatId, message: 'ping' })
  assert.equal(r.status, 'ok', r.text)
  const got = A.sent.at(-1)!
  assert.equal(got.sid, live2.sessionId)
  assert.equal(got.text, `[Mensagem do chat "Agente do carro" (id ${me.chatId})]\nping`)
  assert.match(r.text, /sem send_to_chat, ou este chat não é alcançável a partir dele/)
  assert.doesNotMatch(r.text, /te acorda/)
})

test('send_to_chat: wait_for_reply para destino remoto NUNCA espera — a mensagem vai, o cabeçalho avisa o agente de lá e o resultado explica (sem tom de erro)', async () => {
  A.queueNext = true // o chat de lá está ocupado → entra na fila
  const r = await callTool('send_to_chat', {
    chat_id: live1.chatId,
    message: 'preciso do status agora',
    wait_for_reply: true,
    timeout_s: 3000
  })
  assert.equal(r.status, 'ok', r.text)
  assert.ok(r.ms < 8000, `não esperou o turno (${r.ms} ms)`)
  const got = A.sent.at(-1)!
  assert.equal(
    got.text,
    `[Mensagem do chat "Agente do carro" (id ${me.chatId}) — o remetente queria aguardar a sua resposta, mas roda em outro dispositivo: se for possível e necessário, responda a ele com send_to_chat chat_id "${me.chatId}"]\npreciso do status agora`
  )
  assert.match(
    r.text,
    /^Mensagem enfileirada no chat "Build do site".*ele está ocupado e a recebe no próximo passo dele\./
  )
  assert.match(
    r.text,
    /wait_for_reply só vale para chats deste dispositivo \(a rede pode oscilar\), então não aguardei/
  )
  assert.doesNotMatch(r.text, /^Erro|NÃO foi enviada/)
  // chat online em outro PC: o mesmo
  const on = await callTool('send_to_chat', {
    chat_id: onlineA.chatId,
    message: 'e o relatório?',
    wait_for_reply: true
  })
  assert.equal(on.status, 'ok', on.text)
  assert.match(on.text, /que roda em outro dispositivo \(PC de casa\)/)
  assert.match(A.sent.at(-1)!.text, /o remetente queria aguardar a sua resposta/)
})

test('send_to_chat: chat online executado no celular recebe a mensagem; celular em segundo plano recusa com o motivo (erro da tool)', async () => {
  const r = await callTool('send_to_chat', {
    chat_id: onlineP.chatId.slice(0, 6),
    message: 'novidades do projeto?'
  })
  assert.equal(r.status, 'ok', r.text)
  const got = P.sent.at(-1)!
  assert.equal(got.sid, onlineP.sessionId)
  assert.equal(got.meta.kind, 'inter-chat')
  assert.equal(got.meta.fromChatId, me.chatId)
  assert.match(got.text, HEADER(me.chatId))
  assert.match(got.text, /se precisar responder, use send_to_chat/)
  assert.match(r.text, /que roda em outro dispositivo \(Celular\): iniciou um turno lá\./)
  const n = P.sent.length
  P.refuse = 'O ClearChat está em segundo plano no celular: abra o app para receber mensagens.'
  try {
    const bad = await callTool('send_to_chat', { chat_id: onlineP.chatId, message: 'oi?' })
    assert.equal(bad.status, 'error')
    assert.match(
      bad.text,
      /^Erro: não foi possível entregar ao chat "Projeto no celular".*\(roda em Celular\): O ClearChat está em segundo plano no celular.*A mensagem NÃO foi enviada\./
    )
  } finally {
    P.refuse = null
  }
  assert.equal(P.sent.length, n)
})

test('janela por par (1.27.0): o 4º envio seguido ao mesmo chat é recusado com o tempo de espera; outro chat segue livre; a recebida conta', async () => {
  const { runner, repo } = await load()
  for (const m of ['um', 'dois', 'três']) {
    const r = await callTool('send_to_chat', { chat_id: live1.chatId, message: m })
    assert.equal(r.status, 'ok', r.text)
  }
  const n = A.sent.length
  const r4 = await callTool('send_to_chat', { chat_id: live1.chatId, message: 'quatro' })
  assert.equal(r4.status, 'error')
  assert.match(
    r4.text,
    new RegExp(`no máximo 3 a cada 60 s entre este chat e "Build do site" \\(id ${live1.chatId}\\)`)
  )
  assert.match(r4.text, /A próxima pode ir em (5\d|60) s/)
  assert.match(r4.text, /NÃO foi enviada/)
  assert.equal(A.sent.length, n, 'nada saiu')
  // outro destino continua livre
  const other = await callTool('send_to_chat', { chat_id: live2.chatId, message: 'oi' })
  assert.equal(other.status, 'ok', other.text)
  // recebida (send remoto executado aqui) conta para o par remetente ↔ destino
  const target = repo.chatsRepo.create({
    config: { providerId, model: MODEL, cwd: TMP, enabledTools: [] as any }
  }).chat
  runner.deliverInterChat(target.mainSessionId, '[Mensagem do chat "X" (id rx-1)]\nolá', {
    kind: 'inter-chat',
    fromChatId: 'rx-1',
    fromChatTitle: 'X',
    interChatHops: 1
  })
  assert.equal(interChatRates.check('rx-1', target.id).recent.length, 1)
  await waitFor(() => !runner.isRunning(target.mainSessionId), 'turno da recebida', 20_000)
})

test('"Pode responder?": a origem alcançável (online com registro no servidor) leva a dica; não alcançável não leva — e o resultado diz que a resposta não chega', async () => {
  const { repo } = await load()
  const real = createInterChatSync(() => S.eng)
  // ponte real: o chat que fala está no servidor → alcançável
  assert.equal(real.reachable(me.chatId), true)
  // origem que o outro dispositivo não alcança → sem a dica (cabeçalho puro)
  setInterChatSync({ ...real, reachable: () => false })
  try {
    const r = await callTool('send_to_chat', { chat_id: live1.chatId, message: 'oi' })
    assert.equal(r.status, 'ok', r.text)
    assert.equal(A.sent.at(-1)!.text, `[Mensagem do chat "Agente do carro" (id ${me.chatId})]\noi`)
    assert.match(r.text, /sem send_to_chat, ou este chat não é alcançável a partir dele/)
    assert.match(r.text, /a resposta não chega\. Não reenvie\./)
    // e com wait_for_reply remoto também não há dica forte (não há como responder)
    await callTool('send_to_chat', { chat_id: live1.chatId, message: 'oi2', wait_for_reply: true })
    assert.equal(A.sent.at(-1)!.text, `[Mensagem do chat "Agente do carro" (id ${me.chatId})]\noi2`)
  } finally {
    setInterChatSync(real)
  }
  // a ponte real: um chat criado agora ainda não foi enviado (sem registro) → não alcançável; depois do push, sim
  const { chat } = repo.chatsRepo.create({
    config: { providerId, model: MODEL, cwd: TMP, enabledTools: ['send_to_chat'] as any }
  })
  assert.equal(real.reachable(chat.id), false, 'chat local ainda não enviado')
  await waitFor(() => real.reachable(chat.id), 'o chat novo subiu')
  // "Só neste aparelho" ainda não anunciado / em conversão / chat desconhecido → não alcançável
  const live = repo.chatsRepo.create({
    config: { providerId, model: MODEL, cwd: TMP, enabledTools: [] as any }
  }).chat
  S.eng.live.setStorage(live.id, 'live_pending')
  assert.equal(real.reachable(live.id), false)
  assert.equal(real.reachable('nao-existe'), false)
})

test('destino deste dispositivo: wait_for_reply continua valendo (resposta final) e a dica de resposta segue o send_to_chat do destino', async () => {
  const { repo } = await load()
  const r = await callTool('send_to_chat', {
    chat_id: local1,
    message: 'quanto é 1+1?',
    wait_for_reply: true
  })
  assert.equal(r.status, 'ok', r.text)
  assert.match(r.text, /^Resposta do chat "Conversa local com tools" \(id .*\):\n\nOK$/)
  const user = repo.messagesRepo
    .path(repo.chatsRepo.get(local1)!.mainSessionId)
    .find((x) => x.meta.kind === 'inter-chat')!
  assert.match(
    textOf((user.message as any).content),
    new RegExp(
      `^\\[Mensagem do chat "Agente do carro" \\(id ${me.chatId}\\) — o remetente aguarda: sua resposta final neste turno será devolvida a ele automaticamente\\]\\nquanto é 1\\+1\\?$`
    )
  )
  // sem wait: a dica de resposta (destino com send_to_chat) / nenhuma (destino sem)
  const a = await callTool('send_to_chat', { chat_id: local1, message: 'olá 1' })
  assert.match(
    a.text,
    /^Mensagem entregue ao chat "Conversa local com tools".*iniciou um turno lá\./
  )
  const b = await callTool('send_to_chat', { chat_id: local2, message: 'olá 2' })
  assert.equal(b.status, 'ok', b.text)
  const msgsOf = (id: string): string[] =>
    repo.messagesRepo
      .path(repo.chatsRepo.get(id)!.mainSessionId)
      .filter((x) => x.meta.kind === 'inter-chat')
      .map((x) => textOf((x.message as any).content))
  await waitFor(() => msgsOf(local2).length >= 1 && msgsOf(local1).length >= 2, 'entregas locais')
  assert.match(msgsOf(local1).at(-1)!, /— se precisar responder, use send_to_chat com chat_id/)
  assert.equal(msgsOf(local2)[0], `[Mensagem do chat "Agente do carro" (id ${me.chatId})]\nolá 2`)
  await waitFor(() => !m.runner.runningSessions().length, 'turnos locais terminaram')
})

test('ids: prefixo ambíguo entre um chat daqui e um de outro dispositivo, curto demais e inexistente', async () => {
  const noMatch = await callTool('send_to_chat', { chat_id: 'ffffffff-0000', message: 'x' })
  assert.equal(noMatch.status, 'error')
  assert.match(noMatch.text, /chat não encontrado/)
  const short = await callTool('send_to_chat', { chat_id: live1.chatId.slice(0, 3), message: 'x' })
  assert.match(short.text, /chat não encontrado/)
  // um anúncio de outro dispositivo cujo id começa igual a um chat daqui → ambíguo (conta os dois grupos)
  const viewer = S.eng.liveViewer as any
  const base = viewer.list.get(live2.chatId)
  const clash = `${local1.slice(0, 8)}-0000-4000-8000-000000000000`
  viewer.list.set(clash, { ...base, chatId: clash })
  try {
    const amb = await callTool('send_to_chat', { chat_id: local1.slice(0, 8), message: 'x' })
    assert.equal(amb.status, 'error')
    assert.match(amb.text, /corresponde a mais de um chat/)
  } finally {
    viewer.list.delete(clash)
  }
})

test('sem login neste dispositivo (ou sem sync): tudo é daqui — sem seções, sem destino remoto, entrega local com a dica', async () => {
  const out = device('Sem login') // nunca entrou na conta → motor não está "ativo"
  setInterChatSync(createInterChatSync(() => out.eng))
  try {
    assert.equal(out.eng.active, false)
    const { repo } = await load()
    const list = await callTool('list_chats', {})
    assert.doesNotMatch(list.text, /Rodam em outros dispositivos|deste dispositivo/)
    // os chats que o banco guarda (inclusive o do celular, replicado) são "deste dispositivo" agora
    assert.match(list.text, /Projeto no celular/)
    const sync = createInterChatSync(() => out.eng)
    assert.equal(
      sync.reachable(me.chatId),
      false,
      'sem conta nada é alcançável por outro dispositivo'
    )
    assert.deepEqual(sync.liveChats(), [])
    assert.deepEqual(sync.placement(onlineP.chatId), { kind: 'here' })
    assert.deepEqual(await sync.plan(local1, repo.chatsRepo.get(local1)!.mainSessionId), {
      kind: 'local'
    })
    const n = A.sent.length
    const r = await callTool('send_to_chat', { chat_id: local1, message: 'sem conta' })
    assert.equal(r.status, 'ok', r.text)
    assert.match(r.text, /^Mensagem entregue ao chat "Conversa local com tools"/)
    assert.equal(A.sent.length, n)
    // sem sync nenhum instalado: também local, ao vivo de outro PC nem existe
    setInterChatSync(null)
    const nope = await callTool('send_to_chat', { chat_id: live1.chatId, message: 'x' })
    assert.match(nope.text, /chat não encontrado/)
    await waitFor(() => !m.runner.runningSessions().length, 'turnos locais terminaram')
  } finally {
    setInterChatSync(createInterChatSync(() => S.eng))
  }
})

test('host em tolerância/offline: some da lista (online e ao vivo) e o envio falha com o motivo — sem entregar', async () => {
  // o celular cai: o chat online dele sai da lista inteira (nem na seção 1) e o envio falha
  const nP = P.sent.length
  srv.setRefuseConnections(P.eng.deviceId, true)
  srv.dropDevice(P.eng.deviceId)
  await waitFor(() => S.eng.host.mode(onlineP.chatId) === 'host-offline', 'S vê o celular offline')
  const list = await callTool('list_chats', {})
  assert.doesNotMatch(list.text, /Projeto no celular/)
  const bad = await callTool('send_to_chat', { chat_id: onlineP.chatId, message: 'alguém aí?' })
  assert.equal(bad.status, 'error')
  assert.match(
    bad.text,
    /não foi possível entregar ao chat "Projeto no celular".*Celular\) está offline.*A mensagem NÃO foi enviada/s
  )
  assert.equal(P.sent.length, nP)
  // o PC de casa cai: os chats ao vivo ficam "reconectando" (fora da lista; envio falha) e depois somem
  const nA = A.sent.length
  srv.setRefuseConnections(A.eng.deviceId, true)
  srv.dropDevice(A.eng.deviceId)
  await waitFor(
    () => S.eng.liveViewer.entry(live1.chatId)?.host.status === 'grace',
    'S vê o PC de casa em tolerância'
  )
  const grace = await callTool('list_chats', {})
  assert.doesNotMatch(
    grace.text,
    /Build do site|Rascunho sem tools|Relatório mensal|Rodam em outros dispositivos/
  )
  const g = await callTool('send_to_chat', { chat_id: live1.chatId, message: 'oi' })
  assert.equal(g.status, 'error')
  assert.match(
    g.text,
    /não foi possível entregar ao chat "Build do site".*\(roda em PC de casa\).*offline ou reconectando.*NÃO foi enviada/s
  )
  const o = await callTool('send_to_chat', { chat_id: onlineA.chatId, message: 'oi' })
  assert.equal(o.status, 'error')
  assert.match(o.text, /está offline/)
  await waitFor(
    () => !S.eng.liveViewer.entry(live1.chatId),
    'o chat ao vivo saiu (tolerância expirou)'
  )
  const gone = await callTool('send_to_chat', { chat_id: live1.chatId, message: 'oi' })
  assert.match(gone.text, /chat não encontrado/)
  assert.equal(A.sent.length, nA)
})
