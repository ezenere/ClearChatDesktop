/* eslint-disable @typescript-eslint/no-explicit-any */
// Rascunho de um chat que roda em OUTRO dispositivo (controle remoto — docs/SYNC_PROTOCOL.md §11),
// do motor à tela: o `claude` falso (e2e/fakes/fakeClaude.mjs, cenário 'think-tool') gera a resposta
// como o Opus com raciocínio omitido (bloco de raciocínio vazio → texto → tool da ponte); os drafts
// que o runClaudeTurn entrega viram eventos do runner no host, que publica no stream do servidor
// FALSO; o visualizador (motor do sync real, chat online ou só ao vivo) espelha; e uma "tela" que
// segue as regras do store do renderer (rascunho segurado DRAFT_HOLD_MS até a mensagem) mostra o
// resultado. Cobre: rascunho duplicado com a mensagem gravada (as ordens de chegada — mensagem
// depois/antes do `draft.end`, por `rec`, por history.*, como atualização, snapshot atrasado), o
// nome da tool no rascunho (o do app, nunca o da ponte) e o "Pensando…" com o relógio de quem recebe.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { SCHEMA } from '../src/main/dbSchema'
import { ensureMemorySchema } from '../src/main/memory/schema'
import { ensureSearchIndex } from '../src/main/searchIndex'
import { SyncEngine } from '../src/main/sync/engine'
import type { RunnerAdapter } from '../src/main/sync/host'
// por namespace: sem a correção, as funções novas não existem e só os testes que as usam falham
import * as stream from '../src/main/sync/stream'
import type { DraftState } from '../src/main/sync/stream'
import {
  accToDraft,
  finalizeToolCalls,
  reasoningDuration,
  type StreamAccumulator
} from '../src/main/agent/llm'
import { runClaudeTurn } from '../src/main/engines/claudeTurn'
import { mcpBridge } from '../src/main/engines/bridge'
import { CLAUDE_TOOL_PREFIX } from '../src/main/engines/claudeCode'
import * as reasoning from '../src/renderer/src/lib/reasoning'
import type { ReasoningClock } from '../src/renderer/src/lib/reasoning'
import type { AgentEvent, ApiMessage, StoredMessage, StreamDraft } from '../src/shared/types'
import { startFakeSyncServer, type FakeSyncServer } from './fakes/syncServer.ts'

// ---------------------------------------------------------------- puro: stream.ts

const D = (content: string, extra: Partial<StreamDraft> = {}): StreamDraft => ({
  content,
  reasoning: '',
  toolCalls: [],
  ...extra
})

test('stream: `thinking` vai no delta quando o estado muda (marcas do runner); o receptor aplica e o snapshot leva', () => {
  // bloco de raciocínio aberto SEM texto (display: "omitted"): só a marca de início
  const open = stream.diffDraft('s', null, D('', { reasoningStartedAt: 1000 }))
  assert.deepEqual(open.delta?.append, {})
  assert.equal(open.delta?.thinking, 'open', 'abriu: vai mesmo sem texto')
  assert.equal((open.state as any).reasoningStartedAt, undefined, 'a marca do relógio não vai')
  // nada mudou: sem delta
  assert.equal(stream.diffDraft('s', open.state, D('', { reasoningStartedAt: 1000 })).delta, null)
  // fechou sem conteúdo ainda: delta só com o estado
  const closed = stream.diffDraft(
    's',
    open.state,
    D('', { reasoningStartedAt: 1000, reasoningEndedAt: 3000 })
  )
  assert.equal(closed.delta?.thinking, 'closed')
  assert.equal(closed.delta?.streamId, open.delta?.streamId, 'a mesma resposta')
  // o conteúdo começa: o estado já era 'closed' — não repete
  const text = stream.diffDraft(
    's',
    closed.state,
    D('Oi', { reasoningStartedAt: 1000, reasoningEndedAt: 3000 })
  )
  assert.equal(text.delta?.thinking, undefined)
  assert.equal(text.delta?.append.content, 'Oi')
  // receptor: aplica na ordem; o estado fica até mudar
  let r: DraftState | 'resync' = stream.applyDraftDelta(null, open.delta!)
  assert.notEqual(r, 'resync')
  assert.equal((r as DraftState).thinking, 'open')
  r = stream.applyDraftDelta(r as DraftState, closed.delta!)
  r = stream.applyDraftDelta(r as DraftState, text.delta!)
  assert.deepEqual(stream.toStreamDraft(r as DraftState), D('Oi', { thinking: 'closed' }))
  // host < 1.28.0 (sem `thinking`) e valor desconhecido: ignorados
  const old = stream.applyDraftDelta(null, {
    sessionId: 's',
    streamId: 'x',
    off: { content: 0, reasoning: 0 },
    append: { content: 'a' },
    thinking: 'talvez' as any
  })
  assert.deepEqual(stream.toStreamDraft(old as DraftState), D('a'))
  // o snapshot do host leva o estado (sem marcas); o receptor lê só os campos do protocolo
  assert.deepEqual(stream.toStreamDraft(closed.state), D('', { thinking: 'closed' }))
  assert.deepEqual(
    stream.snapshotDraft({
      content: 'x',
      reasoning: 'r',
      toolCalls: [{ id: 't', name: 'shell', arguments: '{}', extra: 1 }, null],
      thinking: 'open',
      reasoningStartedAt: 5
    }),
    {
      content: 'x',
      reasoning: 'r',
      toolCalls: [{ id: 't', name: 'shell', arguments: '{}' }],
      thinking: 'open'
    }
  )
  assert.equal(stream.snapshotDraft(null), null)
  assert.equal(
    stream.draftThinking(D('', { thinking: 'closed' })),
    'closed',
    'o que já veio do stream'
  )
  // raciocínio com texto também abre/fecha (o fim exato, antes do conteúdo chegar)
  const t2 = stream.diffDraft('s', null, D('', { reasoning: 'hmm', reasoningStartedAt: 1 }))
  assert.equal(t2.delta?.thinking, 'open')
  assert.equal(t2.delta?.append.reasoning, 'hmm')
})

