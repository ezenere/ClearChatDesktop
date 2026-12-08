/* eslint-disable @typescript-eslint/no-explicit-any */
// Protocolo 1.23.0 (§4.3.8 "Troca de modelo no contexto" e "Falha do provedor" — pedido do usuário
// 2026-12-07): avisos derivados SÓ na cópia enviada ao modelo (@shared/modelNotices) e a
// classificação da falha (@shared/providerFailure). Cobre: texto exato dos avisos (nome/id,
// provedor ausente), pontos de troca (começo da mensagem do usuário; fim do último resultado de
// tool numa troca no meio do turno), a chamada em curso (mesmo lugar e mesmo texto antes/depois de
// gravar a resposta), compactação, sessão sem resposta anterior; avisos de falha (crédito, limite
// com/sem volta, janela, ordem com interrupção + troca + notas da chamada na mesma mensagem, outra
// resposta no meio não anula, fronteira); o classificador com textos reais (Anthropic 400, OpenRouter
// 402, OpenAI insufficient_quota, Claude Code "hit your 5-hour limit · resets 9:50pm (…)", ChatGPT,
// Antigravity; 429 comum = nada); o resultado do delegate_task/callback com falha; a request de cada
// conversor (OpenAI-compatible, Anthropic, Responses do ChatGPT, Claude Code, Antigravity) e, com o
// `claude` FALSO, o que vai à sessão importada e ao stdin numa troca no meio do turno.
// Nada chama modelo de verdade. Rodar: npm run test:unit
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as pjoin, resolve as presolve } from 'node:path'
import {
  ENGINE_CONTINUE_TEXT,
  failureNoticeText,
  failureNoticesAhead,
  failurePhrase,
  formatResetAt,
  modelRefText,
  modelSwitchNotice,
  modelSwitchTargets,
  sameCallPair,
  switchMessage,
  SWITCH_MESSAGE_SUFFIX,
  withFailureNotices,
  withModelSwitchNotices
} from '../src/shared/modelNotices.ts'
import {
  classifyProviderFailure,
  limitFromQuota,
  parseProviderFailure,
  resetFromText,
  withQuotaHint
} from '../src/shared/providerFailure.ts'
import { INTERRUPT_NOTICE } from '../src/shared/interrupted.ts'
import { CALL_START_NOTE } from '../src/shared/voiceCallMarks.ts'
import { chatgptUsageLimitText } from '../src/shared/chatgpt.ts'
import { buildRequest, sentMessages, setModelInfoSource } from '../src/main/agent/request.ts'
import { buildCompactionRequest } from '../src/main/agent/compaction.ts'
import { LlmHttpError, newAccumulator, streamChat } from '../src/main/agent/llm.ts'
import { delegateErrorText, delegateFailureText } from '../src/main/tools/models.ts'
import { callbackText } from '../src/main/agent/subagents.ts'
import { engineInput } from '../src/main/engines/antigravity.ts'
import { engineTail, runClaudeTurn } from '../src/main/engines/claudeTurn.ts'
import { claudeProjectsDir } from '../src/main/engines/claudeCode.ts'
import { mcpBridge } from '../src/main/engines/bridge.ts'
import { DEFAULT_CHAT_CONFIG } from '../src/shared/defaults.ts'
import type { ApiMessage, Chat, MessageMeta, Provider, StoredMessage } from '../src/shared/types.ts'

after(() => mcpBridge.close())

const TZ = 'America/Sao_Paulo'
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
const calls = (ids: string[], meta: MessageMeta = {}): StoredMessage =>
  sm(
    {
      role: 'assistant',
      content: null,
      tool_calls: ids.map((id) => ({
        id,
        type: 'function' as const,
        function: { name: 'shell', arguments: '{"command":"ls"}' }
      }))
    },
    meta
  )
const result = (id: string, content: any): StoredMessage =>
  sm({ role: 'tool', tool_call_id: id, content }, { toolStatus: 'ok' })
const errorMsg = (meta: MessageMeta): StoredMessage =>
  sm(
    { role: 'assistant', content: 'Erro HTTP 402: Insufficient credits' },
    { synthetic: true, kind: 'error', error: 'Erro HTTP 402: Insufficient credits', ...meta }
  )
const textOf = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => p.text ?? '').join('') : ''

/** Par A (com nome) e par B (sem nome). */
const A = { model: 'anthropic/claude-x', modelName: 'Claude X', providerName: 'OpenRouter' }
const B = { model: 'gpt-y', providerName: 'OpenAI' }
const A_TO_B =
  '[Troca de modelo: agora responde gpt-y pelo provedor "OpenAI"; antes era Claude X (anthropic/claude-x) pelo provedor "OpenRouter".]'

const credit = {
  failure: { kind: 'credit' as const },
  model: 'pobre/m',
  providerName: 'Conta Pobre'
}
const CREDIT = '[Sem crédito no provedor "Conta Pobre": a chamada a pobre/m falhou.]'

// ---------------- textos ----------------

