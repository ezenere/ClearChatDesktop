/* eslint-disable @typescript-eslint/no-explicit-any */
// Troca de modelo/provedor na conversa (protocolo 1.21.0, §4.3.8 — `MessageMeta.providerName`): onde
// aparece o separador "Agora: <modelo> · <provedor>" (`modelSwitchIds`, @shared/models — o celular
// e o site usam o mesmo). Cobre: nunca antes da 1ª resposta; troca de modelo; troca só de provedor
// (as duas com `providerName`) e mensagens antigas sem o campo; ids resolvidos dos motores de
// assinatura (`haiku` → `claude-haiku-…`) e dos provedores (data no fim) sem separador falso, com e
// sem `modelName`; o marcador da interrupção e a resposta vazia antiga (id do pedido) fora da
// comparação; só de exibição,
// compactação e mensagens sem `model` fora; o caso que motivou o pedido (gpt-6.2-sol no ChatGPT →
// Claude Opus 5.5 na Anthropic). `providerNameFor`: limpo e cortado.
// Rodar: npm run test:unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MODEL_NAME_MAX_CHARS,
  modelSwitchIds,
  providerNameFor,
  sameModelPair
} from '../src/shared/models.ts'
import { INTERRUPT_MARKER_META, interruptMarkerMessage } from '../src/shared/interrupted.ts'
import type { ApiMessage, MessageMeta, StoredMessage } from '../src/shared/types.ts'

let seq = 0
const sm = (message: ApiMessage, meta: MessageMeta = {}): StoredMessage => ({
  id: `m${++seq}`,
  sessionId: 's1',
  seq,
  message,
  meta,
  createdAt: seq
})
const user = (t = 'oi'): StoredMessage => sm({ role: 'user', content: t })
const reply = (meta: MessageMeta, t = 'resposta'): StoredMessage =>
  sm({ role: 'assistant', content: t }, meta)
const ids = (path: StoredMessage[]): string[] => [...modelSwitchIds(path)]

test('nunca antes da 1ª resposta; troca de modelo no meio → separador na 1ª do modelo novo', () => {
  const a1 = reply({ model: 'acme/m1', providerName: 'Acme' })
  const a2 = reply({ model: 'acme/m1', providerName: 'Acme' })
  const b1 = reply({ model: 'acme/m2', providerName: 'Acme' })
  const b2 = reply({ model: 'acme/m2', providerName: 'Acme' })
  const path = [user(), a1, user(), a2, user(), b1, user(), b2]
  assert.deepEqual(ids(path), [b1.id])
  assert.deepEqual(ids([user(), a1]), [])
  assert.deepEqual(ids([]), [])
})

test('troca só de provedor: conta quando as duas têm providerName; antigas sem o campo não geram', () => {
  const or = reply({ model: 'claude-x', providerName: 'OpenRouter' })
  const an = reply({ model: 'claude-x', providerName: 'Anthropic' })
  assert.deepEqual(ids([user(), or, user(), an]), [an.id])
  const old = reply({ model: 'claude-x' })
  const now = reply({ model: 'claude-x', providerName: 'Anthropic' })
  assert.deepEqual(
    ids([user(), old, user(), now]),
    [],
    'antiga sem providerName: só o modelo conta'
  )
  assert.equal(sameModelPair({ model: 'a' }, { model: 'a', providerName: 'P' }), true)
})

test('ids resolvidos (motores de assinatura, snapshots com data): sem separador falso', () => {
  // com o nome nas duas: o nome é o do modelo pedido (cachedModelName), o id é o resolvido
  const h1 = reply({ model: 'haiku', modelName: 'Haiku', providerName: 'Claude Code' })
  const h2 = reply({
    model: 'claude-haiku-4-5-20251001',
    modelName: 'Haiku',
    providerName: 'Claude Code'
  })
  assert.deepEqual(ids([user(), h1, user(), h2]), [])
  // lista fria numa delas (sem o nome): o id respondido é o mesmo nas duas
  const r1 = reply({ model: 'claude-haiku-4-5-20251001', modelName: 'Haiku 4.5' })
  const r2 = reply({ model: 'claude-haiku-4-5-20251001' })
  assert.deepEqual(ids([user(), r1, user(), r2]), [])
  // provedor que devolve o snapshot datado
  const g1 = reply({ model: 'gpt-4o-2024-08-06', modelName: 'GPT-4o', providerName: 'OpenAI' })
  const g2 = reply({ model: 'gpt-4o-2024-08-06', providerName: 'OpenAI' })
  assert.deepEqual(ids([user(), g1, user(), g2]), [])
})