test('stream: continuesDraft e draftAlreadyShown (o draft de uma mensagem que já está na tela)', () => {
  const call = { id: 'toolu_1', name: 'shell', arguments: '{"command":"ls"}' }
  const msg = (content: string | null, ids: string[] = []): ApiMessage => ({
    role: 'assistant',
    content,
    ...(ids.length
      ? {
          tool_calls: ids.map((id) => ({
            id,
            type: 'function' as const,
            function: { name: 'shell', arguments: '{}' }
          }))
        }
      : {})
  })
  assert.ok(stream.continuesDraft(D('Oi'), D('Oi, tudo')))
  assert.ok(!stream.continuesDraft(D('Oi'), D('Olá')))
  assert.ok(
    !stream.continuesDraft(
      D('', { toolCalls: [call] }),
      D('', { toolCalls: [{ ...call, id: 'x' }] })
    )
  )
  const withTool = D('Vou ver', { toolCalls: [call] })
  // tool calls com id: o id decide
  assert.ok(stream.draftAlreadyShown(withTool, [{ message: msg('Vou ver.', ['toolu_1']), at: 1 }]))
  assert.ok(!stream.draftAlreadyShown(withTool, [{ message: msg('Vou ver.', ['toolu_9']), at: 1 }]))
  // só texto: o mesmo texto, ou um começo dele se a mensagem chegou depois que o stream começou
  assert.ok(stream.draftAlreadyShown(D('Pronto.'), [{ message: msg('Pronto.'), at: 1 }]))
  assert.ok(!stream.draftAlreadyShown(D('Pron'), [{ message: msg('Pronto.'), at: 1 }]))
  assert.ok(!stream.draftAlreadyShown(D('Pron'), [{ message: msg('Pronto.'), at: 1 }], 5))
  assert.ok(stream.draftAlreadyShown(D('Pron'), [{ message: msg('Pronto.'), at: 6 }], 5))
  // uma mensagem que trocou o draft dela não "é" a resposta seguinte que repete o texto ("Ok.")…
  assert.ok(!stream.draftAlreadyShown(D('Ok.'), [{ message: msg('Ok.'), at: 6, claimed: true }], 5))
  // …mas, com tool calls, o id não engana (snapshot atrasado da mesma resposta)
  assert.ok(
    stream.draftAlreadyShown(withTool, [
      { message: msg('Vou ver.', ['toolu_1']), at: 1, claimed: true }
    ])
  )
  // sem texto nem tool call: nunca (o começo da resposta seguinte casaria com qualquer mensagem)
  assert.ok(
    !stream.draftAlreadyShown(D('', { thinking: 'open' }), [{ message: msg('x'), at: 9 }], 1)
  )
})

test('renderer: "Pensando…" de um draft remoto sem texto — o relógio é o de quem recebe', () => {
  const open = D('', { thinking: 'open' })
  assert.ok(reasoning.draftHasReasoning(open))
  assert.ok(!reasoning.draftAnswering(open))
  const c1 = reasoning.nextReasoningClock(undefined, open, 1000)
  assert.deepEqual(c1, { start: 1000 })
  assert.equal(reasoning.nextReasoningClock(c1, open, 2500), c1, 'nada mudou: o mesmo objeto')
  // o bloco fechou (antes do texto): "Raciocínio · 3 s"
  const c2 = reasoning.nextReasoningClock(c1, D('', { thinking: 'closed' }), 4000)
  assert.deepEqual(c2, { start: 1000, end: 4000 })
  assert.equal(reasoning.nextReasoningClock(c2, D('Oi', { thinking: 'closed' }), 9000), c2)
  // sem `thinking` (host antigo) e sem texto: nada de raciocínio
  assert.equal(reasoning.nextReasoningClock(undefined, D(''), 1000), undefined)
  assert.ok(!reasoning.draftHasReasoning(D('')))
})