test('troca: texto exato — nome (id) ou só o id; provedor ausente sai', () => {
  assert.equal(modelRefText('gpt-y'), 'gpt-y')
  assert.equal(modelRefText('gpt-y', 'gpt-y'), 'gpt-y', 'nome igual ao id não repete')
  assert.equal(modelRefText('anthropic/claude-x', 'Claude X'), 'Claude X (anthropic/claude-x)')
  assert.equal(modelSwitchNotice(A, B), A_TO_B)
  assert.equal(
    modelSwitchNotice({ model: 'antigo' }, B),
    '[Troca de modelo: agora responde gpt-y pelo provedor "OpenAI"; antes era antigo.]',
    'mensagem antiga sem providerName'
  )
  // id pedido lembrado pelo host (apelido → id resolvido)
  assert.equal(
    modelSwitchNotice(
      { model: 'claude-opus-5-5', modelName: 'Opus 5.5', providerName: 'CC' },
      B,
      (p) => (p.model === 'claude-opus-5-5' ? 'opus' : undefined)
    ),
    '[Troca de modelo: agora responde gpt-y pelo provedor "OpenAI"; antes era Opus 5.5 (opus) pelo provedor "CC".]'
  )
})

test('falha: texto exato — crédito, limite com volta (fuso), sem volta, janela, nomes ausentes', () => {
  const at = Date.UTC(2026, 11, 8, 0, 50) // 21:50 de 07/12 em São Paulo (UTC−3)
  assert.equal(formatResetAt(at, TZ), '21:50 de 07/12/2026 (America/Sao_Paulo)')
  assert.equal(formatResetAt(at, 'UTC'), '00:50 de 08/12/2026 (UTC)')
  assert.equal(
    failureNoticeText({
      failure: { kind: 'credit' },
      model: 'pobre/m',
      providerName: 'Conta Pobre'
    }),
    '[Sem crédito no provedor "Conta Pobre": a chamada a pobre/m falhou.]'
  )
  assert.equal(
    failureNoticeText(
      {
        failure: { kind: 'limit', resetsAt: at, window: '5 h' },
        model: 'opus',
        modelName: 'Opus 5.5',
        providerName: 'Claude Code'
      },
      TZ
    ),
    '[Limite de uso atingido no provedor "Claude Code" (janela de 5 h): a chamada a Opus 5.5 (opus) falhou; o limite volta às 21:50 de 07/12/2026 (America/Sao_Paulo).]'
  )
  assert.equal(
    failureNoticeText({ failure: { kind: 'limit' }, model: 'gpt-5', providerName: 'ChatGPT' }),
    '[Limite de uso atingido no provedor "ChatGPT": a chamada a gpt-5 falhou.]'
  )
  assert.equal(
    failureNoticeText({ failure: { kind: 'credit' } }),
    '[Sem crédito: a chamada falhou.]',
    'sem provedor nem modelo (outro escritor)'
  )
  assert.equal(failureNoticeText({ model: 'x' }), null)
  assert.equal(
    failurePhrase({ failure: { kind: 'credit' }, model: 'm', providerName: 'P' }),
    'Sem crédito no provedor "P": a chamada a m falhou.'
  )
  assert.deepEqual(parseProviderFailure({ kind: 'limit', resetsAt: 5, window: ' 5 h ' }), {
    kind: 'limit',
    resetsAt: 5,
    window: '5 h'
  })
  assert.equal(parseProviderFailure({ kind: 'rate' }), undefined)
})

// ---------------- troca de modelo ----------------

test('troca gravada: o aviso abre a mensagem do usuário antes da resposta do modelo novo', () => {
  const h = [user('u1'), reply('a', A), user('u2'), reply('b', B), user('u3'), reply('b2', B)]
  const out = withModelSwitchNotices(h, h)
  assert.equal(out[2].message.content, `${A_TO_B}\n\nu2`)
  for (const i of [0, 1, 3, 4, 5]) assert.equal(out[i], h[i], 'o resto não muda')
  assert.equal(h[2].message.content, 'u2', 'a entrada não muda')
  // sem troca: mesma referência
  const same = [user('u1'), reply('a', A), user('u2'), reply('a2', A)]
  assert.equal(withModelSwitchNotices(same, same), same)
  // parts: parte de texto separada no começo
  const parts = [{ type: 'text' as const, text: 'veja' }]
  const hp = [user('u1'), reply('a', A), sm({ role: 'user', content: parts }), reply('b', B)]
  assert.deepEqual(withModelSwitchNotices(hp, hp)[2].message.content, [
    { type: 'text', text: A_TO_B },
    ...parts
  ])
})

test('troca no meio do turno: mensagem do usuário NOVA logo depois dos resultados de tool, nunca dentro deles', () => {
  const h = [
    user('u1'),
    calls(['t1', 't2'], A),
    result('t1', 'saída 1'),
    result('t2', 'saída 2'),
    reply('b', B)
  ]
  const out = withModelSwitchNotices(h, h)
  assert.deepEqual(
    out.map((m) => m.id),
    [h[0].id, h[1].id, h[2].id, h[3].id, `${h[3].id}${SWITCH_MESSAGE_SUFFIX}`, h[4].id]
  )
  for (const i of [0, 1, 2, 3]) assert.equal(out[i], h[i], 'os resultados não mudam')
  assert.deepEqual(out[4], switchMessage(h[3], A_TO_B))
  assert.deepEqual(out[4].message, { role: 'user', content: A_TO_B })
  assert.equal(out[4].meta.synthetic, true)
  // resultado com mídia: intacto também
  const media = [
    { type: 'text' as const, text: 'leu' },
    { type: 'image_url' as const, image_url: { url: 'clearchat-attachment://x' } }
  ]
  const hm = [user('u1'), calls(['t1'], A), result('t1', media), reply('b', B)]
  const om = withModelSwitchNotices(hm, hm)
  assert.deepEqual(om[2].message.content, media)
  assert.equal(om[3].message.content, A_TO_B)
  // só de exibição entre os resultados e a resposta: a mensagem vai logo antes da resposta
  const hx = [user('u1'), calls(['t1'], A), result('t1', 'ok'), errorMsg({}), reply('b', B)]
  assert.deepEqual(
    withModelSwitchNotices(hx, hx).map((m) => m.id),
    [hx[0].id, hx[1].id, hx[2].id, hx[3].id, `${hx[2].id}${SWITCH_MESSAGE_SUFFIX}`, hx[4].id]
  )
  // erro (só exibição) entre a mensagem do usuário e a resposta nova: o lugar é a do usuário
  const he = [user('u1'), reply('a', A), user('u2'), errorMsg({}), reply('b', B)]
  assert.equal(withModelSwitchNotices(he, he)[2].message.content, `${A_TO_B}\n\nu2`)
})

