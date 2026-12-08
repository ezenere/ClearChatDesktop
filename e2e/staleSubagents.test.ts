// Subagentes parados há mais de 30 dias apagam-se sozinhos (pedido do usuário 2026-12-08, item D).
// A ESCOLHA é pura (src/main/agent/staleSubagents.ts) e roda sobre o banco: aqui, um SQLite em memória
// com o esquema real e dados inventados — cada condição da regra (idade, sessão ocupada, execução
// ativa, resultado pendente, chat de outro aparelho, profundidade) e a escolha das raízes. A exclusão
// em si (runner.purgeStaleSubagents → deleteSessionTrees) está em e2e/staleSubagentsRunner.test.ts.
// Rodar: npm run test:unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { SCHEMA } from '../src/main/dbSchema.ts'
import {
  BUSY_SESSION_STATUSES,
  findStaleSubagents,
  resultPending,
  STALE_SUBAGENT_MS
} from '../src/main/agent/staleSubagents.ts'

const DAY = 24 * 3_600_000
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0)

interface S {
  id: string
  parent?: string
  depth?: number
  status?: string
  /** Idade (ms) da criação e da última mensagem (sem `lastMsgAge`: nenhuma mensagem). */
  age: number
  lastMsgAge?: number
  chat?: string
}

function build(sessions: S[]): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(SCHEMA)
  for (const chat of new Set(sessions.map((s) => s.chat ?? 'c1')))
    db.prepare(
      'INSERT INTO chats (id, title, config_json, main_session_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(chat, chat, '{}', null, 0, 0)
  // pais antes dos filhos
  const ordered = [...sessions].sort((a, b) => (a.depth ?? 0) - (b.depth ?? 0))
  let seq = 0
  for (const s of ordered) {
    db.prepare(
      `INSERT INTO sessions (id, chat_id, parent_session_id, parent_tool_call_id, depth, model, title, task, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'm', ?, NULL, ?, ?)`
    ).run(
      s.id,
      s.chat ?? 'c1',
      s.parent ?? null,
      s.parent ? `call_${s.id}` : null,
      s.depth ?? (s.parent ? 1 : 0),
      s.id,
      s.status ?? 'done',
      NOW - s.age
    )
    if (s.lastMsgAge !== undefined) {
      // uma antiga e a última
      for (const age of [s.lastMsgAge + DAY, s.lastMsgAge])
        db.prepare(
          'INSERT INTO messages (id, session_id, seq, message_json, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)'
        ).run(`m${++seq}`, s.id, seq, '{"role":"assistant","content":"x"}', '{}', NOW - age)
    }
  }
  return db
}

const base = {
  now: NOW,
  isRunning: (): boolean => false,
  hasPendingResult: (): boolean => false,
  isLocalChat: (): boolean => true
}
const roots = (
  db: Database.Database,
  over: Partial<Parameters<typeof findStaleSubagents>[0]> = {}
): string[] => findStaleSubagents({ conn: db, ...base, ...over }).map((r) => r.rootId)

const MAIN: S = { id: 'main', age: 99 * DAY, lastMsgAge: 0, status: 'idle' }
const old = (id: string, extra: Partial<S> = {}): S => ({
  id,
  parent: 'main',
  age: 60 * DAY,
  lastMsgAge: 45 * DAY,
  ...extra
})

test('idade: só o parado há MAIS de 30 dias (a última mensagem decide, não a criação)', () => {
  const db = build([
    MAIN,
    old('velho'), // 45 dias
    old('novo', { lastMsgAge: 29 * DAY }), // 29 dias
    old('limite', { lastMsgAge: 30 * DAY }), // exatamente 30 dias: ainda não passou
    old('passou', { lastMsgAge: 30 * DAY + 1 }), // 30 dias e 1 ms
    old('criado-velho-mexido-hoje', { age: 90 * DAY, lastMsgAge: 1000 })
  ])
  assert.deepEqual(roots(db).sort(), ['passou', 'velho'])
  assert.equal(STALE_SUBAGENT_MS, 30 * DAY)
})

test('sem nenhuma mensagem: vale a criação da sessão', () => {
  const db = build([
    MAIN,
    { id: 'vazio-velho', parent: 'main', age: 40 * DAY },
    { id: 'vazio-novo', parent: 'main', age: 2 * DAY }
  ])
  assert.deepEqual(roots(db), ['vazio-velho'])
})

test('a sessão principal (profundidade 0) nunca é escolhida, por mais velha que seja', () => {
  const db = build([{ id: 'main', age: 400 * DAY, lastMsgAge: 400 * DAY, status: 'idle' }])
  assert.deepEqual(roots(db), [])
})

test('atividade de um descendente conta para o subagente (a árvore inteira precisa estar parada)', () => {
  const db = build([
    MAIN,
    old('pai'),
    old('filho', { parent: 'pai', depth: 2, lastMsgAge: 2 * DAY }) // mexido há 2 dias
  ])
  assert.deepEqual(roots(db), [], 'o filho recente protege o pai e a si mesmo')
  const db2 = build([MAIN, old('pai'), old('filho', { parent: 'pai', depth: 2 })])
  assert.deepEqual(roots(db2), ['pai'], 'tudo parado: sai pela raiz, com a subárvore')
  assert.deepEqual(
    findStaleSubagents({ conn: db2, ...base })[0].ids.sort(),
    ['filho', 'pai'],
    'a subárvore vai junto'
  )
})

