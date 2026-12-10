// Presença dos aparelhos (docs/SYNC_PROTOCOL.md §24, protocolo 1.29.0) — regras puras de
// src/shared/presence.ts: validação do estado, os avisos do host (§24.4) e o aviso dentro do app
// (§24.5). Rodar: npm run test:unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  attentionChanges,
  attentionText,
  normalizePresenceState,
  parseDevicePresence,
  pendingPresencePlan,
  PRESENCE_ID_MAX_CHARS,
  PRESENCE_MAX_ATTENTION,
  PRESENCE_MAX_CHATS,
  samePresence,
  someoneActive,
  turnEndPresencePlan,
  viewersOf,
  viewingChat,
  withoutViewers,
  type DevicePresence,
  type PresenceView
} from '../src/shared/presence.ts'

const dev = (id: string, over: Partial<DevicePresence> = {}): DevicePresence => ({
  device_id: id,
  name: id.toUpperCase(),
  online: true,
  active: true,
  chats: [],
  attention: [],
  at: '',
  ...over
})

const view = (over: Partial<PresenceView> = {}): PresenceView => ({
  hostPresent: false,
  hostChats: [],
  others: [],
  ...over
})

test('normalizePresenceState: ids válidos, sem repetição, nos tetos', () => {
  const long = 'x'.repeat(PRESENCE_ID_MAX_CHARS + 1)
  const s = normalizePresenceState({
    active: 'sim',
    chats: ['a', 'a', '', long, 3, ...Array.from({ length: 20 }, (_, i) => `c${i}`)],
    attention: [
      { chat_id: 'a', kind: 'approval', request_id: 'r1' },
      { chat_id: 'a', kind: 'approval', request_id: 'r1' },
      { chat_id: 'a', kind: 'reply', request_id: 'r2' },
      { chat_id: '', kind: 'question', request_id: 'r3' },
      null,
      ...Array.from({ length: 40 }, (_, i) => ({
        chat_id: 'b',
        kind: 'retry',
        request_id: `q${i}`
      }))
    ]
  })
  assert.equal(s.active, false, 'só true conta')
  assert.equal(s.chats.length, PRESENCE_MAX_CHATS)
  assert.deepEqual(s.chats.slice(0, 2), ['a', 'c0'])
  assert.equal(s.attention.length, PRESENCE_MAX_ATTENTION)
  assert.deepEqual(s.attention[0], { chat_id: 'a', kind: 'approval', request_id: 'r1' })
  assert.equal(s.attention[1].request_id, 'q0')
  assert.deepEqual(normalizePresenceState({}), { active: false, chats: [], attention: [] })
})

test('samePresence ignora a ordem; parseDevicePresence: offline zera as listas', () => {
  const a = normalizePresenceState({
    active: true,
    chats: ['x', 'y'],
    attention: [{ chat_id: 'x', kind: 'approval', request_id: 'r' }]
  })
  const b = normalizePresenceState({ ...a, chats: ['y', 'x'] })
  assert.ok(samePresence(a, b))
  assert.ok(!samePresence(a, { ...b, active: false }))
  assert.ok(!samePresence(a, { ...b, attention: [] }))
  assert.equal(parseDevicePresence({ name: 'x' }), null, 'sem device_id')
  const off = parseDevicePresence({
    device_id: 'd',
    name: 'PC',
    online: false,
    active: true,
    chats: ['x'],
    attention: [{ chat_id: 'x', kind: 'approval', request_id: 'r' }]
  })
  assert.deepEqual(
    { ...off, at: undefined },
    {
      device_id: 'd',
      name: 'PC',
      online: false,
      active: false,
      chats: [],
      attention: [],
      at: undefined
    }
  )
  assert.equal(parseDevicePresence({ device_id: 'd' })?.online, true, 'ausente = online')
})

test('vendo o chat / alguém ativo: o host conta só presente; outros só online e ativos', () => {
  assert.ok(viewingChat(view({ hostPresent: true, hostChats: ['c'] }), 'c'))
  assert.ok(!viewingChat(view({ hostPresent: false, hostChats: ['c'] }), 'c'), 'host ausente')
  assert.ok(viewingChat(view({ others: [dev('l', { chats: ['c'] })] }), 'c'))
  assert.ok(!viewingChat(view({ others: [dev('l', { chats: ['c'], active: false })] }), 'c'))
  assert.ok(!viewingChat(view({ others: [dev('l', { chats: ['c'], online: false })] }), 'c'))
  assert.deepEqual(
    viewersOf(view({ others: [dev('l', { chats: ['c'] }), dev('p', { chats: ['d'] })] }), 'c'),
    ['l']
  )
  assert.ok(someoneActive(view({ hostPresent: true })))
  assert.ok(someoneActive(view({ others: [dev('l')] })))
  assert.ok(
    !someoneActive(view({ others: [dev('l', { active: false }), dev('m', { online: false })] }))
  )
})

