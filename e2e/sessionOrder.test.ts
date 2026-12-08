// Ordem do seletor de sessões (src/renderer/src/lib/sessionOrder.ts — pedido do usuário 2026-12-08):
// mais recentes primeiro e os parados há mais de 24 h num grupo "Mais antigos".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Session, SessionStatus } from '../src/shared/types.ts'
import { inSubtree, orderSessions, OLD_SESSION_MS } from '../src/renderer/src/lib/sessionOrder.ts'

const NOW = Date.parse('2026-12-08T04:00:00Z')
const H = 3_600_000

const sess = (
  id: string,
  parent: string | null,
  depth: 0 | 1 | 2,
  createdAt: number,
  status: SessionStatus = 'done'
): Session => ({
  id,
  chatId: 'c1',
  parentSessionId: parent,
  parentToolCallId: null,
  depth,
  model: 'm',
  title: id,
  task: null,
  status,
  createdAt
})

const busy = (s: Session): boolean =>
  ['running', 'waiting', 'awaiting_approval', 'awaiting_input', 'awaiting_retry'].includes(s.status)
const ids = (l: Session[]): string[] => l.map((s) => s.id)

test('seletor de sessões: principal no topo, mais recentes primeiro pela atividade da subárvore', () => {
  const list = [
    sess('main', null, 0, NOW - 100 * H),
    sess('a', 'main', 1, NOW - 50 * H), // criado antes, mas com atividade recente
    sess('b', 'main', 1, NOW - 5 * H),
    sess('c', 'main', 1, NOW - 3 * H),
    sess('a1', 'a', 2, NOW - 49 * H),
    sess('a2', 'a', 2, NOW - 48 * H)
  ]
  const o = orderSessions(
    list,
    { a: NOW - 2 * H, b: NOW - 4 * H, c: NOW - 3 * H, a1: NOW - 1 * H },
    NOW,
    busy
  )
  assert.deepEqual(ids(o.roots), ['main'])
  // a: a subárvore teve atividade há 1 h (a1) → primeiro; depois c (3 h), b (4 h)
  assert.deepEqual(ids(o.recent), ['a', 'c', 'b'])
  assert.deepEqual(ids(o.old), [])
  // filhos também do mais recente ao mais antigo
  assert.deepEqual(ids(o.children.get('a') ?? []), ['a1', 'a2'])
  assert.equal(o.activityOf.get('a'), NOW - 1 * H)
})

test('seletor de sessões: parado há mais de 24 h vai para "Mais antigos"; ocupado nunca', () => {
  const list = [
    sess('main', null, 0, NOW - 100 * H),
    sess('velho', 'main', 1, NOW - 90 * H),
    sess('velho-mas-rodando', 'main', 1, NOW - 80 * H, 'running'),
    sess('pai-velho', 'main', 1, NOW - 70 * H),
    sess('neto-esperando', 'pai-velho', 2, NOW - 70 * H, 'awaiting_approval'),
    sess('pai-velho-2', 'main', 1, NOW - 60 * H),
    sess('neto-recente', 'pai-velho-2', 2, NOW - 60 * H),
    sess('exato-24h', 'main', 1, NOW - OLD_SESSION_MS),
    sess('novo', 'main', 1, NOW - 1 * H)
  ]
  const o = orderSessions(list, { 'neto-recente': NOW - 2 * H }, NOW, busy)
  assert.deepEqual(ids(o.recent), [
    'novo',
    'pai-velho-2', // atividade do neto (2 h)
    'exato-24h', // exatamente 24 h ainda não é antigo
    'pai-velho', // um descendente esperando aprovação
    'velho-mas-rodando'
  ])
  assert.deepEqual(ids(o.old), ['velho'])
})

test('seletor de sessões: sem atividade conhecida vale a criação; órfão conta como 1º nível; inSubtree', () => {
  const list = [
    sess('main', null, 0, NOW - 100 * H),
    sess('x', 'main', 1, NOW - 30 * H),
    sess('x1', 'x', 2, NOW - 29 * H),
    sess('orfao', 'sumiu', 1, NOW - 2 * H)
  ]
  const o = orderSessions(list, {}, NOW, busy)
  assert.deepEqual(ids(o.recent), ['orfao'])
  assert.deepEqual(ids(o.old), ['x'])
  // a sessão aberta dentro do grupo antigo (o seletor abre o grupo)
  assert.equal(inSubtree(o, list[1], 'x1'), true)
  assert.equal(inSubtree(o, list[1], 'orfao'), false)
  // lista só com a principal
  const solo = orderSessions([list[0]], {}, NOW, busy)
  assert.deepEqual([ids(solo.roots), ids(solo.recent), ids(solo.old)], [['main'], [], []])
})