test('o que está rodando ou esperando não sai — cada status ocupado, mesmo parado há meses', () => {
  for (const status of BUSY_SESSION_STATUSES) {
    const db = build([MAIN, old('x', { status })])
    assert.deepEqual(roots(db), [], status)
  }
  assert.deepEqual([...BUSY_SESSION_STATUSES].sort(), [
    'awaiting_approval',
    'awaiting_input',
    'awaiting_retry',
    'running',
    'waiting'
  ])
  for (const status of ['idle', 'done', 'error', 'interrupted']) {
    const db = build([MAIN, old('x', { status })])
    assert.deepEqual(roots(db), ['x'], status)
  }
  // um descendente ocupado protege o pai
  const db = build([MAIN, old('pai'), old('neto', { parent: 'pai', depth: 2, status: 'waiting' })])
  assert.deepEqual(roots(db), [])
})

test('execução ativa neste processo (mesmo com o status no banco parado) não sai', () => {
  const db = build([MAIN, old('a'), old('b')])
  assert.deepEqual(roots(db, { isRunning: (id) => id === 'a' }), ['b'])
  const db2 = build([MAIN, old('pai'), old('neto', { parent: 'pai', depth: 2 })])
  assert.deepEqual(roots(db2, { isRunning: (id) => id === 'neto' }), [])
})

test('resultado pendente (o pai ainda não recebeu) não sai; entregue ou sem resultado, sai', () => {
  const db = build([MAIN, old('a'), old('b'), old('c')])
  assert.deepEqual(roots(db, { hasPendingResult: (id) => id === 'b' }).sort(), ['a', 'c'])
  const db2 = build([MAIN, old('pai'), old('neto', { parent: 'pai', depth: 2 })])
  assert.deepEqual(
    roots(db2, { hasPendingResult: (id) => id === 'neto' }),
    [],
    'pendente num descendente também protege'
  )
})

test('chat de outro computador não sai (dois aparelhos não apagam o mesmo); decide por chat', () => {
  const db = build([
    { id: 'main', age: 99 * DAY, lastMsgAge: 0, status: 'idle', chat: 'aqui' },
    { id: 'main2', age: 99 * DAY, lastMsgAge: 0, status: 'idle', chat: 'la' },
    old('s-aqui', { chat: 'aqui' }),
    old('s-la', { chat: 'la', parent: 'main2' })
  ])
  assert.deepEqual(roots(db, { isLocalChat: (c) => c === 'aqui' }), ['s-aqui'])
  assert.deepEqual(roots(db, { isLocalChat: () => false }), [])
  // sem certeza de quem hospeda (a consulta falha): não apaga
  assert.deepEqual(
    roots(db, {
      isLocalChat: () => {
        throw new Error('sync ainda não carregou')
      }
    }),
    []
  )
  // a consulta é por chat, uma vez só
  const asked: string[] = []
  roots(db, {
    isLocalChat: (c) => {
      asked.push(c)
      return true
    }
  })
  assert.deepEqual(asked.sort(), ['aqui', 'la'])
})

test('raízes: o pai com atividade própria recente fica e o filho parado sai sozinho; irmãos independentes', () => {
  const db = build([
    MAIN,
    old('pai', { lastMsgAge: 1 * DAY }), // o pai foi retomado ontem
    old('filho-parado', { parent: 'pai', depth: 2, lastMsgAge: 50 * DAY }),
    old('irmao-novo', { lastMsgAge: 3 * DAY }),
    old('irmao-velho', { lastMsgAge: 99 * DAY })
  ])
  // o pai tem atividade recente (a própria): fica; o filho dele, parado, sai como raiz; o irmão velho também
  assert.deepEqual(roots(db).sort(), ['filho-parado', 'irmao-velho'])
})

test('uma raiz só por árvore parada (pai e filhos não aparecem duas vezes)', () => {
  const db = build([
    MAIN,
    old('a'),
    old('a1', { parent: 'a', depth: 2 }),
    old('a2', { parent: 'a', depth: 2 })
  ])
  const found = findStaleSubagents({ conn: db, ...base })
  assert.equal(found.length, 1)
  assert.equal(found[0].rootId, 'a')
  assert.deepEqual(found[0].ids.sort(), ['a', 'a1', 'a2'])
  assert.equal(found[0].chatId, 'c1')
})

test('um banco sem sessões não escolhe nada; maxIdleMs é configurável', () => {
  assert.deepEqual(roots(build([])), [])
  const db = build([MAIN, old('x', { lastMsgAge: 5 * DAY })])
  assert.deepEqual(roots(db), [])
  assert.deepEqual(roots(db, { maxIdleMs: 3 * DAY }), ['x'])
})

test('resultPending: execução em andamento, callback por enviar ou na fila do pai = pendente', () => {
  const done = { dropped: false, outcome: { kind: 'final' }, claimed: false, callbackSent: true }
  assert.equal(resultPending('s', undefined, []), false, 'sem execução registrada')
  assert.equal(resultPending('s', done, []), false, 'entregue (callback enviado)')
  assert.equal(resultPending('s', { ...done, callbackSent: false, claimed: true }, []), false)
  assert.equal(
    resultPending('s', { ...done, outcome: undefined, callbackSent: false }, []),
    true,
    'ainda rodando'
  )
  assert.equal(
    resultPending('s', { ...done, callbackSent: false }, []),
    true,
    'terminou, sem callback'
  )
  assert.equal(
    resultPending('s', { ...done, callbackSent: false, dropped: true }, []),
    false,
    'apagada: nenhum callback'
  )
  const q = (kind: string, sub: string): { meta: { kind: string; subSessionId: string } } => ({
    meta: { kind, subSessionId: sub }
  })
  assert.equal(
    resultPending('s', done, [q('subagent-callback', 's')]),
    true,
    'callback ainda na fila do pai'
  )
  assert.equal(resultPending('s', done, [q('subagent-callback', 'outro')]), false)
  assert.equal(resultPending('s', done, [q('inter-chat', 's')]), false)
  assert.equal(resultPending('s', done, [{}]), false, 'item sem meta')
})