test('pendência (§24.4): vendo → vista; celular → na hora para ele; alguém ativo → espera; ninguém → na hora', () => {
  // o caso do Windows: VM ociosa (host ausente), o usuário no Linux pelo controle remoto
  const linuxOnChat = view({ others: [dev('linux', { chats: ['c'] })] })
  assert.deepEqual(pendingPresencePlan({ view: linuxOnChat, chatId: 'c', phoneOrigin: null }), {
    action: 'seen'
  })
  const linuxElsewhere = view({ others: [dev('linux', { chats: ['outro'] })] })
  assert.deepEqual(pendingPresencePlan({ view: linuxElsewhere, chatId: 'c', phoneOrigin: null }), {
    action: 'grace',
    to: 'all'
  })
  assert.deepEqual(
    pendingPresencePlan({ view: linuxElsewhere, chatId: 'c', phoneOrigin: 'phone' }),
    { action: 'now', to: ['phone'] },
    'turno do celular'
  )
  const nobody = view({ others: [dev('linux', { active: false })] })
  assert.deepEqual(pendingPresencePlan({ view: nobody, chatId: 'c', phoneOrigin: null }), {
    action: 'now',
    to: 'all'
  })
  // o celular com o chat aberto também conta como "vendo"
  const phoneOnChat = view({ others: [dev('phone', { chats: ['c'] })] })
  assert.deepEqual(pendingPresencePlan({ view: phoneOnChat, chatId: 'c', phoneOrigin: 'phone' }), {
    action: 'seen'
  })
})

test('fim do turno (§24.4): vendo → nada; celular → ele; ninguém ativo → todos; senão nada', () => {
  const base = { chatId: 'c', userStopped: false }
  assert.equal(
    turnEndPresencePlan({
      ...base,
      view: view({ others: [dev('l', { chats: ['c'] })] }),
      phoneOrigin: null
    }),
    null,
    'assistindo pelo controle remoto'
  )
  assert.deepEqual(
    turnEndPresencePlan({ ...base, view: view({ hostPresent: true }), phoneOrigin: 'p' }),
    ['p']
  )
  assert.equal(
    turnEndPresencePlan({ ...base, view: view({ hostPresent: true }), phoneOrigin: null }),
    null
  )
  assert.equal(
    turnEndPresencePlan({ ...base, view: view({ others: [dev('l')] }), phoneOrigin: null }),
    null,
    'alguém ativo em outro chat'
  )
  assert.equal(turnEndPresencePlan({ ...base, view: view(), phoneOrigin: null }), 'all')
  assert.equal(
    turnEndPresencePlan({ ...base, userStopped: true, view: view(), phoneOrigin: 'p' }),
    null
  )
})

test('withoutViewers: o celular que está vendo o chat sai dos destinos', () => {
  const v = view({ others: [dev('p1', { chats: ['c'] }), dev('p2')] })
  const o = { view: v, chatId: 'c', pushDevices: ['p1', 'p2'], self: 'host' }
  assert.deepEqual(withoutViewers('all', o), ['p2'])
  assert.deepEqual(withoutViewers(['p1', 'p2'], o), ['p2'])
  assert.equal(withoutViewers(['p1'], o), null)
  assert.equal(withoutViewers('all', { ...o, view: view() }), 'all', 'ninguém vendo: fica "all"')
  assert.equal(withoutViewers('all', { ...o, pushDevices: ['p1'] }), null)
})

test('aviso dentro do app (§24.5): texto e o que entrou/saiu do attention', () => {
  assert.equal(
    attentionText('approval', 'EZENERE-WIN', 'Análise'),
    'EZENERE-WIN está pedindo aprovação em “Análise”'
  )
  assert.equal(attentionText('question', 'PC', null), 'PC tem uma pergunta em um chat')
  assert.equal(
    attentionText('retry', ' ', ' '),
    'Outro dispositivo está esperando para tentar de novo em um chat'
  )
  const a = { chat_id: 'c', kind: 'approval' as const, request_id: 'r1' }
  const b = { chat_id: 'c', kind: 'question' as const, request_id: 'r2' }
  const r = attentionChanges([a], dev('w', { name: 'WIN', attention: [a, b] }))
  assert.deepEqual(r.added, [{ ...b, device_id: 'w', device_name: 'WIN' }])
  assert.deepEqual(r.removed, [])
  assert.deepEqual(attentionChanges([a, b], dev('w', { attention: [b] })).removed, ['r1'])
  assert.deepEqual(
    attentionChanges([a, b], dev('w', { online: false, attention: [a, b] })).removed,
    ['r1', 'r2'],
    'offline: tudo sai'
  )
})