// ---------------------------------------------------------------- a "tela" (store do renderer)

/** = DRAFT_HOLD_MS de src/renderer/src/store/index.ts. */
const DRAFT_HOLD_MS = 1500

/**
 * As regras do store do renderer (src/renderer/src/store/index.ts → applyEvent) para o rascunho:
 * `draft: null` com um rascunho na tela o SEGURA até a mensagem do assistente chegar (nova ou
 * atualizada — então os dois trocam no mesmo render), até a sessão parar ou DRAFT_HOLD_MS; com
 * `persisted` sai na hora. O relógio do raciocínio segue `draftEventClock` com a hora do evento.
 */
class Screen {
  private drafts = new Map<string, StreamDraft | null>()
  private held = new Map<string, number>()
  readonly messages = new Map<string, StoredMessage>()
  readonly clocks = new Map<string, ReasoningClock | undefined>()

  apply(e: AgentEvent, at: number): void {
    this.expire(at)
    if (e.type === 'draft') {
      const sid = e.sessionId
      if (e.draft === null && !e.persisted && this.drafts.get(sid)) {
        this.held.set(sid, at)
        return
      }
      const ended = this.held.delete(sid)
      const clock = reasoning.draftEventClock({
        clock: this.clocks.get(sid),
        shown: this.drafts.get(sid),
        ended,
        draft: e.draft,
        now: at
      })
      this.drafts.set(sid, e.draft)
      this.clocks.set(sid, clock)
    } else if (e.type === 'message-added' || e.type === 'message-updated') {
      this.messages.set(e.message.id, e.message)
      const sid = e.message.sessionId
      if (e.message.message.role === 'assistant' && this.held.delete(sid))
        this.drafts.set(sid, null)
    }
  }

  private expire(at: number): void {
    for (const [sid, t] of this.held)
      if (at - t >= DRAFT_HOLD_MS) {
        this.held.delete(sid)
        this.drafts.set(sid, null)
      }
  }

  draft(sid: string, at: number): StreamDraft | null {
    this.expire(at)
    return this.drafts.get(sid) ?? null
  }

  /** Mensagem gravada na tela que o rascunho visível repete (rascunho duplicado). */
  duplicate(sid: string, at: number): StoredMessage | null {
    const d = this.draft(sid, at)
    if (!d || (!d.content.trim() && !d.toolCalls.length)) return null
    for (const m of this.messages.values())
      if (m.sessionId === sid && stream.draftMatchesMessage(d, m.message)) return m
    return null
  }
}

test('tela: o "Pensando…" de uma resposta nova não herda o relógio da anterior (draft remoto, sem marcas)', () => {
  const sc = new Screen()
  const sid = 's-clock'
  const ev = (draft: StreamDraft | null): AgentEvent => ({ type: 'draft', sessionId: sid, draft })
  const done = (id: string, content: string): AgentEvent => ({
    type: 'message-added',
    message: {
      id,
      sessionId: sid,
      seq: 1,
      message: { role: 'assistant', content },
      meta: {},
      createdAt: 0
    } as StoredMessage
  })
  // resposta A: pensa de 1000 a 4000, responde; fim do stream (segurado) e a mensagem gravada
  sc.apply(ev(D('', { reasoning: 'hmm' })), 1000)
  sc.apply(ev(D('Feito.', { reasoning: 'hmm' })), 4000)
  assert.deepEqual(sc.clocks.get(sid), { start: 1000, end: 4000 })
  sc.apply(ev(null), 5000)
  sc.apply(done('m-a', 'Feito.'), 5100)
  // pedido novo 3 min depois: a resposta B começa pensando — relógio dela, não o de A
  sc.apply(ev(D('', { reasoning: 'outra' })), 185_000)
  assert.deepEqual(sc.clocks.get(sid), { start: 185_000 }, 'antes: { start: 1000 } (3 min a mais)')
  sc.apply(ev(D('', { reasoning: 'outra coisa' })), 186_000)
  assert.deepEqual(sc.clocks.get(sid), { start: 185_000 }, 'a mesma resposta continua o relógio')
  // B chama uma tool; o passo seguinte chega DURANTE a espera do rascunho segurado
  const call = { id: 't1', name: 'shell', arguments: '{}' }
  sc.apply(ev(D('', { reasoning: 'outra coisa', toolCalls: [call] })), 190_000)
  sc.apply(ev(null), 191_000)
  sc.apply(ev(D('', { thinking: 'open' })), 191_500)
  assert.deepEqual(sc.clocks.get(sid), { start: 191_500 })
  // o host troca um encerrado pelo seguinte sem `null` no meio (o encerrado expirou lá)
  sc.apply(ev(D('Resposta C', { reasoning: 'r' })), 200_000)
  sc.apply(ev(D('', { reasoning: 'r2' })), 230_000)
  assert.deepEqual(sc.clocks.get(sid), { start: 230_000 })
  // local: as marcas do runner continuam valendo, com ou sem relógio guardado
  assert.deepEqual(
    reasoning.draftEventClock({
      clock: { start: 1 },
      shown: null,
      ended: false,
      draft: D('', { reasoning: 'x', reasoningStartedAt: 500 }),
      now: 900
    }),
    { start: 500 }
  )
  assert.ok(reasoning.draftContinues(D('a', { toolCalls: [call] }), D('ab', { toolCalls: [call] })))
  assert.ok(!reasoning.draftContinues(D('a', { toolCalls: [call] }), D('a')))
})