test('troca no meio do turno: a falha de um erro entre os resultados e a resposta nova e a interrupção caem na mesma mensagem, na ordem', () => {
  const h = [
    user('u1'),
    calls(['t1', 't2'], A),
    result('t1', 'ok'),
    sm(
      {
        role: 'tool',
        tool_call_id: 't2',
        content: '[Interrompido pelo usuário antes de concluir]'
      },
      { synthetic: true, kind: 'tool-cancelled', toolStatus: 'cancelled' }
    ),
    errorMsg(credit)
  ]
  // chamada em curso no modelo B, depois de gravada
  const before = sentMessages(h, false, { current: B })
  const notice = before.at(-1)!
  assert.equal(notice.id, `${h[3].id}${SWITCH_MESSAGE_SUFFIX}`)
  assert.equal(notice.message.content, [CREDIT, INTERRUPT_NOTICE, A_TO_B].join('\n\n'))
  for (const m of before)
    if (m.message.role === 'tool')
      assert.ok(
        !textOf(m.message.content).includes('['.concat('Troca')),
        'nada dentro do resultado'
      )
  const after = sentMessages([...h, reply('b', B)], false, { current: B })
  assert.deepEqual(after.slice(0, before.length), before, 'mesmo prefixo antes e depois de gravar')
})

test('chamada em curso: o aviso vai onde ficará depois de gravar a resposta — mesmo lugar e mesmo texto', () => {
  // mensagem do usuário
  const h = [user('u1'), reply('a', A), user('u2')]
  const before = withModelSwitchNotices(h, h, { current: B })
  assert.equal(before[2].message.content, `${A_TO_B}\n\nu2`)
  // gravada: o provedor respondeu com o id datado; o host lembra o pedido → mesmo texto
  const recorded = reply('b', { ...B, model: 'gpt-y-2026-12-01' })
  const h2 = [...h, recorded]
  const requested = (p: any): string | undefined =>
    p.model === 'gpt-y-2026-12-01' ? 'gpt-y' : undefined
  const after = withModelSwitchNotices(h2, h2, { current: B, requested })
  assert.equal(after[2].message.content, before[2].message.content, 'byte a byte igual (cache)')
  // sem a memória do host (app reiniciado): mesmo lugar, o id gravado no texto
  const cold = withModelSwitchNotices(h2, h2, { current: B })
  assert.match(
    textOf(cold[2].message.content),
    /agora responde gpt-y-2026-12-01 pelo provedor "OpenAI"/
  )
  // a chamada em curso do mesmo par (id pedido = o lembrado) → nada a mais
  assert.deepEqual(withModelSwitchNotices(h2, h2, { current: B, requested }), after)
  assert.equal(modelSwitchTargets(h2, { current: B, requested }).size, 1, 'só o ponto gravado')
  // no meio do turno: a mensagem nova no fim; gravada a resposta, a mesma mensagem no mesmo lugar
  const t = [user('u1'), calls(['t1'], A), result('t1', 'ok')]
  const mid = withModelSwitchNotices(t, t, { current: B })
  assert.equal(mid[2], t[2], 'o resultado não muda')
  assert.deepEqual(mid[3], switchMessage(t[2], A_TO_B))
  const t2 = [...t, reply('b', B)]
  const rec = withModelSwitchNotices(t2, t2, { current: B })
  assert.deepEqual(rec.slice(0, 4), mid, 'mesmo prefixo (cache)')
  assert.equal(rec[4], t2[3])
  assert.equal(rec.length, 5)
})

test('chamada em curso: mesmo par por apelido/snapshot não gera aviso; sessão sem resposta anterior também não', () => {
  const cc = { model: 'claude-opus-5-5', providerName: 'Claude Code' }
  assert.equal(sameCallPair(cc, { model: 'opus', providerName: 'Claude Code' }), true)
  assert.equal(sameCallPair({ model: 'gpt-4o-2024-08-06' }, { model: 'gpt-4o' }), true)
  assert.equal(sameCallPair(cc, { model: 'sonnet', providerName: 'Claude Code' }), false)
  assert.equal(sameCallPair(cc, { model: 'opus', providerName: 'Outro' }), false, 'provedor')
  assert.equal(
    sameCallPair({ ...cc, modelName: 'Opus 5.5' }, { model: 'opus', modelName: 'Opus 5.5' }),
    true,
    'nomes decidem'
  )
  assert.equal(
    sameCallPair(cc, { model: 'claude-opus-5-5' }, () => 'opus'),
    false,
    'com o id pedido lembrado, compara os pedidos'
  )
  const h = [user('u1'), reply('a', cc), user('u2')]
  assert.equal(
    withModelSwitchNotices(h, h, { current: { model: 'opus', providerName: 'Claude Code' } }),
    h
  )
  // subagente novo / 1ª chamada: sem resposta anterior
  const first = [user('tarefa')]
  assert.equal(withModelSwitchNotices(first, first, { current: B }), first)
  assert.equal(modelSwitchTargets(first, { current: B }).size, 0)
})

