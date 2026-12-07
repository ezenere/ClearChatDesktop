/* eslint-disable @typescript-eslint/no-explicit-any */
// Aviso de interrupção (@shared/interrupted — pedido do usuário 2026-12-07): depois de uma parada
// manual, a request seguinte leva "[Interrompido manualmente pelo usuário]" no começo da mensagem do
// usuário seguinte ao trecho cortado — derivado do que fica gravado (`meta.interrupted` no parcial ou
// no MARCADOR da parada antes do texto — protocolo 1.21.0 §4.3.8: `content` = o próprio aviso,
// `kind: 'interrupt-notice'` —, `kind: 'tool-cancelled'` nos resultados), só na cópia enviada. Cobre:
// os três casos (texto parcial, parada antes do texto, tools canceladas), um aviso por trecho
// (barge-in da voz com tools), o marcador (e a resposta vazia antiga) fora da request, content em
// parts, trecho no fim (sem aviso; nota da prévia), a passagem pela fronteira de compactação, a
// request da compactação, Anthropic nativa, `needsInterruptMark` (quando o runner grava o marcador)
// e os outros leitores do histórico que ignoram o marcador (read_history, busca, extração de
// memórias, captura de contexto).
// Rodar: npm run test:unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  INTERRUPT_MARKER_META,
  INTERRUPT_NOTICE,
  interruptEnds,
  interruptMarkerMessage,
  interruptPending,
  isEmptyInterrupted,
  isInterruptMarker,
  needsInterruptMark,
  withInterruptNotices
} from '../src/shared/interrupted.ts'
import { buildRequest, sentMessages } from '../src/main/agent/request.ts'
import { buildCompactionRequest } from '../src/main/agent/compaction.ts'
import { describeMessage } from '../src/main/tools/history.ts'
import { searchableText } from '../src/main/searchIndex.ts'
import { extractionConversation } from '../src/main/memory/extraction.ts'
import { selectPending } from '../src/shared/contextCapture.ts'
import { DEFAULT_CHAT_CONFIG } from '../src/shared/defaults.ts'
import type { ApiMessage, Chat, MessageMeta, Provider, StoredMessage } from '../src/shared/types.ts'

let seq = 0
const sm = (message: ApiMessage, meta: MessageMeta = {}): StoredMessage => ({
  id: `m${++seq}`,
  sessionId: 's1',
  seq,
  message,
  meta,
  createdAt: seq
})
const user = (t: string, meta: MessageMeta = {}): StoredMessage =>
  sm({ role: 'user', content: t }, meta)
const reply = (t: string, meta: MessageMeta = {}): StoredMessage =>
  sm({ role: 'assistant', content: t }, meta)
const calls = (ids: string[], meta: MessageMeta = {}, text: string | null = null): StoredMessage =>
  sm(
    {
      role: 'assistant',
      content: text,
      tool_calls: ids.map((id) => ({
        id,
        type: 'function' as const,
        function: { name: 'shell', arguments: '{"command":"sleep 9"}' }
      }))
    },
    meta
  )
const result = (id: string, content: string, meta: MessageMeta = {}): StoredMessage =>
  sm({ role: 'tool', tool_call_id: id, content }, meta)
const cancelled = (id: string): StoredMessage =>
  result(id, '[Interrompido pelo usuário antes de concluir]', {
    synthetic: true,
    kind: 'tool-cancelled',
    toolStatus: 'cancelled'
  })
const textOf = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => p.text ?? '').join('') : ''
const notices = (msgs: { message: ApiMessage }[] | any[]): number =>
  msgs.filter((m: any) => textOf((m.message ?? m).content).includes(INTERRUPT_NOTICE)).length
const prefixed = (m: StoredMessage, text: string): void =>
  assert.equal(m.message.content, `${INTERRUPT_NOTICE}\n\n${text}`)
/** O marcador como o runner grava (parada antes de qualquer texto). */
const marker = (reasoning?: string, meta: MessageMeta = {}): StoredMessage =>
  sm(interruptMarkerMessage(reasoning), { ...INTERRUPT_MARKER_META, ...meta })

test('texto parcial interrompido: o aviso abre a mensagem seguinte do usuário; o parcial vai como está', () => {
  const h = [user('oi'), reply('Começando a respo', { interrupted: true }), user('continue')]
  const out = withInterruptNotices(h)
  assert.equal(out.length, 3)
  assert.equal(out[1], h[1], 'o parcial não muda')
  prefixed(out[2], 'continue')
  assert.equal(h[2].message.content, 'continue', 'a entrada não muda')
  assert.equal(notices(out), 1)
})