interface Frame {
  at: number
  event: string
  draft: string | null
  message: boolean
  dup: boolean
}

/** Passa os eventos do visualizador pela tela e anota o que ela mostrava depois de cada um. */
function watch(
  events: { at: number; e: AgentEvent }[],
  sid: string,
  messageId: string,
  until: number
): { screen: Screen; frames: Frame[] } {
  const screen = new Screen()
  const frames: Frame[] = []
  const note = (at: number, event: string): void => {
    const d = screen.draft(sid, at)
    frames.push({
      at,
      event,
      draft: d ? `${d.content}${d.toolCalls.map((t) => ` [${t.name}]`).join('')}` : null,
      message: screen.messages.has(messageId),
      dup: !!screen.duplicate(sid, at)
    })
  }
  for (const { at, e } of events) {
    screen.apply(e, at)
    note(at, e.type === 'draft' ? `draft${e.draft ? '' : ' null'}` : e.type)
  }
  note(until, 'fim')
  return { screen, frames }
}

const show = (frames: Frame[]): string =>
  frames.map((f) => `${f.event} → ${f.draft ?? '∅'}${f.message ? ' + msg' : ''}`).join('\n')

// ---------------------------------------------------------------- motor: o `claude` falso

const FAKE = resolve('e2e/fakes/fakeClaude.mjs')

type Step = { kind: 'draft'; draft: StreamDraft } | { kind: 'commit'; acc: StreamAccumulator }

/** O turno do motor de verdade (runClaudeTurn) contra o `claude` falso: drafts e commits, em ordem. */
async function engineSteps(): Promise<Step[]> {
  const dir = mkdtempSync(join(tmpdir(), 'cc-remote-draft-'))
  const env = {
    HOME: dir,
    PATH: process.env.PATH ?? '',
    CLAUDE_CONFIG_DIR: join(dir, 'claude-config'),
    FAKE_CLAUDE_SCENARIO: 'think-tool',
    NODE_PATH: resolve('node_modules')
  }
  const steps: Step[] = []
  const r = await runClaudeTurn(
    {
      bin: FAKE,
      env,
      cwd: join(dir, 'work'),
      version: '9',
      model: 'opus',
      resume: null,
      body: {
        model: 'opus',
        system: [{ type: 'text', text: 'Você é um assistente.' }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'o que entrou no PR?' }] }],
        tools: [
          {
            name: 'read_file',
            description: 'Lê',
            input_schema: { type: 'object', properties: { path: { type: 'string' } } }
          }
        ]
      }
    },
    {
      signal: new AbortController().signal,
      // como o engineStep: o draft é tirado do acumulador a cada atualização
      onDraft: (acc) => steps.push({ kind: 'draft', draft: accToDraft(acc) }),
      onCommit: (acc) => steps.push({ kind: 'commit', acc: structuredClone({ ...acc }) }),
      runTool: async () => ({ content: [{ type: 'text', text: 'conteúdo A' }] })
    }
  )
  assert.equal(r.kind, 'final')
  return steps
}

let engine: Step[] = []
/** O estado do bloco de raciocínio pelas marcas do runner (markReasoning). */
const marks = (d: StreamDraft): string =>
  d.reasoningStartedAt == null ? '-' : d.reasoningEndedAt == null ? 'open' : 'closed'