test('compactação: troca antes da fronteira não gera aviso; troca depois (anterior antes da fronteira) gera', () => {
  const boundary = user('<conversation_summary>…</conversation_summary>', {
    synthetic: true,
    kind: 'compaction'
  })
  const h = [
    user('u1'),
    reply('a', A),
    user('u2'),
    reply('b', B),
    boundary,
    user('u3'),
    reply('b2', B),
    user('u4')
  ]
  const sent = sentMessages(h)
  assert.deepEqual(
    sent.map((m) => m.id),
    [boundary.id, h[5].id, h[6].id, h[7].id]
  )
  assert.ok(!JSON.stringify(sent).includes('Troca de modelo'), 'a troca ficou antes da fronteira')
  // chamada em curso de volta ao A depois da fronteira: compara com a última resposta (B)
  const back = sentMessages(h, false, { current: A })
  assert.equal(
    back[3].message.content,
    `[Troca de modelo: agora responde Claude X (anthropic/claude-x) pelo provedor "OpenRouter"; antes era gpt-y pelo provedor "OpenAI".]\n\nu4`
  )
  // a anterior antes da fronteira, a resposta nova depois
  const h2 = [user('u1'), reply('a', A), boundary, user('u3'), reply('b', B)]
  assert.equal(sentMessages(h2)[1].message.content, `${A_TO_B}\n\nu3`)
})

// ---------------- falha do provedor ----------------

test('falha: o aviso abre a 1ª mensagem do usuário depois do erro; outra resposta no meio NÃO anula; um por erro', () => {
  const h = [user('u1'), errorMsg(credit), user('u2')]
  const out = withFailureNotices(h, h)
  assert.equal(out[2].message.content, `${CREDIT}\n\nu2`)
  // a resposta de outro provedor no meio (o usuário trocou e mandou de novo) não anula
  const h2 = [user('u1'), errorMsg(credit), reply('ok', B), user('u2')]
  assert.equal(withFailureNotices(h2, h2)[3].message.content, `${CREDIT}\n\nu2`)
  // dois erros → dois avisos, na ordem; erro sem failure não gera nada
  const lim = {
    failure: { kind: 'limit' as const },
    model: 'opus',
    providerName: 'Claude Code'
  }
  const h3 = [user('u1'), errorMsg(credit), errorMsg({}), errorMsg(lim), user('u2')]
  assert.equal(
    withFailureNotices(h3, h3)[4].message.content,
    `${CREDIT}\n\n[Limite de uso atingido no provedor "Claude Code": a chamada a opus falhou.]\n\nu2`
  )
  // erro no fim: sem lugar ainda (vai na próxima mensagem — nota da prévia)
  const tail = [user('u1'), errorMsg(credit)]
  assert.equal(withFailureNotices(tail, tail), tail)
  assert.deepEqual(failureNoticesAhead(tail), [CREDIT])
  assert.deepEqual(failureNoticesAhead(h), [])
})

test('falha: a fronteira de compactação não leva o aviso — vai na mensagem seguinte', () => {
  const boundary = user('<conversation_summary>…</conversation_summary>', {
    synthetic: true,
    kind: 'compaction'
  })
  const h = [user('u1'), reply('a', A), errorMsg(credit), boundary, user('u2')]
  const sent = sentMessages(h)
  assert.equal(sent[0].message.content, boundary.message.content)
  assert.equal(sent[1].message.content, `${CREDIT}\n\nu2`)
})

test('ordem na mesma mensagem: falha, interrupção, troca, notas da chamada, conteúdo; o arquivo selecionado no fim', () => {
  const mark = sm(
    { role: 'assistant', content: 'Chamada de voz iniciada' },
    { synthetic: true, kind: 'voice-call', voiceCall: { phase: 'start' } as any }
  )
  const h = [
    user('u1'),
    reply('a', A),
    user('u2'),
    reply('parcial', { ...A, interrupted: true }),
    errorMsg(credit),
    mark,
    user('u3', { openFile: { path: 'notas.md' } } as any)
  ]
  const sent = sentMessages(h, false, { current: B })
  const last = sent[sent.length - 1]
  const content = textOf(last.message.content)
  const expected = [CREDIT, INTERRUPT_NOTICE, A_TO_B, CALL_START_NOTE, 'u3'].join('\n\n')
  assert.ok(content.startsWith(expected), content)
  assert.match(content, /O usuário está com o arquivo notas\.md selecionado/)
  assert.ok(content.indexOf('notas.md') > content.indexOf('u3'), 'o arquivo selecionado no fim')
})

// ---------------- classificador (textos reais) ----------------