test('parada antes do texto: o marcador (content = o aviso) sai da request e o aviso vai na mensagem seguinte', () => {
  const mk = marker('pensando…', { model: 'm' })
  assert.deepEqual(mk.message, {
    role: 'assistant',
    content: INTERRUPT_NOTICE,
    reasoning: 'pensando…'
  })
  assert.equal(mk.meta.kind, 'interrupt-notice')
  assert.equal(mk.meta.interrupted, true)
  assert.equal(isInterruptMarker(mk), true)
  assert.equal(isEmptyInterrupted(mk), true)
  assert.equal('reasoning' in interruptMarkerMessage('  '), false, 'raciocínio vazio não vai')
  const h = [user('oi'), mk, user('outra coisa', { kind: 'forced' })]
  const out = withInterruptNotices(h)
  assert.deepEqual(
    out.map((m) => m.id),
    [h[0].id, h[2].id]
  )
  prefixed(out[1], 'outra coisa')
  assert.equal(out[1].meta.kind, 'forced', 'o meta da mensagem continua')
  assert.equal(notices(out), 1, 'o texto do marcador não vai junto')
  // marcador sem `interrupted` (outro escritor) ainda é trecho interrompido
  const bare = sm(interruptMarkerMessage(), { kind: 'interrupt-notice' })
  const o2 = withInterruptNotices([user('a'), bare, user('b')])
  assert.deepEqual(
    o2.map((m) => m.message.content),
    ['a', `${INTERRUPT_NOTICE}\n\nb`]
  )
})

test('resposta vazia interrompida (escritores antigos): reconhecida e fora da request como o marcador', () => {
  const empty = sm(
    { role: 'assistant', content: '', reasoning: 'pensando…' },
    { interrupted: true, model: 'm' }
  )
  assert.equal(isEmptyInterrupted(empty), true)
  assert.equal(isInterruptMarker(empty), false)
  const out = withInterruptNotices([user('oi'), empty, user('depois')])
  assert.equal(out.length, 2)
  prefixed(out[1], 'depois')
  // só espaço também é vazia; com tool_calls ou sem `interrupted`, não
  assert.equal(isEmptyInterrupted(reply('  ', { interrupted: true })), true)
  assert.equal(isEmptyInterrupted(reply('', {})), false)
  assert.equal(isEmptyInterrupted(calls(['x'], { interrupted: true })), false)
  assert.equal(isEmptyInterrupted(calls(['x'], { kind: 'interrupt-notice' })), false)
  assert.equal(isEmptyInterrupted(user('')), false)
})

test('tools canceladas: um aviso só, depois do último resultado do trecho', () => {
  const h = [
    user('rode'),
    calls(['a', 'b', 'c']),
    result('a', 'ok'),
    cancelled('b'),
    cancelled('c'),
    user('pare tudo')
  ]
  assert.deepEqual(interruptEnds(h), [4])
  const out = withInterruptNotices(h)
  assert.equal(notices(out), 1)
  prefixed(out[5], 'pare tudo')
  for (const i of [2, 3, 4]) assert.equal(out[i], h[i], 'os resultados não mudam')
})

test('barge-in da voz (resposta interrompida COM tools + resultado cancelado): um aviso por trecho', () => {
  const h = [
    user('olá'),
    calls(['t1'], { interrupted: true }, 'Vou ver…'),
    cancelled('t1'),
    user('espera'),
    reply('ok'),
    user('e agora?')
  ]
  const out = withInterruptNotices(h)
  assert.equal(notices(out), 1)
  prefixed(out[3], 'espera')
  assert.equal(out[5].message.content, 'e agora?')
})

test('vários trechos interrompidos: cada um com o seu aviso; sem interrupção → mesma referência', () => {
  const h = [
    user('a'),
    reply('x', { interrupted: true }),
    user('b'),
    reply('y'),
    user('c'),
    marker(),
    user('d')
  ]
  const out = withInterruptNotices(h)
  assert.equal(notices(out), 2)
  prefixed(out[2], 'b')
  prefixed(out[out.length - 1], 'd')
  const clean = [user('a'), reply('x'), user('b')]
  assert.equal(withInterruptNotices(clean), clean)
  assert.equal(interruptPending(clean), false)
})