/** A 1ª resposta do turno: os drafts que mudam algo (o throttle do runner junta os outros) e o commit. */
function firstResponse(): { drafts: StreamDraft[]; acc: StreamAccumulator } {
  const drafts: StreamDraft[] = []
  let last = ''
  for (const s of engine) {
    if (s.kind === 'commit') return { drafts, acc: s.acc }
    const { content, reasoning: r, toolCalls } = s.draft
    const key = JSON.stringify({ content, r, toolCalls, t: marks(s.draft) })
    if (key !== last) drafts.push(s.draft)
    last = key
  }
  throw new Error('sem commit')
}

test('motor: o rascunho do Claude Code leva o nome da tool do app (nunca o da ponte) e as marcas do raciocínio sem texto', () => {
  const names = engine.flatMap((s) =>
    s.kind === 'draft' ? s.draft.toolCalls.map((t) => t.name) : []
  )
  assert.ok(names.length, 'a tool apareceu no rascunho')
  assert.deepEqual(
    names.filter((n) => n.startsWith(CLAUDE_TOOL_PREFIX)),
    [],
    'nenhum nome da ponte no rascunho'
  )
  assert.ok(names.every((n) => n === 'read_file'))
  const { drafts, acc } = firstResponse()
  assert.equal(acc.toolCalls[0].name, 'read_file', 'a mensagem gravada também')
  // bloco vazio: marca de início sem texto → "open"; fechou → "closed" (antes do texto)
  const states = drafts.map(marks).filter((s, i, a) => s !== a[i - 1])
  assert.deepEqual(states, ['-', 'open', 'closed'])
  assert.equal(drafts.find((d) => marks(d) === 'open')?.content, '')
  assert.equal(drafts.find((d) => marks(d) === 'closed')?.content, '')
})

// ---------------------------------------------------------------- servidor falso + dois aparelhos

const PASSWORD = 'senha de criptografia do teste'
let srv: FakeSyncServer
const devs: SyncEngine[] = []
let emailN = 0