test('classificador: crédito nas APIs (Anthropic 400, OpenRouter 402, OpenAI insufficient_quota) e 429 comum = nada', () => {
  const anth =
    '{"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}'
  assert.deepEqual(classifyProviderFailure({ kind: 'anthropic', status: 400, text: anth }), {
    kind: 'credit'
  })
  const or402 =
    '{"error":{"message":"Insufficient credits. Add more using https://openrouter.ai/settings/credits","code":402}}'
  assert.deepEqual(classifyProviderFailure({ kind: 'openrouter', status: 402, text: or402 }), {
    kind: 'credit'
  })
  assert.deepEqual(
    classifyProviderFailure({
      kind: 'openrouter',
      status: 402,
      text: '{"error":{"message":"This request requires more credits, or fewer max_tokens. You requested up to 64000 tokens, but can only afford 1532. To increase, visit https://openrouter.ai/settings/credits and upgrade to a paid account","code":402}}'
    }),
    { kind: 'credit' }
  )
  // erro no meio do stream (sem status): o texto basta
  assert.deepEqual(
    classifyProviderFailure({
      kind: 'openrouter',
      text: 'Erro do provider durante o stream: Insufficient credits. Add more using https://openrouter.ai/settings/credits'
    }),
    { kind: 'credit' }
  )
  const oai =
    '{"error":{"message":"You exceeded your current quota, please check your plan and billing details. For more information on this error, read the docs: https://platform.openai.com/docs/guides/error-codes/api-errors.","type":"insufficient_quota","param":null,"code":"insufficient_quota"}}'
  assert.deepEqual(classifyProviderFailure({ kind: 'openai', status: 429, text: oai }), {
    kind: 'credit'
  })
  // 429 de taxa: nada
  for (const text of [
    '{"error":{"message":"Rate limit reached for gpt-4o in organization org-x on tokens per min (TPM): Limit 30000, Used 29000, Requested 2000. Please try again in 2s.","type":"tokens","param":null,"code":"rate_limit_exceeded"}}',
    '{"error":{"message":"Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free model requests per day","code":429}}',
    '{"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed the rate limit for your organization of 50 requests per minute."}}',
    '{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 15. Please retry in 39.8s.","status":"RESOURCE_EXHAUSTED"}}',
    '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'
  ])
    assert.equal(classifyProviderFailure({ status: 429, text }), null, text.slice(0, 60))
  assert.equal(classifyProviderFailure({ status: 500, text: 'pane' }), null)
})

test('classificador: Claude Code "hit your 5-hour limit · resets 9:50pm (America/Sao_Paulo)" → limite com a hora em epoch ms', () => {
  const text =
    "Limite da assinatura Claude atingido: You've hit your 5-hour limit · resets 9:50pm (America/Sao_Paulo)"
  const at1950 = Date.UTC(2026, 11, 7, 22, 50) // 19:50 em SP
  assert.deepEqual(classifyProviderFailure({ kind: 'claude-code', text, now: at1950 }), {
    kind: 'limit',
    resetsAt: Date.UTC(2026, 11, 8, 0, 50),
    window: '5 h'
  })
  // depois das 21:50: é amanhã
  const at2300 = Date.UTC(2026, 11, 8, 2, 0)
  assert.equal(resetFromText(text, at2300), Date.UTC(2026, 11, 9, 0, 50))
  // hora cheia, mais de 24 h (com dia), ano seguinte, outros limites
  assert.equal(resetFromText('resets 9pm (America/Sao_Paulo)', at1950), Date.UTC(2026, 11, 8, 0, 0))
  assert.deepEqual(
    classifyProviderFailure({
      kind: 'claude-code',
      text: "You've hit your weekly limit · resets Dec 12, 9am (America/Sao_Paulo)",
      now: at1950
    }),
    { kind: 'limit', resetsAt: Date.UTC(2026, 11, 12, 12, 0), window: 'semana' }
  )
  assert.deepEqual(
    classifyProviderFailure({
      kind: 'claude-code',
      text: "You've hit your Opus limit · resets Jan 2, 2027, 9:30am (America/Sao_Paulo) · progress saved",
      now: at1950
    }),
    { kind: 'limit', resetsAt: Date.UTC(2027, 0, 2, 12, 30), window: 'semana (Opus)' }
  )
  // formato antigo (epoch em segundos depois da barra)
  assert.deepEqual(
    classifyProviderFailure({
      kind: 'claude-code',
      text: 'Claude AI usage limit reached|1796544000'
    }),
    { kind: 'limit', resetsAt: 1796544000000 }
  )
  // sem fuso no texto: o do host (passado)
  assert.equal(
    resetFromText('resets 9:50pm', at1950, 'UTC'),
    Date.UTC(2026, 11, 7, 21, 50) + 86_400_000
  )
  // rate limit comum do Claude Code (o friendlyError põe o mesmo prefixo "Limite da assinatura…"): nada
  assert.equal(
    classifyProviderFailure({
      kind: 'claude-code',
      text: 'Limite da assinatura Claude atingido: API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}'
    }),
    null
  )
  assert.equal(
    classifyProviderFailure({
      kind: 'antigravity',
      text: 'Limite da cota do Antigravity atingido: rate limit, try again in 5s'
    }),
    null
  )
  // outro erro do Claude Code: nada
  assert.equal(
    classifyProviderFailure({
      kind: 'claude-code',
      text: 'Claude Code: o Claude Code terminou com erro (error_max_turns)'
    }),
    null
  )
})