test('content em parts: o aviso entra como a 1ª parte de texto', () => {
  const parts = [
    { type: 'text' as const, text: 'veja' },
    { type: 'image_url' as const, image_url: { url: 'clearchat-attachment://x' } }
  ]
  const h = [user('a'), marker(), sm({ role: 'user', content: parts })]
  const out = withInterruptNotices(h)
  assert.deepEqual(out[1].message.content, [{ type: 'text', text: INTERRUPT_NOTICE }, ...parts])
})

test('trecho no fim (sem mensagem depois): sem aviso — fica pendente para a próxima', () => {
  const h = [user('a'), calls(['t']), cancelled('t')]
  assert.equal(
    withInterruptNotices(h),
    h,
    'nada muda (a retomada da chamada de voz não ganha aviso)'
  )
  assert.equal(interruptPending(h), true)
  const e = [user('a'), marker()]
  assert.deepEqual(
    withInterruptNotices(e).map((m) => m.id),
    [e[0].id],
    'a vazia sai'
  )
  assert.equal(interruptPending(e), true)
  // outra resposta antes de uma mensagem do usuário: o aviso não tem onde ficar
  const odd = [user('a'), reply('x', { interrupted: true }), reply('y'), user('b')]
  assert.equal(notices(withInterruptNotices(odd)), 0)
})

test('fronteira de compactação: o aviso passa por ela e vai na 1ª mensagem do usuário depois', () => {
  const boundary = user('<conversation_summary>…</conversation_summary>', {
    synthetic: true,
    kind: 'compaction'
  })
  const out = withInterruptNotices([boundary, user('segue')], true)
  assert.equal(out[0], boundary, 'o resumo não leva o aviso')
  prefixed(out[1], 'segue')
  // sentMessages: o trecho interrompido ficou antes da fronteira (parou, compactou, mandou)
  const before = [user('a'), reply('parc', { interrupted: true })]
  const full = [...before, boundary, user('segue')]
  const sent = sentMessages(full)
  assert.deepEqual(
    sent.map((m) => m.id),
    [boundary.id, full[3].id]
  )
  prefixed(sent[1], 'segue')
  // trecho já com mensagem depois, antes da fronteira: nada passa
  const consumed = [user('a'), reply('p', { interrupted: true }), user('b'), reply('r'), boundary]
  assert.equal(notices(sentMessages([...consumed, user('c')])), 0)
})

test('needsInterruptMark: grava o marcador só quando nada registra a parada', () => {
  assert.equal(needsInterruptMark([user('a'), marker()]), false, 'já marcado')
  assert.equal(needsInterruptMark([]), false)
  assert.equal(needsInterruptMark([user('a')]), true, 'parou pensando (motor) ou compactando')
  assert.equal(
    needsInterruptMark([user('a'), calls(['t']), result('t', 'ok')]),
    true,
    'entre chamadas'
  )
  assert.equal(needsInterruptMark([user('a'), calls(['t']), cancelled('t')]), false, 'já cortado')
  assert.equal(needsInterruptMark([user('a'), reply('p', { interrupted: true })]), false)
  assert.equal(needsInterruptMark([user('a'), reply('fim')]), false, 'resposta completa')
})

// ---------------- request montada ----------------

const GEN: Provider = {
  id: 'p1',
  name: 'Genérico',
  kind: 'openai',
  baseUrl: 'https://llm.example.com/v1',
  apiKey: 'k',
  headers: {},
  createdAt: 0
}
const ANTH: Provider = {
  id: 'pa',
  name: 'Anthropic',
  baseUrl: 'https://api.anthropic.com/v1',
  apiKey: 'k',
  headers: {},
  kind: 'anthropic',
  createdAt: 0
}
const chat: Chat = {
  id: 'c1',
  title: '',
  mainSessionId: 's1',
  createdAt: 0,
  updatedAt: 0,
  config: {
    ...DEFAULT_CHAT_CONFIG('/work', { providerId: 'p1', model: 'm', systemPrompt: 'SYS' }),
    enabledTools: ['shell'],
    envInPrompt: false
  }
}
const env = { os: 'Linux 6.0 (x64)', shell: 'bash' }
const s0 = { id: 's1', depth: 0 as const, model: 'm' }