test('marcador da interrupção (texto = o aviso, id do pedido) e a resposta vazia antiga não entram na comparação', () => {
  const a1 = reply({ model: 'claude-haiku-4-5-20251001', providerName: 'Claude Code' })
  // o marcador como o runner grava (protocolo 1.21.0 §4.3.8): tem texto, mas é o aviso
  const mk = sm(interruptMarkerMessage(), {
    ...INTERRUPT_MARKER_META,
    model: 'haiku',
    providerName: 'Claude Code'
  })
  const stop = sm(
    { role: 'assistant', content: '' },
    { interrupted: true, model: 'haiku', providerName: 'Claude Code' }
  )
  const a2 = reply({ model: 'claude-haiku-4-5-20251001', providerName: 'Claude Code' })
  assert.deepEqual(ids([user(), a1, user(), mk, user(), a2]), [])
  assert.deepEqual(ids([user(), a1, user(), stop, user(), a2]), [])
  // nem um marcador de OUTRO modelo gera separador (só exibição da parada)
  const other = sm(interruptMarkerMessage(), { ...INTERRUPT_MARKER_META, model: 'outro' })
  assert.deepEqual(ids([user(), a1, user(), other, user(), a2]), [])
  // o parcial com texto entra (o id dele é o que o provedor devolveu)
  const part = reply(
    { model: 'outro', providerName: 'Claude Code', interrupted: true },
    'meio caminho'
  )
  assert.deepEqual(ids([user(), a1, user(), part]), [part.id])
  // só tool calls também é resposta
  const tc = sm(
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 't', type: 'function', function: { name: 'shell', arguments: '{}' } }]
    },
    { model: 'outro', providerName: 'Claude Code' }
  )
  assert.deepEqual(ids([user(), a1, user(), tc]), [tc.id])
})

test('fora da comparação: erro, extração de memórias, marcador da chamada, compactação, sem model', () => {
  const a = reply({ model: 'm1', providerName: 'P' })
  const err = sm(
    { role: 'assistant', content: 'Erro HTTP 500' },
    { kind: 'error', synthetic: true, error: 'x', model: 'm9' }
  )
  const ext = sm({ role: 'assistant', content: '' }, {
    kind: 'memory-extraction',
    synthetic: true,
    model: 'm9'
  } as any)
  const mark = sm(
    { role: 'assistant', content: 'Chamada de voz iniciada' },
    { kind: 'voice-call', synthetic: true }
  )
  const comp = sm(
    { role: 'user', content: '<conversation_summary>…' },
    { kind: 'compaction', synthetic: true, model: 'm9', providerName: 'Q' }
  )
  const noModel = reply({})
  const b = reply({ model: 'm1', providerName: 'P' })
  assert.deepEqual(ids([user(), a, err, ext, mark, comp, noModel, user(), b]), [])
})

test('o caso do pedido: respostas antigas do gpt-6.2-sol (sem os campos) → Claude Opus 5.5 na Anthropic', () => {
  const old = Array.from({ length: 3 }, () => reply({ model: 'gpt-6.2-sol' }))
  const err = sm(
    { role: 'assistant', content: 'falhou' },
    { kind: 'error', synthetic: true, error: 'falhou' }
  )
  const opus = reply({
    model: 'claude-opus-5-5',
    modelName: 'Claude Opus 5.5',
    providerName: 'Anthropic'
  })
  const opus2 = reply({
    model: 'claude-opus-5-5',
    modelName: 'Claude Opus 5.5',
    providerName: 'Anthropic'
  })
  const path = [
    user(),
    old[0],
    user(),
    old[1],
    user(),
    old[2],
    user(),
    err,
    user(),
    opus,
    user(),
    opus2
  ]
  assert.deepEqual(ids(path), [opus.id])
})

test('providerNameFor: limpo e cortado; vazio → undefined', () => {
  assert.equal(providerNameFor('  Open   Router '), 'Open Router')
  assert.equal(providerNameFor(''), undefined)
  assert.equal(providerNameFor(null), undefined)
  assert.equal(providerNameFor('p'.repeat(100)), 'p'.repeat(MODEL_NAME_MAX_CHARS))
  assert.equal(Array.from(providerNameFor('😀'.repeat(70))!).length, MODEL_NAME_MAX_CHARS)
})