test('classificador: ChatGPT (limite do plano) e Antigravity (cota); a cota completa quando o texto não diz', () => {
  assert.deepEqual(
    classifyProviderFailure({ kind: 'chatgpt', text: chatgptUsageLimitText('às 17:42 (em 2 h)') }),
    { kind: 'limit' }
  )
  assert.equal(classifyProviderFailure({ kind: 'chatgpt', text: 'ChatGPT (HTTP 500): pane' }), null)
  assert.deepEqual(
    classifyProviderFailure({
      kind: 'antigravity',
      text: 'Limite da cota do Antigravity atingido: RESOURCE_EXHAUSTED: Quota exceeded for model gemini'
    }),
    { kind: 'limit' }
  )
  const now = Date.UTC(2026, 11, 7, 12)
  const windows = [
    { id: 'five_hour', label: '5 h', usedPercent: 100, resetsAt: now + 3600_000 },
    { id: 'seven_day', label: 'semana', usedPercent: 40, resetsAt: now + 86_400_000 }
  ]
  assert.deepEqual(limitFromQuota(windows, now), { resetsAt: now + 3600_000, window: '5 h' })
  assert.equal(limitFromQuota([{ id: 'x', label: 'x', usedPercent: 99 }], now), null)
  // a janela sintética "limite" do ChatGPT dá só a hora
  assert.deepEqual(
    limitFromQuota(
      [{ id: 'limit', label: 'limite', usedPercent: 100, resetsAt: now + 60_000 }],
      now
    ),
    { resetsAt: now + 60_000 }
  )
  assert.deepEqual(withQuotaHint({ kind: 'limit' }, windows, now), {
    kind: 'limit',
    resetsAt: now + 3600_000,
    window: '5 h'
  })
  assert.deepEqual(withQuotaHint({ kind: 'limit', resetsAt: 7 }, windows, now), {
    kind: 'limit',
    resetsAt: 7,
    window: '5 h'
  })
  assert.deepEqual(withQuotaHint({ kind: 'credit' }, windows, now), { kind: 'credit' })
})