test('request OpenAI-compatible e Anthropic: o marcador não vai, nenhuma mensagem vazia, o aviso uma vez por parada', () => {
  const h = [
    user('primeira'),
    marker('r'),
    user('segunda'),
    calls(['t1', 't2'], {}, 'rodando'),
    result('t1', 'ok'),
    cancelled('t2'),
    user('terceira')
  ]
  const gen = buildRequest(chat, s0, h, GEN, env).body as any
  const msgs = gen.messages.filter((m: any) => m.role !== 'system')
  assert.ok(
    !msgs.some((m: any) => m.role === 'assistant' && !m.tool_calls && !textOf(m.content).trim()),
    'sem assistente vazio'
  )
  assert.equal(notices(msgs), 2)
  const users = msgs.filter((m: any) => m.role === 'user').map((m: any) => textOf(m.content))
  assert.deepEqual(users, [
    'primeira',
    `${INTERRUPT_NOTICE}\n\nsegunda`,
    `${INTERRUPT_NOTICE}\n\nterceira`
  ])
  const anth = buildRequest(
    { ...chat, config: { ...chat.config, providerId: 'pa' } },
    s0,
    h,
    ANTH,
    env
  ).body as any
  for (const m of anth.messages)
    assert.ok(
      (m.content as any[]).every((b) => b.type !== 'text' || b.text.trim()),
      'nenhum bloco de texto vazio'
    )
  const flat = JSON.stringify(anth.messages)
  assert.equal(flat.split(INTERRUPT_NOTICE).length - 1, 2)
  // alternância (a Anthropic exige): as duas mensagens do usuário seguidas viram uma
  for (let i = 1; i < anth.messages.length; i++)
    assert.notEqual(anth.messages[i].role, anth.messages[i - 1].role)
})

test('prévia: com a parada no fim, a nota avisa que o aviso vai na próxima mensagem', () => {
  const stopped = [user('a'), marker()]
  const r = buildRequest(chat, s0, stopped, GEN, env)
  assert.ok(r.notes?.some((n) => n.includes(INTERRUPT_NOTICE) && n.includes('próxima mensagem')))
  const after = buildRequest(chat, s0, [...stopped, user('b')], GEN, env)
  assert.ok(!after.notes?.some((n) => n.includes(INTERRUPT_NOTICE)), 'sem nota depois de mandar')
  assert.equal(notices((after.body as any).messages), 1, 'e o aviso no corpo')
})

test('compactação: parada no fim do que é resumido → o aviso abre o pedido de resumo', () => {
  const h = [user('a'), reply('resposta'), user('b'), reply('parc', { interrupted: true })]
  const r = buildCompactionRequest(
    chat,
    s0,
    h,
    GEN,
    'Resuma a conversa.',
    { mode: 'full', window: null } as any,
    env
  )
  const msgs = (r.body as any).messages
  assert.equal(notices(msgs), 1)
  assert.equal(textOf(msgs.at(-1).content), `${INTERRUPT_NOTICE}\n\nResuma a conversa.`)
  // a mensagem pendente (depois da parada) não entra no resumo — o aviso dela vai no turno
  const pend = [...h, user('c')]
  const r2 = buildCompactionRequest(
    chat,
    s0,
    pend,
    GEN,
    'Resuma a conversa.',
    { mode: 'full', window: null } as any,
    env
  )
  assert.equal(
    textOf((r2.body as any).messages.at(-1).content),
    `${INTERRUPT_NOTICE}\n\nResuma a conversa.`
  )
})

test('outros leitores do histórico ignoram o texto do marcador (read_history, busca, memórias, captura)', () => {
  const mk = marker('pensei', { model: 'm' })
  const h = [user('pergunta real'), mk, user('segunda pergunta'), reply('resposta de verdade')]
  // read_history: só a marca, sem o aviso como fala do assistente
  const d = describeMessage(mk, new Map(), false)
  assert.equal(d.text, '')
  assert.match(d.label, /interrompida/)
  // busca (índice FTS): nada a achar
  assert.deepEqual(searchableText(mk.message, mk.meta), { body: '', tool: '' })
  assert.equal(searchableText(h[3].message, h[3].meta).body, 'resposta de verdade')
  // extração de memórias: o aviso não aparece como "Assistente:"
  const conv = extractionConversation(h, 0, 'manual').text
  assert.ok(!conv.includes(INTERRUPT_NOTICE), conv)
  assert.match(conv, /Assistente: resposta de verdade/)
  // captura de contexto: o marcador não é fala do agente
  const sel = selectPending(h, undefined as any, 5)
  assert.ok(sel)
  assert.ok(!sel.agent.some((m) => m.id === mk.id))
})