before(async () => {
  engine = await engineSteps()
  srv = await startFakeSyncServer({ hostDropGraceMs: 600, commandTimeoutMs: 8000, liveChats: true })
})
after(async () => {
  for (const d of devs) d.destroy()
  await srv?.close()
  await mcpBridge.close()
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor<T>(fn: () => T | Promise<T>, what: string, ms = 10_000): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`)
    await sleep(20)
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

function addChat(conn: Database.Database, live: boolean): { chatId: string; sessionId: string } {
  const chatId = randomUUID()
  const sessionId = randomUUID()
  conn
    .prepare(
      'INSERT INTO chats (id, title, config_json, main_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(
      chatId,
      'Migração',
      JSON.stringify({ model: 'opus', providerId: '', cwd: '/tmp/host-root' }),
      sessionId,
      1,
      Date.now()
    )
  conn
    .prepare(
      `INSERT INTO sessions (id, chat_id, parent_session_id, parent_tool_call_id, depth, model, title, task, status, created_at)
       VALUES (?, ?, NULL, NULL, 0, 'opus', 'Principal', NULL, 'idle', 1)`
    )
    .run(sessionId, chatId)
  if (live) conn.prepare("UPDATE chats SET storage = 'live' WHERE id = ?").run(chatId)
  return { chatId, sessionId }
}

let seqN = 0
function insertMessage(
  conn: Database.Database,
  sessionId: string,
  message: ApiMessage,
  meta: Record<string, unknown> = {},
  id = randomUUID()
): string {
  conn
    .prepare(
      'INSERT INTO messages (id, session_id, seq, message_json, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    )
    .run(id, sessionId, ++seqN, JSON.stringify(message), JSON.stringify(meta), Date.now())
  return id
}

interface Dev {
  eng: SyncEngine
  conn: Database.Database
  events: { at: number; e: AgentEvent }[]
  /** Evento "do runner local" (main): o host publica no stream. */
  agent: (e: AgentEvent) => void
}

function device(name: string, opts: { busy?: Set<string>; skillsDelayMs?: number } = {}): Dev {
  const conn = newDb()
  const listeners = new Set<(e: AgentEvent) => void>()
  const secrets = new Map<string, string>()
  const events: Dev['events'] = []
  const fail = (): never => {
    throw new Error('não usado')
  }
  const runner: RunnerAdapter = {
    busyChats: () => opts.busy ?? new Set(),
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
    skillsFor: async () => {
      if (opts.skillsDelayMs) await sleep(opts.skillsDelayMs)
      return []
    },
    updateChat: () => {}
  }
  const eng = new SyncEngine({
    conn,
    emit: (e) => {
      events.push({ at: Date.now(), e })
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
    platform: name === 'Windows' ? 'windows' : 'linux',
    runner,
    envUrl: srv.url,
    timing: {
      pollMs: 40,
      pushDebounceMs: 20,
      retryMs: 150,
      ws: { backoffBaseMs: 80, backoffMaxMs: 400, pingMs: 2000, pongTimeoutMs: 2000 }
    },
    log: process.env.SYNC_DEBUG ? (...a: unknown[]) => console.log(`[${name}]`, ...a) : () => {}
  })
  eng.live.limits = { ...eng.live.limits, recDebounceMs: 20, announceMinIntervalMs: 60 }
  devs.push(eng)
  return {
    eng,
    conn,
    events,
    agent: (e) => {
      for (const l of listeners) l(e)
    }
  }
}

async function login(d: Dev, email: string): Promise<void> {
  await d.eng.init()
  await d.eng.requestCode(email)
  await d.eng.verifyCode(email, srv.lastCode(email)!)
  await d.eng.unlock(PASSWORD, true)
  await waitFor(() => d.eng.phase() === 'ready' && d.eng.status().connection === 'online', 'online')
}

interface Pair {
  A: Dev
  B: Dev
  chatId: string
  sessionId: string
}

/** Windows (host, roda o turno) e Linux (controle remoto, com o chat aberto). */
async function pair(live: boolean, opts: { skillsDelayMs?: number } = {}): Promise<Pair> {
  const email = `rd${++emailN}-${Date.now()}@teste.dev`
  await srv.createAccount({ email, password: PASSWORD })
  const busy = new Set<string>()
  const A = device('Windows', { busy, ...opts })
  const { chatId, sessionId } = addChat(A.conn, live)
  insertMessage(A.conn, sessionId, { role: 'user', content: 'o que entrou no PR?' })
  await login(A, email)
  const B = device('Linux')
  await login(B, email)
  if (live) {
    await waitFor(() => B.eng.liveViewer.views().find((v) => v.chatId === chatId), 'B vê o chat')
    B.eng.host.setActive(chatId)
    await B.eng.liveViewer.open(chatId)
  } else {
    await waitFor(() => A.eng.chatInfo(chatId).host?.self, 'A é o host')
    await waitFor(() => B.eng.host.mode(chatId) === 'remote', 'B é controle remoto')
    B.eng.host.setActive(chatId)
    await sleep(150)
    busy.add(chatId)
    await A.eng.host.ensureWindow(chatId, 'run')
  }
  assert.equal(B.eng.host.mode(chatId), 'remote')
  // o turno começa no host
  A.conn.prepare("UPDATE sessions SET status = 'running' WHERE id = ?").run(sessionId)
  A.agent({ type: 'session-updated', session: A.eng.sessionsOf(chatId)[0] })
  return { A, B, chatId, sessionId }
}

/** A mensagem que o engineStep grava no commit. */
function persisted(acc: StreamAccumulator): { message: ApiMessage; meta: Record<string, unknown> } {
  const calls = finalizeToolCalls(acc).map((t) => ({
    id: t.id,
    type: 'function' as const,
    function: { name: t.name, arguments: t.arguments }
  }))
  const ms = reasoningDuration(acc, Date.now())
  return {
    message: {
      role: 'assistant',
      content: acc.content ? acc.content : calls.length ? null : '',
      ...(calls.length ? { tool_calls: calls } : {})
    },
    meta: ms ? { reasoningMs: ms } : {}
  }
}

/** O host transmite a 1ª resposta do motor, draft a draft (o temporizador de 100 ms do host manda cada um). */
async function streamFirst(p: Pair): Promise<{ acc: StreamAccumulator; t0: number }> {
  const { drafts, acc } = firstResponse()
  const t0 = Date.now()
  for (const d of drafts) {
    p.A.agent({ type: 'draft', sessionId: p.sessionId, draft: d })
    await sleep(130)
  }
  // B mostra a resposta inteira ao vivo antes do fim
  await waitFor(
    () =>
      p.B.events.some(
        ({ e }) => e.type === 'draft' && e.draft?.toolCalls[0]?.arguments === '{"path":"a.txt"}'
      ),
    'B vê a tool call ao vivo'
  )
  return { acc, t0 }
}

const gotMessage = (B: Dev, id: string, type = 'message-added'): boolean =>
  B.events.some(({ e }) => e.type === type && (e as any).message.id === id)

/** Fim da resposta como o engineStep: `draft: null` ANTES de gravar a mensagem; depois a tool roda. */
function commit(
  p: Pair,
  acc: StreamAccumulator,
  id: string,
  opts: { persist?: boolean } = {}
): void {
  p.A.agent({ type: 'draft', sessionId: p.sessionId, draft: null })
  if (opts.persist !== false) {
    const m = persisted(acc)
    insertMessage(p.A.conn, p.sessionId, m.message, m.meta, id)
  }
  p.A.agent({ type: 'tool-running', sessionId: p.sessionId, toolCallId: 'toolu_A', running: true })
}

/** O que a tela do visualizador mostrou: nunca a mensagem e o rascunho dela juntos, nunca um buraco. */
function checkScreen(p: Pair, id: string, t0: number): Frame[] {
  const evs = p.B.events.filter(({ at }) => at >= t0)
  const { frames } = watch(evs, p.sessionId, id, Date.now())
  const log = show(frames)
  assert.ok(!frames.some((f) => f.dup), `rascunho duplicado com a mensagem gravada:\n${log}`)
  // da 1ª vez que a tool apareceu até a mensagem: o rascunho fica na tela (sem buraco)
  const i0 = frames.findIndex((f) => f.draft?.includes('[read_file]'))
  const i1 = frames.findIndex((f) => f.message)
  assert.ok(i0 >= 0 && i1 > i0, `a tool ao vivo e depois a mensagem:\n${log}`)
  for (const f of frames.slice(i0, i1))
    assert.ok(f.draft?.includes('[read_file]'), `buraco antes da mensagem:\n${log}`)
  const last = frames.at(-1)!
  assert.equal(last.draft, null, `no fim, só a mensagem:\n${log}`)
  assert.ok(last.message)
  return frames
}

/** O "Pensando…" chegou: relógio aberto no 1º draft (sem texto) e fechado antes da resposta. */
function checkThinking(p: Pair, t0: number): void {
  const screen = new Screen()
  const clocks: (ReasoningClock | undefined)[] = []
  for (const { at, e } of p.B.events.filter(({ at }) => at >= t0)) {
    screen.apply(e, at)
    if (e.type === 'draft' && e.draft) clocks.push(screen.clocks.get(p.sessionId))
  }
  const first = clocks.find(Boolean)
  assert.ok(first, 'o "Pensando…" apareceu no controle remoto')
  const done = clocks.filter((c) => c?.end != null)
  assert.ok(done.length, 'e virou "Raciocínio · N s"')
  assert.equal(done[0]!.start, first!.start, 'o mesmo relógio')
  assert.ok(done[0]!.end! >= done[0]!.start)
  // o draft do visualizador leva o estado, nunca as marcas do relógio do host
  for (const { e } of p.B.events)
    if (e.type === 'draft' && e.draft) assert.equal(e.draft.reasoningStartedAt, undefined)
}

/** Nenhum nome interno da ponte no rascunho do visualizador. */
function checkNames(p: Pair): void {
  const names = p.B.events.flatMap(({ e }) =>
    e.type === 'draft' && e.draft ? e.draft.toolCalls.map((t) => t.name) : []
  )
  assert.ok(names.length)
  assert.ok(
    names.every((n) => n === 'read_file'),
    `nomes no rascunho remoto: ${[...new Set(names)].join(', ')}`
  )
}

for (const live of [false, true]) {
  const kind = live ? 'só ao vivo' : 'online'

  test(`${kind}: mensagem gravada DEPOIS do fim do stream (o caso do print) — troca no mesmo render, sem rascunho duplicado`, async () => {
    const p = await pair(live)
    const { acc, t0 } = await streamFirst(p)
    const id = randomUUID()
    commit(p, acc, id)
    await waitFor(() => gotMessage(p.B, id), 'B recebe a mensagem gravada')
    await sleep(300)
    const frames = checkScreen(p, id, t0)
    // a troca: o `draft: null` (segurado pela tela) logo antes da mensagem
    const i = frames.findIndex((f) => f.message)
    assert.equal(frames[i - 1].event, 'draft null', show(frames))
    checkThinking(p, t0)
    checkNames(p)
  })

  test(`${kind}: mensagem gravada ANTES do fim do stream — o resto da resposta não volta`, async () => {
    const p = await pair(live)
    const { acc, t0 } = await streamFirst(p)
    const id = randomUUID()
    const m = persisted(acc)
    insertMessage(p.A.conn, p.sessionId, m.message, m.meta, id)
    await waitFor(() => gotMessage(p.B, id), 'B recebe a mensagem antes do draft.end')
    commit(p, acc, id, { persist: false })
    await waitFor(
      () => p.B.events.some(({ e }) => e.type === 'tool-running' && e.running),
      'a tool roda (depois do draft.end)'
    )
    await sleep(300)
    checkScreen(p, id, t0)
  })

  test(`${kind}: a mensagem chega primeiro numa versão que não é a do rascunho e depois como ATUALIZAÇÃO`, async () => {
    const p = await pair(live)
    const { acc, t0 } = await streamFirst(p)
    const id = randomUUID()
    p.A.agent({ type: 'draft', sessionId: p.sessionId, draft: null })
    // 1ª versão sem as tool calls (não é a resposta do rascunho): o rascunho fica
    insertMessage(p.A.conn, p.sessionId, { role: 'assistant', content: 'Achei o PR.' }, {}, id)
    await waitFor(() => gotMessage(p.B, id), 'B recebe a 1ª versão')
    await sleep(200)
    const shown = p.B.events.filter(({ e }) => e.type === 'draft').at(-1)?.e as any
    assert.equal(shown?.draft?.toolCalls[0]?.id, 'toolu_A', 'o rascunho continua')
    const m = persisted(acc)
    p.A.conn
      .prepare('UPDATE messages SET message_json = ?, meta_json = ? WHERE id = ?')
      .run(JSON.stringify(m.message), JSON.stringify(m.meta), id)
    await waitFor(() => gotMessage(p.B, id, 'message-updated'), 'B recebe a atualização')
    await sleep(300)
    const evs = p.B.events.filter(({ at }) => at >= t0)
    const { frames } = watch(evs, p.sessionId, id, Date.now())
    const iu = frames.findIndex((f) => f.event === 'message-updated')
    assert.equal(
      frames[iu - 1].event,
      'draft null',
      `null logo antes da atualização:\n${show(frames)}`
    )
    assert.equal(
      frames[iu].draft,
      null,
      `a atualização tira o rascunho no mesmo render:\n${show(frames)}`
    )
    assert.equal(frames.at(-1)!.draft, null)
  })
}

test('só ao vivo: a mensagem vem por history.item (o `rec` só com a referência) — mesma troca', async () => {
  const p = await pair(true)
  // `rec` acima do teto: vai só a referência (omitted) e o visualizador busca por history.item
  p.A.eng.live.limits = { ...p.A.eng.live.limits, recInlineMaxBytes: 10 }
  const { acc, t0 } = await streamFirst(p)
  const id = randomUUID()
  commit(p, acc, id)
  await waitFor(() => gotMessage(p.B, id), 'B busca a mensagem')
  await sleep(300)
  checkScreen(p, id, t0)
})

test('host: o snapshot montado durante a espera das skills sai com o estado de DEPOIS dela (não traz de volta o draft encerrado)', async () => {
  const p = await pair(false, { skillsDelayMs: 400 })
  const { acc, t0 } = await streamFirst(p)
  const host = p.A.eng.host as any
  const published: any[] = []
  const publish = host.publish.bind(host)
  host.publish = (chatId: string, payload: any): void => {
    published.push(payload)
    publish(chatId, payload)
  }
  // snapshot no meio da resposta (resync/periódico) com a lista de skills fora do cache: a resposta
  // termina durante a espera
  host.skillsCache.clear()
  const snap = host.sendSnapshot(p.chatId)
  await sleep(50)
  const id = randomUUID()
  commit(p, acc, id)
  await snap
  const iEnd = published.findIndex((x) => x.kind === 'draft.end')
  const late = published.slice(iEnd).find((x) => x.kind === 'snapshot')
  assert.ok(iEnd >= 0 && late, 'o snapshot saiu depois do draft.end')
  assert.equal(late.sessions[p.sessionId].draft, null, 'com o estado de depois (sem o draft)')
  await waitFor(() => gotMessage(p.B, id), 'B recebe a mensagem')
  await sleep(600)
  checkScreen(p, id, t0)
})

/** Snapshot de um host < 1.28.0 (estado montado antes da espera) — direto no espelho do visualizador. */
function snapshotOf(sessionId: string, draft: StreamDraft | null): Record<string, unknown> {
  return {
    kind: 'snapshot',
    sessions: { [sessionId]: { status: 'running', draft, tools: {}, compaction: null } },
    queues: {},
    approvals: [],
    questions: [],
    retries: [],
    processes: [],
    skills: []
  }
}

for (const when of ['depois', 'antes'] as const)
  test(`visualizador: snapshot atrasado de um host antigo com o draft encerrado, chegando ${when} da mensagem — não volta à tela`, async () => {
    const p = await pair(false)
    const { acc, t0 } = await streamFirst(p)
    const id = randomUUID()
    const host = p.B.eng.host as any
    const m = host.mirrors.get(p.chatId)
    const stale = { ...firstResponse().drafts.at(-1)! }
    delete stale.reasoningStartedAt
    delete stale.reasoningEndedAt
    commit(p, acc, id)
    if (when === 'antes') {
      await waitFor(() => m.ended.get(p.sessionId)?.length, 'B recebe o draft.end')
      host.applyStream(p.chatId, m, 'snapshot', snapshotOf(p.sessionId, stale))
    }
    await waitFor(() => gotMessage(p.B, id), 'B recebe a mensagem')
    if (when === 'depois') host.applyStream(p.chatId, m, 'snapshot', snapshotOf(p.sessionId, stale))
    // e o snapshot seguinte (sem draft) também não deixa nada
    host.applyStream(p.chatId, m, 'snapshot', snapshotOf(p.sessionId, null))
    await sleep(100)
    checkScreen(p, id, t0)
  })