test('LlmHttpError: o corpo CRU classifica (o código insufficient_quota some do texto legível)', async () => {
  const body =
    '{"error":{"message":"You exceeded your current quota, please check your plan and billing details.","type":"insufficient_quota","param":null,"code":"insufficient_quota"}}'
  const srv = createServer((_req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json' })
    res.end(body)
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v1/chat/completions`
    const err = await streamChat(
      { url, headers: {}, body: { model: 'm', messages: [] } },
      new AbortController().signal,
      newAccumulator(),
      () => {}
    ).then(
      () => null,
      (e) => e
    )
    assert.ok(err instanceof LlmHttpError)
    assert.equal(err.status, 429)
    assert.deepEqual(err.failure, { kind: 'credit' })
    assert.ok(!err.message.includes('insufficient_quota'), 'o texto legível não tem o código')
  } finally {
    srv.close()
  }
})

// ---------------- resultado do subagente ----------------

test('delegate_task / callback com falha: o pai recebe SÓ a frase (sem o HTTP cru)', () => {
  const raw =
    'Erro HTTP 402 Payment Required: Insufficient credits. Add more using https://openrouter.ai/settings/credits'
  assert.equal(
    delegateErrorText('pobre/m', raw, credit),
    'Erro: Sem crédito no provedor "Conta Pobre": a chamada a pobre/m falhou.'
  )
  assert.equal(delegateErrorText('pobre/m', raw, null), delegateFailureText('pobre/m', raw))
  const cb = callbackText(
    { title: 'Pesquisa', sessionId: 'sub1', model: 'pobre/m', update: false },
    { kind: 'error', error: raw, failure: credit }
  )
  assert.equal(
    cb,
    '[Subagente "Pesquisa" (id sub1) falhou]\nErro: Sem crédito no provedor "Conta Pobre": a chamada a pobre/m falhou.'
  )
  assert.ok(!cb.includes('HTTP'))
})

// ---------------- request de cada conversor ----------------

const prov = (kind: string, name: string, baseUrl: string): Provider =>
  ({ id: `p-${kind}`, name, kind, baseUrl, apiKey: 'k', headers: {}, createdAt: 0 }) as any
const PROVS = {
  openai: prov('openai', 'Genérico', 'https://llm.example.com/v1'),
  anthropic: prov('anthropic', 'Anthropic', 'https://api.anthropic.com/v1'),
  chatgpt: prov('chatgpt', 'ChatGPT', 'https://chatgpt.com/backend-api/codex'),
  'claude-code': prov('claude-code', 'Claude Code', 'claude-code://local'),
  antigravity: prov('antigravity', 'Antigravity', 'antigravity://local')
}
const chatFor = (p: Provider): Chat => ({
  id: 'c1',
  title: '',
  mainSessionId: 's1',
  createdAt: 0,
  updatedAt: 0,
  config: {
    ...DEFAULT_CHAT_CONFIG('/work', { providerId: p.id, model: 'novo', systemPrompt: 'SYS' }),
    enabledTools: ['shell'],
    envInPrompt: false
  }
})
const env = { os: 'Linux 6.0 (x64)', shell: 'bash' }
const s0 = { id: 's1', depth: 0 as const, model: 'novo' }
const OLD = { model: 'velho/m', modelName: 'Velho', providerName: 'Outro' }
const noticeFor = (p: Provider): string =>
  `[Troca de modelo: agora responde novo pelo provedor "${p.name}"; antes era Velho (velho/m) pelo provedor "Outro".]`

test('request de cada conversor leva o aviso da chamada em curso e o de falha (começo da mensagem do usuário)', () => {
  setModelInfoSource(() => undefined)
  for (const [kind, p] of Object.entries(PROVS)) {
    const h = [user('u1'), reply('a', OLD), errorMsg(credit), user('u2')]
    const r = buildRequest(chatFor(p), s0, h, p, env)
    const flat = JSON.stringify(r.body)
    const want = `${CREDIT}\n\n${noticeFor(p)}`
    // cada conversor: o texto exato aparece uma vez (parte separada ou com a linha em branco)
    const asText = flat.includes(JSON.stringify(`${want}\n\nu2`).slice(1, -1))
    const asParts =
      flat.includes(JSON.stringify(CREDIT)) && flat.includes(JSON.stringify(noticeFor(p)))
    assert.ok(asText || asParts, `${kind}: ${flat.slice(0, 600)}`)
    assert.equal(flat.split('Troca de modelo').length - 1, 1, `${kind}: uma vez`)
    assert.equal(flat.split('Sem crédito').length - 1, 1, `${kind}: uma vez`)
    // a prévia: nada pendente depois de mandar
    assert.ok(!r.notes?.some((n) => n.includes('A última chamada falhou')))
  }
  // erro no fim (antes de mandar): a nota da prévia avisa
  const r = buildRequest(
    chatFor(PROVS.openai),
    s0,
    [user('u1'), errorMsg(credit)],
    PROVS.openai,
    env
  )
  assert.ok(r.notes?.some((n) => n.includes(CREDIT) && n.includes('próxima mensagem')))
})

test('request de cada conversor: troca no meio do turno → texto do usuário DEPOIS dos resultados, nunca dentro deles', () => {
  setModelInfoSource(() => undefined)
  const h = [
    user('u1'),
    calls(['t1', 't2'], OLD),
    result('t1', 'saída 1'),
    result('t2', 'saída da tool')
  ]
  const noTool = (x: unknown): void =>
    assert.ok(
      !JSON.stringify(x).includes('Troca de modelo'),
      `dentro do resultado: ${JSON.stringify(x)}`
    )
  // Chat Completions: uma mensagem `user` depois das `tool`
  let p = PROVS.openai
  let b: any = buildRequest(chatFor(p), s0, h, p, env).body
  let msgs = b.messages.filter((m: any) => m.role !== 'system')
  assert.deepEqual(
    msgs.map((m: any) => m.role),
    ['user', 'assistant', 'tool', 'tool', 'user']
  )
  assert.equal(textOf(msgs[4].content), noticeFor(p))
  msgs.filter((m: any) => m.role === 'tool').forEach(noTool)
  // mesmo prefixo antes e depois de gravar a resposta (sem os breakpoints de cache, que andam)
  const plain = (c: Chat): Chat => ({ ...c, config: { ...c.config, cacheEnabled: false } })
  const before = buildRequest(plain(chatFor(p)), s0, h, p, env).body as any
  const after = buildRequest(
    plain(chatFor(p)),
    s0,
    [...h, reply('feito', { model: 'novo', providerName: p.name })],
    p,
    env
  ).body as any
  assert.deepEqual(after.messages.slice(0, before.messages.length), before.messages)
  // Anthropic: bloco de texto depois dos tool_result, na mesma mensagem
  p = PROVS.anthropic
  b = buildRequest(chatFor(p), s0, h, p, env).body
  const lastA = b.messages.at(-1)
  assert.equal(lastA.role, 'user')
  assert.deepEqual(
    lastA.content.map((x: any) => x.type),
    ['tool_result', 'tool_result', 'text']
  )
  assert.equal(lastA.content[2].text, noticeFor(p))
  lastA.content.slice(0, 2).forEach(noTool)
  // Responses (ChatGPT): mensagem do usuário depois dos function_call_output
  p = PROVS.chatgpt
  b = buildRequest(chatFor(p), s0, h, p, env).body
  const outs = b.input.filter((x: any) => x.type === 'function_call_output')
  assert.equal(outs.length, 2)
  outs.forEach(noTool)
  const lastR = b.input.at(-1)
  assert.equal(lastR.type, 'message')
  assert.equal(lastR.role, 'user')
  assert.equal(textOf(lastR.content), noticeFor(p))
  assert.ok(b.input.indexOf(lastR) > b.input.indexOf(outs[1]))
  // Claude Code (Messages API do motor): o mesmo da Anthropic; o motor leva o texto pelo stdin
  p = PROVS['claude-code']
  b = buildRequest(chatFor(p), s0, h, p, env).body
  const lastC = b.messages.at(-1)
  assert.deepEqual(
    lastC.content.map((x: any) => x.type),
    ['tool_result', 'tool_result', 'text']
  )
  lastC.content.slice(0, 2).forEach(noTool)
  assert.deepEqual(engineTail(lastC.content)?.input, [{ type: 'text', text: noticeFor(p) }])
  // Antigravity (Chat Completions do motor): a última é a do usuário com o aviso
  p = PROVS.antigravity
  b = buildRequest(chatFor(p), s0, h, p, env).body
  msgs = b.messages.filter((m: any) => m.role !== 'system')
  assert.deepEqual(msgs.at(-1), { role: 'user', content: noticeFor(p) })
  msgs.filter((m: any) => m.role === 'tool').forEach(noTool)
  // a compactação não leva o aviso da chamada em curso (não é resposta da conversa)
  const comp = buildCompactionRequest(
    chatFor(PROVS.openai),
    s0,
    [user('u1'), reply('a', OLD), user('u2'), reply('b', OLD)],
    PROVS.openai,
    'Resuma.',
    { mode: 'full', window: null } as any,
    env
  )
  assert.ok(!JSON.stringify(comp.body).includes('Troca de modelo'))
})

// ---------------- motores: o que vai ao CLI ----------------

test('motores: resultados no fim da request → para a conversa importada; o stdin leva o texto do usuário (ou "continue")', () => {
  const notice = noticeFor(PROVS['claude-code'])
  // Claude Code (blocos): troca no meio do turno — o aviso já vem como texto depois dos resultados
  assert.deepEqual(
    engineTail([
      { type: 'tool_result', tool_use_id: 'a', content: 'A' },
      { type: 'tool_result', tool_use_id: 'b', content: 'B' },
      { type: 'text', text: notice }
    ]),
    {
      results: [
        { type: 'tool_result', tool_use_id: 'a', content: 'A' },
        { type: 'tool_result', tool_use_id: 'b', content: 'B' }
      ],
      input: [{ type: 'text', text: notice }]
    }
  )
  // só resultados ("Tentar de novo" depois de um erro entre chamadas): "continue"
  assert.deepEqual(engineTail([{ type: 'tool_result', tool_use_id: 'a', content: 'A' }])?.input, [
    { type: 'text', text: ENGINE_CONTINUE_TEXT }
  ])
  // com o pedido de resumo junto: só os resultados vão para a conversa
  assert.deepEqual(
    engineTail([
      { type: 'tool_result', tool_use_id: 'a', content: 'A' },
      { type: 'text', text: 'RESUMO DENSO' }
    ])?.input,
    [{ type: 'text', text: 'RESUMO DENSO' }]
  )
  assert.equal(engineTail([{ type: 'text', text: 'oi' }]), null)
  // Antigravity (mensagens): só resultados → "continue"; com a mensagem do aviso, ela é a entrada
  const hist: ApiMessage[] = [
    { role: 'user', content: 'u1' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'a', type: 'function', function: { name: 'shell', arguments: '{}' } }]
    },
    { role: 'tool', tool_call_id: 'a', content: 'A' }
  ]
  const g = engineInput({ history: hist, input: [] })
  assert.equal(g.history, hist)
  assert.deepEqual(g.input, [{ role: 'user', content: ENGINE_CONTINUE_TEXT }])
  const withNotice = { history: hist, input: [{ role: 'user' as const, content: notice }] }
  assert.equal(engineInput(withNotice), withNotice)
})

const FAKE = presolve('e2e/fakes/fakeClaude.mjs')

test('Claude Code (claude FALSO): troca no meio do turno — todo tool_use com o seu tool_result na sessão importada; o aviso no stdin', async () => {
  setModelInfoSource(() => undefined)
  const dir = mkdtempSync(pjoin(tmpdir(), 'cc-notices-'))
  const log = pjoin(dir, 'log.jsonl')
  const envCc = {
    HOME: dir,
    PATH: process.env.PATH ?? '',
    CLAUDE_CONFIG_DIR: pjoin(dir, 'claude-config'),
    FAKE_CLAUDE_LOG: log,
    FAKE_CLAUDE_SCENARIO: 'text',
    NODE_PATH: presolve('node_modules')
  }
  const p = PROVS['claude-code']
  // o bug de 2026-12-07: três edit_file em andamento, troca para o Claude Code entre as chamadas
  const h = [
    user('edite os três'),
    calls(['e1', 'e2', 'e3'], OLD),
    result('e1', 'editado 1'),
    result('e2', 'editado 2'),
    result('e3', 'editado 3')
  ]
  const req = buildRequest(chatFor(p), s0, h, p, env)
  const commits: any[] = []
  const r = await runClaudeTurn(
    {
      bin: FAKE,
      env: envCc,
      cwd: pjoin(dir, 'work'),
      version: '9.9.9',
      model: 'novo',
      resume: null,
      body: req.body
    },
    {
      signal: new AbortController().signal,
      onDraft: () => {},
      onCommit: (acc) => commits.push(acc),
      runTool: async () => ({ content: [{ type: 'text', text: 'x' }] })
    }
  )
  assert.equal(r.kind, 'final', JSON.stringify(r))
  const run = JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[0])
  const resume = run.args[run.args.indexOf('--resume') + 1]
  const file = pjoin(claudeProjectsDir(pjoin(dir, 'work'), envCc), `${resume}.jsonl`)
  assert.ok(existsSync(file))
  const lines = readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  const blocks = lines.flatMap((l: any, i: number) =>
    (l.message.content as any[]).map((b) => ({ ...b, line: i, role: l.type }))
  )
  const uses = blocks.filter((b) => b.type === 'tool_use')
  assert.deepEqual(
    uses.map((u) => u.id),
    ['e1', 'e2', 'e3']
  )
  for (const u of uses) {
    const res = blocks.find((b) => b.type === 'tool_result' && b.tool_use_id === u.id)
    assert.ok(res, `tool_result de ${u.id} na sessão importada`)
    assert.ok(res.line > u.line && res.role === 'user')
  }
  // o último resultado sem o aviso (ele foi para o stdin); nenhum texto "interrupted"
  const last = blocks.find((b) => b.tool_use_id === 'e3')
  assert.equal(last.content, 'editado 3')
  // stdin: só o aviso de troca, como texto (nada de tool_result órfão)
  assert.deepEqual(run.stdin.message.content, [{ type: 'text', text: noticeFor(p) }])
  assert.equal(commits.length, 1)
})
