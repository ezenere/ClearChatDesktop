/* eslint-disable @typescript-eslint/no-explicit-any */
// ChatGPT (assinatura) — login oficial "Sign in with ChatGPT" para apps locais + Responses API
// (plano-assinaturas.md §1), contra a OpenAI FALSA (e2e/fakes/fakeOpenai.ts, 127.0.0.1): nada chama
// a OpenAI de verdade. Cobre o corpo da Responses (instruções, itens, tools em namespace, omissões),
// o stream (texto, raciocínio, tool calls, uso, erros do plano), o login (registro dinâmico, PKCE,
// id_token pelo JWKS, escopo do plano, reentrada com o cliente emitido, sair revogando), a renovação
// (perto do vencimento, 401 → renova e repete, erro terminal → entrar de novo) e um turno no runner
// com tool e o raciocínio cifrado voltando no passo seguinte. 2026-12-07: erro do plano de qualquer
// formato (limite de uso com quando volta, sem card de rede nem repetição), cota dos cabeçalhos/
// eventos de rate limit → chip, stream lento chegando ao rascunho aos pedaços (texto e raciocínio),
// resumo "detailed" (recusado → "auto"), `.done` completando o que o delta não trouxe e o log de
// depuração.
// Rodar: node --import ./e2e/ts-hooks.mjs --test e2e/chatgpt.test.ts
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startFakeOpenai, textEvents, type FakeOpenai } from './fakes/fakeOpenai.ts'
import {
  chatgptErrorText,
  chatgptQuotaFromEvent,
  chatgptQuotaFromHeaders,
  parseChatgptModels,
  redactSecrets
} from '../src/shared/chatgpt.ts'
import {
  applyResponsesEvent,
  ChatgptStreamError,
  clearResponsesReasoning,
  responsesEnded,
  responsesHttpError,
  takeResponsesQuota,
  takeResponsesSignals,
  toResponsesBody
} from '../src/main/agent/adapters/responses.ts'
import { newAccumulator } from '../src/main/agent/llm.ts'
import { isConnectionFailure } from '../src/shared/network.ts'
import { newerQuota, quotaKey, quotaRings } from '../src/renderer/src/lib/quotaRings.ts'
import type { AgentEvent, EngineQuota } from '../src/shared/types.ts'

const TMP = mkdtempSync(join(tmpdir(), 'chatgpt-'))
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

let fake: FakeOpenai
before(async () => {
  fake = await startFakeOpenai()
  process.env.CLEARCHAT_CHATGPT_ISSUER = fake.base
})
after(async () => {
  await fake?.close()
  rmSync(TMP, { recursive: true, force: true })
})

type Auth = typeof import('../src/main/chatgpt/auth.ts')
let authMod: Auth | null = null
async function auth(): Promise<Auth> {
  if (authMod) return authMod
  authMod = await import('../src/main/chatgpt/auth.ts')
  authMod.configureChatgptAuth({ openUrl: (u) => fake.authorize(u) })
  const llm = await import('../src/main/agent/llm.ts')
  llm.setChatgptTokenSource(authMod.chatgptAccessToken)
  return authMod
}

// ---------------- partes puras ----------------

test('chatgpt: Chat Completions → Responses (instruções, itens, tools em namespace, omissões)', () => {
  clearResponsesReasoning()
  const { body, notes } = toResponsesBody({
    model: 'gpt-teste',
    messages: [
      { role: 'system', content: 'Você é X.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'veja', cache_control: { type: 'ephemeral' } },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
          {
            type: 'file',
            file: { filename: 'a.pdf', file_data: 'data:application/pdf;base64,BBB' }
          }
        ]
      },
      {
        role: 'assistant',
        content: 'vou ler',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"a"}' }
          },
          { id: 'c2', type: 'function', function: { name: 'velha', arguments: '{}' } }
        ]
      },
      { role: 'tool', tool_call_id: 'c1', content: 'conteúdo A' },
      { role: 'tool', tool_call_id: 'c2', content: 'saída velha' }
    ],
    tools: [
      {
        type: 'function',
        function: { name: 'read_file', description: 'Lê', parameters: { type: 'object' } }
      }
    ],
    temperature: 0.3,
    max_tokens: 500,
    stream: true,
    stream_options: { include_usage: true },
    reasoning_effort: 'high'
  })
  assert.equal(body.instructions, 'Você é X.')
  assert.equal(body.store, false)
  assert.equal(body.stream, true)
  for (const k of ['temperature', 'max_tokens', 'max_output_tokens', 'stream_options', 'messages'])
    assert.equal(body[k], undefined, k)
  assert.deepEqual(body.reasoning, { effort: 'high', summary: 'detailed' })
  assert.deepEqual(body.include, ['reasoning.encrypted_content'])
  const input = body.input as any[]
  assert.deepEqual(input[0], {
    type: 'message',
    role: 'user',
    content: [
      { type: 'input_text', text: 'veja' },
      { type: 'input_image', image_url: 'data:image/png;base64,AAA' },
      { type: 'input_file', filename: 'a.pdf', file_data: 'data:application/pdf;base64,BBB' }
    ]
  })
  assert.ok(!input.some((i) => i.role === 'system'), 'system nunca vai como item')
  assert.deepEqual(input[1], {
    type: 'message',
    role: 'assistant',
    content: [{ type: 'output_text', text: 'vou ler\n→ chamou velha({})' }]
  })
  assert.deepEqual(input[2], {
    type: 'function_call',
    call_id: 'c1',
    name: 'read_file',
    namespace: 'tools',
    arguments: '{"path":"a"}'
  })
  assert.deepEqual(input[3], { type: 'function_call_output', call_id: 'c1', output: 'conteúdo A' })
  assert.equal(input[4].role, 'user', 'resultado de tool não declarada vai como texto')
  const tools = body.tools as any[]
  assert.equal(tools.length, 1)
  assert.equal(tools[0].type, 'namespace')
  assert.equal(tools[0].name, 'tools')
  assert.ok(tools[0].description)
  assert.deepEqual(tools[0].tools[0].name, 'read_file')
  assert.ok(notes.some((n) => /temperature, max_tokens omitidos/.test(n)))
  assert.ok(notes.some((n) => /como texto/.test(n)))
  // sem esforço e sem raciocínio conhecido: nada de reasoning
  const plain = toResponsesBody({ model: 'm', messages: [{ role: 'user', content: 'oi' }] }).body
  assert.equal(plain.reasoning, undefined)
  assert.equal(plain.tools, undefined)
})

test('chatgpt: stream da Responses → acumulador (texto, resumo do raciocínio, tool calls, uso, erros)', () => {
  clearResponsesReasoning()
  const acc = newAccumulator()
  const evs: any[] = [
    { type: 'response.created', response: { model: 'gpt-teste' } },
    { type: 'response.reasoning_summary_part.added' },
    { type: 'response.reasoning_summary_text.delta', delta: 'pensei' },
    {
      type: 'response.output_item.done',
      item: { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'CIFRADO' }
    },
    { type: 'response.output_text.delta', delta: 'Vou ver.' },
    {
      type: 'response.output_item.added',
      item: {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_1',
        name: 'read_file',
        namespace: 'tools'
      }
    },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"pa' },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: 'th":"a"}' }
  ]
  for (const e of evs) applyResponsesEvent(acc, e)
  assert.equal(acc.reasoning, 'pensei')
  assert.equal(acc.content, 'Vou ver.')
  assert.deepEqual(acc.toolCalls, [{ id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' }])
  applyResponsesEvent(acc, {
    type: 'response.function_call_arguments.done',
    item_id: 'fc_1',
    arguments: '{"path":"a"}'
  })
  assert.equal(acc.toolCalls[0].complete, true, 'argumentos fechados → execução antecipada')
  assert.equal(responsesEnded(acc), false)
  applyResponsesEvent(acc, {
    type: 'response.completed',
    response: {
      model: 'gpt-teste',
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 4 },
        output_tokens: 7,
        output_tokens_details: { reasoning_tokens: 2 }
      }
    }
  })
  assert.equal(responsesEnded(acc), true)
  assert.equal(acc.finishReason, 'tool_calls')
  assert.deepEqual(acc.usage, {
    promptTokens: 10,
    completionTokens: 7,
    cachedTokens: 4,
    reasoningTokens: 2
  })
  // o raciocínio cifrado volta antes da chamada no passo seguinte (mesmo modelo)
  const hist = (model: string): any[] =>
    toResponsesBody({
      model,
      messages: [
        { role: 'user', content: 'leia' },
        {
          role: 'assistant',
          content: 'Vou ver.',
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }
          ]
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'A' }
      ],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: {} } }]
    }).body.input as any[]
  const same = hist('gpt-teste')
  assert.deepEqual(
    same.map((i) => i.type),
    ['message', 'reasoning', 'message', 'function_call', 'function_call_output']
  )
  assert.equal(same[1].encrypted_content, 'CIFRADO')
  assert.ok(!hist('outro-modelo').some((i) => i.type === 'reasoning'), 'outro modelo: não vai')
  // erros do plano viram texto legível (inclusive no meio do stream)
  assert.throws(
    () =>
      applyResponsesEvent(newAccumulator(), {
        type: 'response.failed',
        response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'x' } }
      }),
    /Limite de uso da assinatura ChatGPT atingido/
  )
  assert.throws(
    () =>
      applyResponsesEvent(newAccumulator(), {
        type: 'error',
        code: 'subscription_sharing_unsupported_capability',
        param: 'tools'
      }),
    /não aceita algo deste pedido \(tools\)/
  )
})

test('chatgpt: /models (só visibility "list", na ordem; níveis e janela) e textos de erro', () => {
  assert.deepEqual(
    parseChatgptModels({
      models: [
        {
          slug: 'b',
          display_name: 'B',
          visibility: 'list',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'xhigh' }],
          default_reasoning_level: 'low',
          context_window: 1000
        },
        { slug: 'x', visibility: 'hide' },
        { slug: 'a', visibility: 'list' }
      ]
    }),
    [
      {
        id: 'b',
        name: 'B',
        contextLength: 1000,
        supportsTools: true,
        supportedParams: ['reasoning_effort'],
        reasoning: { efforts: ['low', 'xhigh'], defaultEffort: 'low' }
      },
      { id: 'a', name: 'a', supportsTools: true }
    ]
  )
  assert.deepEqual(parseChatgptModels({ data: [] }), [])
  assert.match(chatgptErrorText('subscription_sharing_user_not_eligible'), /não pode usar o plano/)
  assert.match(chatgptErrorText('outro', 'falhou'), /ChatGPT: falhou/)
})

// ---------------- login ----------------

test('chatgpt login: registro dinâmico + PKCE + id_token pelo JWKS + escopo do plano; reentrada usa o cliente emitido; sair revoga', async () => {
  const a = await auth()
  const r = await a.chatgptLogin('prov-1')
  assert.deepEqual(r, { ok: true, email: 'pessoa@exemplo.com' })
  const authz = fake.log.find((l) => l.path === '/api/accounts/authorize')!.form!
  assert.equal(authz.client_id, 'dynamic_agent_client')
  assert.equal(authz.agent_name_hint, 'ClearChat')
  assert.match(authz.ext_agent_host_id, /^urn:uuid:[0-9a-f-]{36}$/)
  assert.match(authz.redirect_uri, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/)
  assert.equal(authz.code_challenge_method, 'S256')
  assert.equal(authz.resource, 'https://api.openai.com/v1')
  assert.ok(authz.scope.split(' ').includes('chatgpt.tokens.use.direct'))
  assert.ok(authz.state && authz.nonce)
  assert.deepEqual(a.chatgptStatus('prov-1'), { loggedIn: true, email: 'pessoa@exemplo.com' })
  assert.equal(await a.chatgptAccessToken('prov-1'), fake.accessToken())
  // tokens nunca em claro no banco sem cofre? (sem safeStorage nos testes vai "plain:") — nunca sincroniza
  const { getDb } = await import('../src/main/db.ts')
  const row = getDb().prepare("SELECT value FROM settings WHERE key = 'chatgptAuth'").get() as any
  assert.ok(row?.value.includes('prov-1'))
  // 2º login (mesmo aparelho): o cliente emitido, sem agent_name_hint, com id_token_hint e login_hint
  const host = authz.ext_agent_host_id
  const again = await a.chatgptLogin('prov-1')
  assert.equal(again.ok, true)
  const authz2 = fake.log.filter((l) => l.path === '/api/accounts/authorize').pop()!.form!
  assert.equal(authz2.client_id, 'oaiapp_teste')
  assert.equal(authz2.agent_name_hint, undefined)
  assert.ok(authz2.id_token_hint)
  assert.equal(authz2.login_hint, 'pessoa@exemplo.com')
  assert.equal(authz2.ext_agent_host_id, host, 'host id estável')
  // sair: revoga o refresh token; o cliente e a conta ficam
  const out = await a.chatgptLogout('prov-1')
  assert.deepEqual(out, { revoked: true })
  const rev = fake.log.filter((l) => l.path === '/revoke').pop()!.form!
  assert.equal(rev.token_type_hint, 'refresh_token')
  assert.equal(rev.client_id, 'oaiapp_teste')
  assert.deepEqual(a.chatgptStatus('prov-1'), { loggedIn: false, email: 'pessoa@exemplo.com' })
  await assert.rejects(a.chatgptAccessToken('prov-1'), /Entre com a sua conta do ChatGPT/)
})

test('chatgpt login: recusa nonce errado, falta do escopo do plano e consentimento negado', async () => {
  const a = await auth()
  fake.cfg.badNonce = true
  let r = await a.chatgptLogin('prov-2')
  delete fake.cfg.badNonce
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /nonce/)
  fake.cfg.noDirectScope = true
  r = await a.chatgptLogin('prov-2')
  delete fake.cfg.noDirectScope
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /chatgpt\.tokens\.use\.direct/)
  assert.equal(a.chatgptStatus('prov-2').loggedIn, false)
  a.configureChatgptAuth({ openUrl: (u) => fake.authorize(u, { deny: true }) })
  r = await a.chatgptLogin('prov-2')
  a.configureChatgptAuth({ openUrl: (u) => fake.authorize(u) })
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /recusado/)
})

test('chatgpt token: renova perto do vencimento (o refresh token gira); erro terminal pede login de novo', async () => {
  const a = await auth()
  fake.cfg.expiresIn = 30 // abaixo da margem de 2 min → toda chamada renova
  assert.equal((await a.chatgptLogin('prov-3')).ok, true)
  const first = fake.accessToken()
  const t = await a.chatgptAccessToken('prov-3')
  assert.notEqual(t, first, 'renovou')
  assert.equal(t, fake.accessToken())
  const refreshes = fake.log.filter(
    (l) => l.path === '/api/accounts/oauth/token' && l.form?.grant_type === 'refresh_token'
  )
  assert.equal(refreshes.at(-1)!.form!.client_id, 'oaiapp_teste')
  // duas chamadas juntas: uma renovação só
  const before = refreshes.length
  await Promise.all([a.chatgptAccessToken('prov-3'), a.chatgptAccessToken('prov-3')])
  const after = fake.log.filter(
    (l) => l.path === '/api/accounts/oauth/token' && l.form?.grant_type === 'refresh_token'
  ).length
  assert.equal(after - before, 1, 'renovação serializada')
  fake.cfg.refreshError = 'invalid_grant'
  await assert.rejects(a.chatgptAccessToken('prov-3'), /venceu/)
  assert.deepEqual(a.chatgptStatus('prov-3'), {
    loggedIn: false,
    email: 'pessoa@exemplo.com',
    expired: true
  })
  delete fake.cfg.expiresIn
})

// ---------------- provedor e runner ----------------

interface Mods {
  runner: typeof import('../src/main/agent/runner.ts')
  repo: typeof import('../src/main/repo.ts')
  providers: typeof import('../src/main/providers.ts')
  llm: typeof import('../src/main/agent/llm.ts')
}
let mods: Mods | null = null
async function load(): Promise<Mods> {
  if (mods) return mods
  await auth()
  ;(await import('../src/main/attachments.ts')).setAttachmentsDir(join(TMP, 'attachments'))
  mods = {
    runner: await import('../src/main/agent/runner.ts'),
    repo: await import('../src/main/repo.ts'),
    providers: await import('../src/main/providers.ts'),
    llm: await import('../src/main/agent/llm.ts')
  }
  return mods
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor<T>(fn: () => T | null | undefined | false, what: string): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - t0 > 10_000) throw new Error(`timeout: ${what}`)
    await sleep(25)
  }
}

test('chatgpt provedor: modelos e "Testar conexão" com o login; sem login, o erro diz o que fazer', async () => {
  const { repo, providers } = await load()
  const p = repo.providersRepo.create({
    name: 'ChatGPT',
    kind: 'chatgpt',
    baseUrl: `${fake.base}/v1`,
    apiKey: '',
    headers: {}
  } as any)
  const t0 = await providers.testProvider({
    id: p.id,
    kind: 'chatgpt',
    baseUrl: p.baseUrl,
    apiKey: ''
  })
  assert.equal(t0.ok, false)
  assert.match(t0.error!, /Continue with ChatGPT/)
  assert.equal((await authMod!.chatgptLogin(p.id)).ok, true)
  const models = await providers.listModels(p)
  assert.deepEqual(
    models.map((m) => [m.id, m.name, m.reasoning?.defaultEffort]),
    [['gpt-teste', 'GPT Teste', 'high']]
  )
  const t1 = await providers.testProvider({
    id: p.id,
    kind: 'chatgpt',
    baseUrl: p.baseUrl,
    apiKey: ''
  })
  assert.deepEqual(t1, { ok: true, modelCount: 1, detail: 'ChatGPT · pessoa@exemplo.com' })
})

test('chatgpt no runner: turno com tool — o raciocínio cifrado e a chamada (com namespace) voltam no passo seguinte; 401 renova e repete', async () => {
  const { repo, runner } = await load()
  clearResponsesReasoning()
  const p = repo.providersRepo.create({
    name: 'ChatGPT 2',
    kind: 'chatgpt',
    baseUrl: `${fake.base}/v1`,
    apiKey: '',
    headers: {}
  } as any)
  assert.equal((await authMod!.chatgptLogin(p.id)).ok, true)
  writeFileSync(join(TMP, 'a.txt'), 'A')
  const { session } = repo.chatsRepo.create({
    config: {
      providerId: p.id,
      model: 'gpt-teste',
      cwd: TMP,
      systemPrompt: 'Você é X.',
      enabledTools: ['list_dir'],
      params: { reasoning_effort: 'low', temperature: 0.5 }
    } as any
  })
  fake.responses.push(
    [
      { type: 'response.created', response: { model: 'gpt-teste' } },
      { type: 'response.reasoning_summary_text.delta', delta: 'vou listar' },
      {
        type: 'response.output_item.done',
        item: { type: 'reasoning', id: 'rs_9', summary: [], encrypted_content: 'SEGREDO' }
      },
      {
        type: 'response.output_item.added',
        item: {
          type: 'function_call',
          id: 'fc_9',
          call_id: 'call_9',
          name: 'list_dir',
          namespace: 'tools'
        }
      },
      {
        type: 'response.function_call_arguments.done',
        item_id: 'fc_9',
        arguments: '{"path":"."}'
      },
      {
        type: 'response.completed',
        response: { model: 'gpt-teste', usage: { input_tokens: 50, output_tokens: 5 } }
      }
    ],
    textEvents('pronto', 'gpt-teste')
  )
  fake.cfg.reject401 = 1 // a 1ª chamada leva 401: renova o token e repete
  const n0 = fake.log.filter((l) => l.path === '/v1/responses').length
  runner.send(session.id, 'liste a pasta')
  await waitFor(
    () => !runner.isRunning(session.id) && repo.sessionsRepo.get(session.id)!.status === 'idle',
    'fim do turno'
  )
  const calls = fake.log.filter((l) => l.path === '/v1/responses').slice(n0)
  assert.equal(calls.length, 3, '401 + repetição + o passo depois da tool')
  const first = calls[1].body as any
  assert.equal(first.instructions.startsWith('Você é X.'), true)
  assert.equal(first.store, false)
  assert.equal(first.temperature, undefined, 'a rota do plano não aceita temperature')
  assert.deepEqual(first.reasoning, { effort: 'low', summary: 'detailed' })
  assert.equal(first.tools[0].type, 'namespace')
  const second = calls[2].body as any
  const types = second.input.map((i: any) => i.type)
  assert.deepEqual(types.slice(-3), ['reasoning', 'function_call', 'function_call_output'])
  const fc = second.input.find((i: any) => i.type === 'function_call')
  assert.deepEqual(fc, {
    type: 'function_call',
    call_id: 'call_9',
    name: 'list_dir',
    namespace: 'tools',
    arguments: '{"path":"."}'
  })
  assert.equal(second.input.find((i: any) => i.type === 'reasoning').encrypted_content, 'SEGREDO')
  assert.match(second.input.find((i: any) => i.type === 'function_call_output').output, /a\.txt/)
  const msgs = repo.messagesRepo.path(session.id)
  const last = msgs[msgs.length - 1]
  assert.equal(last.message.content, 'pronto')
  assert.equal(last.meta.usage?.promptTokens, 120)
  const withTool = msgs.find((m) => m.message.tool_calls)
  assert.equal(withTool!.message.reasoning, 'vou listar')
  // limite do plano no meio do stream: erro legível no chat
  fake.responses.push([
    { type: 'response.created', response: { model: 'gpt-teste' } },
    {
      type: 'response.failed',
      response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limite' } }
    }
  ])
  runner.send(session.id, 'de novo')
  await waitFor(
    () => !runner.isRunning(session.id) && repo.sessionsRepo.get(session.id)!.status !== 'running',
    'fim do turno com erro'
  )
  const err = repo.messagesRepo.path(session.id).pop()!
  assert.match(JSON.stringify(err), /Limite de uso da assinatura ChatGPT/)
})

// ---------------- 2026-12-07: limite, cota, raciocínio e streaming ----------------
// Uso real: um limite do plano virou "ChatGPT: erro desconhecido" (o evento `error` trazia o erro
// aninhado em `error`, como o Codex lê), a cota não aparecia e o raciocínio do gpt-6.x vinha só com
// os títulos. Tudo contra a OpenAI falsa.

test('chatgpt: erro do plano de qualquer formato → texto pt-BR (limite com quando volta; nunca "erro desconhecido")', () => {
  const now = Date.parse('2026-12-07T15:00:00Z')
  const http = (
    status: number,
    body: unknown,
    retryAfter?: string
  ): ReturnType<typeof responsesHttpError> =>
    responsesHttpError(
      status,
      typeof body === 'string' ? body : JSON.stringify(body),
      retryAfter,
      now
    )
  // HTTP 429 com o código do plano ("Errors and recovery")
  let e = http(429, {
    error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'Usage limit exceeded' }
  })
  assert.equal(e.limit, 'usage')
  assert.match(
    e.text,
    /^Limite de uso da assinatura ChatGPT atingido\. Veja o uso em chatgpt\.com\/settings\/usage/
  )
  // formato do Codex: `usage_limit_reached` com `resets_at` (epoch s)
  e = http(429, {
    error: {
      type: 'usage_limit_reached',
      message: "You've hit your usage limit.",
      plan_type: 'plus',
      resets_at: now / 1000 + 2 * 3600 + 5 * 60
    }
  })
  assert.equal(e.limit, 'usage')
  assert.equal(e.info.resetsAt, now + (2 * 3600 + 5 * 60) * 1000)
  assert.equal(e.info.planType, 'plus')
  assert.match(e.text, /atingido — volta às \d\d:\d\d \(em 2 h 5 min\)\. Veja o uso/)
  // Codex antigo: `resets_in_seconds`; 429 seco com Retry-After; corpo em texto
  assert.match(
    http(429, { error: { type: 'usage_limit_reached', resets_in_seconds: 600 } }).text,
    /volta em 10 min/
  )
  e = http(429, 'Too Many Requests', '120')
  assert.equal(e.limit, 'usage')
  assert.match(e.text, /Limite de uso .* volta em 2 min/)
  assert.equal(
    http(429, { detail: 'Too Many Requests' }).limit,
    'usage',
    '429 da rota do plano = limite de uso'
  )
  // limite por minuto (taxa): passa sozinho, sem marcar a cota
  e = http(429, {
    error: {
      code: 'rate_limit_exceeded',
      message: 'Rate limit reached on tokens per min (TPM). Please try again in 11.054s.'
    }
  })
  assert.equal(e.limit, 'rate')
  assert.match(e.text, /limite de taxa: .*Tente de novo em menos de 1 min\./)
  // outros erros: a mensagem/código/corpo cru — "sem detalhes" só sem texto nenhum
  assert.equal(
    http(400, { error: { code: 'invalid_value', message: 'Bad thing', param: 'input' } }).text,
    'ChatGPT (HTTP 400): Bad thing [invalid_value · input]'
  )
  assert.equal(
    http(400, { error: { code: 'subscription_sharing_unsupported_capability', param: 'tools' } })
      .text,
    'A assinatura ChatGPT não aceita algo deste pedido (tools).'
  )
  assert.equal(
    http(502, '<html>bad gateway</html>').text,
    'ChatGPT (HTTP 502): <html>bad gateway</html>'
  )
  assert.equal(http(500, '').text, 'ChatGPT: a resposta falhou sem detalhes (HTTP 500).')
  assert.match(
    http(401, { detail: 'token expirado' }).text,
    /não aceitou o login \(token expirado\)/
  )
  assert.match(
    http(403, { detail: { code: 'chatpass_v2_scope_not_authorized', message: 'nope' } }).text,
    /não autoriza esta operação \(nope\)/
  )

  // no stream: o evento `error` com o erro ANINHADO (como o Codex lê) — era o "erro desconhecido"
  const sse = (ev: any): ChatgptStreamError => {
    try {
      applyResponsesEvent(newAccumulator(), ev)
    } catch (x) {
      assert.ok(x instanceof ChatgptStreamError, String(x))
      return x
    }
    throw new Error('não lançou')
  }
  let x = sse({
    type: 'error',
    sequence_number: 4,
    error: {
      type: 'usage_limit_reached',
      message: "You've hit your usage limit.",
      resets_in_seconds: 3600
    }
  })
  assert.equal(x.limit, 'usage')
  assert.equal(x.status, 429)
  assert.match(x.message, /^Limite de uso da assinatura ChatGPT atingido — volta /)
  assert.equal(isConnectionFailure(x), false, 'limite nunca vira "falha de conexão"')
  assert.match(x.raw, /^error \{"error":\{"type":"usage_limit_reached"/)
  // campos no topo (referência da API) e `response.failed` com `response.error`
  assert.equal(
    sse({ type: 'error', code: 'subscription_sharing_usage_limit_exceeded', message: 'x' }).limit,
    'usage'
  )
  x = sse({
    type: 'response.failed',
    response: {
      id: 'r1',
      status: 'failed',
      instructions: 'SEGREDO DO SISTEMA',
      error: { code: 'subscription_sharing_usage_limit_exceeded' }
    }
  })
  assert.equal(x.limit, 'usage')
  assert.doesNotMatch(x.raw, /SEGREDO/, 'o log não leva o pedido ecoado')
  x = sse({ type: 'response.failed', response: { id: 'r2', status: 'failed', error: null } })
  assert.equal(x.message, 'ChatGPT: a resposta falhou sem detalhes (evento response.failed).')
  assert.equal(
    sse({ type: 'error' }).message,
    'ChatGPT: a resposta falhou sem detalhes (evento error).'
  )
  // texto do servidor com cara de rede ("terminated") continua erro do provedor, não card de rede
  x = sse({ type: 'error', error: { message: 'stream terminated by upstream' } })
  assert.equal(x.message, 'ChatGPT: stream terminated by upstream')
  assert.equal(isConnectionFailure(x), false)
  x = sse({
    type: 'response.failed',
    response: { error: { code: 'rate_limit_exceeded', message: 'Please try again in 30s.' } }
  })
  assert.equal(x.limit, 'rate')
  for (const ev of [{ type: 'error', error: {} }, { type: 'response.failed' }])
    assert.doesNotMatch(sse(ev).message, /desconhecido/)
  // log sem credenciais
  assert.equal(
    redactSecrets(
      'Authorization: Bearer abc.def-123 {"access_token":"tok","x":1} eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.c2lnbmF0dXJlMTIz'
    ),
    'Authorization: Bearer […] {"access_token":"[…]","x":1} [jwt]'
  )
})

test('chatgpt: cota dos cabeçalhos/eventos de rate limit (família do Codex) → janelas e anéis', () => {
  const now = Date.parse('2026-12-07T15:00:00Z')
  const w = chatgptQuotaFromHeaders(
    {
      'x-codex-primary-used-percent': '42.5',
      'x-codex-primary-window-minutes': '300',
      'x-codex-primary-reset-at': String(now / 1000 + 3600),
      'x-codex-secondary-used-percent': '10',
      'x-codex-secondary-window-minutes': '10080',
      'x-codex-secondary-reset-after-seconds': '86400',
      'x-codex-credits-has-credits': 'true',
      'content-type': 'text/event-stream'
    },
    now
  )
  assert.deepEqual(w, [
    { id: 'session:codex:primary', label: '5 h', usedPercent: 42.5, resetsAt: now + 3600_000 },
    { id: 'window:codex:secondary', label: 'semana', usedPercent: 10, resetsAt: now + 86400_000 }
  ])
  const plan = quotaRings(w)!
  assert.equal(plan.outer.label, '5 h', 'sessão no anel de fora')
  assert.equal(plan.inner?.label, 'semana', 'semana no anel de dentro')
  // outra família (limite por modelo) leva o nome; 0% sem duração nem reset não diz nada
  assert.deepEqual(
    chatgptQuotaFromHeaders({
      'x-codex-other-primary-used-percent': '5',
      'x-codex-other-primary-window-minutes': '1440',
      'x-codex-other-limit-name': 'GPT-6 Pro'
    }),
    [{ id: 'session:codex_other:primary', label: 'dia (GPT-6 Pro)', usedPercent: 5 }]
  )
  assert.deepEqual(chatgptQuotaFromHeaders({ 'x-codex-primary-used-percent': '0' }), [])
  assert.deepEqual(chatgptQuotaFromHeaders({ 'x-ratelimit-remaining-requests': '9' }), [])
  // evento SSE `codex.rate_limits` (o parser guarda até o llm.ts entregar)
  const acc = newAccumulator()
  applyResponsesEvent(acc, {
    type: 'codex.rate_limits',
    plan_type: 'plus',
    rate_limits: {
      primary: { used_percent: 80, window_minutes: 300, reset_at: now / 1000 + 600 },
      secondary: null
    }
  })
  assert.deepEqual(takeResponsesQuota(acc), [
    { id: 'session:codex:primary', label: '5 h', usedPercent: 80, resetsAt: now + 600_000 }
  ])
  assert.equal(takeResponsesQuota(acc), undefined, 'entregue uma vez')
  assert.deepEqual(chatgptQuotaFromEvent({ type: 'codex.rate_limits' }), [])
  // estado do renderer: ChatGPT por provedor; a lista vazia do ChatGPT apaga, a de motor não
  const q = (
    kind: EngineQuota['kind'],
    at: number,
    n: number,
    providerId?: string
  ): EngineQuota => ({
    kind,
    ...(providerId ? { providerId } : {}),
    windows: n ? [{ id: 'limit', label: 'limite', usedPercent: 100 }] : [],
    at
  })
  assert.equal(quotaKey(q('chatgpt', 1, 1, 'p1')), 'chatgpt:p1')
  assert.equal(quotaKey(q('claude-code', 1, 1)), 'claude-code')
  assert.equal(newerQuota(q('chatgpt', 1, 1, 'p1'), q('chatgpt', 2, 0, 'p1'))?.windows.length, 0)
  assert.equal(newerQuota(q('claude-code', 1, 1), q('claude-code', 2, 0)), null)
})

test('chatgpt: stream por pedaços — `.done`/`output_item.done` completam o que o delta não trouxe; o item de raciocínio marca o "Pensando…"', () => {
  clearResponsesReasoning()
  const acc = newAccumulator()
  const ap = (ev: any): void => applyResponsesEvent(acc, ev)
  ap({ type: 'response.output_item.added', item: { type: 'reasoning', id: 'rs_1' } })
  assert.equal(acc.thinking, 'open', 'raciocinando mesmo sem resumo ainda')
  ap({ type: 'response.reasoning_summary_part.added', item_id: 'rs_1', summary_index: 0 })
  ap({
    type: 'response.reasoning_summary_text.delta',
    item_id: 'rs_1',
    summary_index: 0,
    delta: '**Lendo**'
  })
  assert.equal(acc.reasoning, '**Lendo**')
  // o resto do 1º resumo não veio por delta: o `.done` traz o texto completo
  ap({
    type: 'response.reasoning_summary_text.done',
    item_id: 'rs_1',
    summary_index: 0,
    text: '**Lendo**\n\nAbrindo os arquivos.'
  })
  ap({ type: 'response.reasoning_summary_part.added', item_id: 'rs_1', summary_index: 1 })
  ap({
    type: 'response.reasoning_summary_text.delta',
    item_id: 'rs_1',
    summary_index: 1,
    delta: '**Testando**'
  })
  assert.equal(acc.reasoning, '**Lendo**\n\nAbrindo os arquivos.\n\n**Testando**')
  ap({
    type: 'response.output_item.done',
    item: {
      type: 'reasoning',
      id: 'rs_1',
      encrypted_content: 'X',
      summary: [
        { type: 'summary_text', text: '**Lendo**\n\nAbrindo os arquivos.' },
        { type: 'summary_text', text: '**Testando**\n\nRodando a suíte.' }
      ]
    }
  })
  assert.equal(
    acc.reasoning,
    '**Lendo**\n\nAbrindo os arquivos.\n\n**Testando**\n\nRodando a suíte.'
  )
  assert.equal(acc.thinking, 'closed')
  // texto: deltas do 1º item; o 2º item chega só pronto (não se perde; separado do 1º)
  ap({ type: 'response.output_text.delta', item_id: 'msg_1', content_index: 0, delta: 'Vou ver' })
  ap({
    type: 'response.output_text.delta',
    item_id: 'msg_1',
    content_index: 0,
    delta: ' os arquivos.'
  })
  ap({
    type: 'response.output_item.done',
    item: {
      type: 'message',
      id: 'msg_1',
      content: [{ type: 'output_text', text: 'Vou ver os arquivos.' }]
    }
  })
  ap({
    type: 'response.output_item.done',
    item: { type: 'message', id: 'msg_2', content: [{ type: 'output_text', text: 'Pronto.' }] }
  })
  assert.equal(acc.content, 'Vou ver os arquivos.\n\nPronto.')
  // chamada que chega só no `output_item.done` (sem `.added`)
  ap({
    type: 'response.output_item.done',
    item: {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name: 'tools.read_file',
      arguments: '{"path":"a"}'
    }
  })
  assert.deepEqual(acc.toolCalls, [
    { id: 'call_1', name: 'read_file', arguments: '{"path":"a"}', complete: true }
  ])
  // retenção da saída por segurança: vai para o log de depuração
  ap({ type: 'response.metadata', metadata: { type: 'safety_buffering', use_cases: ['cyber'] } })
  assert.match(takeResponsesSignals(acc)[0], /^safety_buffering \{"type":"safety_buffering"/)
  assert.deepEqual(takeResponsesSignals(acc), [])
})

test('chatgpt no runner: deltas aos pedaços chegam ao rascunho antes do fim (texto e raciocínio); resumo "detailed" (recusado → "auto"); cabeçalhos de cota → chip', async () => {
  const { repo, runner, llm } = await load()
  const events = await import('../src/main/events.ts')
  const quotaMod = await import('../src/main/engines/quota.ts')
  const logs: string[] = []
  llm.setChatgptObserver({ quota: quotaMod.noteChatgptQuota, log: (l) => logs.push(l) })
  clearResponsesReasoning()
  const p = repo.providersRepo.create({
    name: 'ChatGPT 3',
    kind: 'chatgpt',
    baseUrl: `${fake.base}/v1`,
    apiKey: '',
    headers: {}
  } as any)
  assert.equal((await authMod!.chatgptLogin(p.id)).ok, true)
  const { session } = repo.chatsRepo.create({
    config: {
      providerId: p.id,
      model: 'gpt-teste',
      cwd: TMP,
      enabledTools: [],
      params: { reasoning_effort: 'high' }
    } as any
  })
  const words = 'Um dois três quatro cinco'
  fake.responses.push([
    { type: 'response.created', response: { model: 'gpt-teste' } },
    { type: 'response.output_item.added', item: { type: 'reasoning', id: 'rs_s' } },
    { type: 'response.reasoning_summary_part.added', item_id: 'rs_s', summary_index: 0 },
    {
      type: 'response.reasoning_summary_text.delta',
      item_id: 'rs_s',
      summary_index: 0,
      delta: '**Pensando** '
    },
    {
      type: 'response.reasoning_summary_text.delta',
      item_id: 'rs_s',
      summary_index: 0,
      delta: 'no pedido.'
    },
    {
      type: 'response.output_item.done',
      item: {
        type: 'reasoning',
        id: 'rs_s',
        encrypted_content: 'E',
        summary: [{ type: 'summary_text', text: '**Pensando** no pedido.' }]
      }
    },
    {
      type: 'response.output_item.added',
      item: { type: 'message', id: 'msg_s', role: 'assistant' }
    },
    ...words.split(/(?<= )/).map((delta) => ({
      type: 'response.output_text.delta',
      item_id: 'msg_s',
      content_index: 0,
      delta
    })),
    {
      type: 'response.completed',
      response: {
        model: 'gpt-teste',
        usage: {
          input_tokens: 30,
          output_tokens: 12,
          output_tokens_details: { reasoning_tokens: 4 }
        }
      }
    }
  ])
  fake.cfg.eventDelayMs = 60
  fake.cfg.responseHeaders = {
    'x-codex-primary-used-percent': '12',
    'x-codex-primary-window-minutes': '300',
    'x-codex-secondary-used-percent': '40',
    'x-codex-secondary-window-minutes': '10080',
    'x-request-id': 'req_teste'
  }
  fake.sent.length = 0
  const drafts: { at: number; content: string; reasoning: string }[] = []
  const quotas: EngineQuota[] = []
  const off = events.onAgentEvent((e: AgentEvent) => {
    if (e.type === 'draft' && e.sessionId === session.id && e.draft)
      drafts.push({ at: Date.now(), content: e.draft.content, reasoning: e.draft.reasoning })
    if (e.type === 'engine-quota' && e.quota.providerId === p.id) quotas.push(e.quota)
  })
  try {
    runner.send(session.id, 'conte até cinco')
    await waitFor(
      () => !runner.isRunning(session.id) && repo.sessionsRepo.get(session.id)!.status === 'idle',
      'fim do turno com stream lento'
    )
  } finally {
    off()
    fake.cfg.eventDelayMs = 0
    delete fake.cfg.responseHeaders
  }
  // o último evento (o fim) saiu do servidor neste instante
  const end = fake.sent.find((s) => s.type === 'response.completed')!.at
  const firstThought = drafts.find((d) => d.reasoning.includes('Pensando'))
  const firstText = drafts.find((d) => d.content)
  assert.ok(
    firstThought && firstThought.at < end,
    'o raciocínio chegou ao rascunho antes do fim do stream'
  )
  assert.ok(firstText && firstText.at < end, 'o texto chegou ao rascunho antes do fim do stream')
  assert.ok(
    firstText.content.length < words.length,
    `o 1º rascunho tem só o começo ("${firstText.content}")`
  )
  assert.ok(new Set(drafts.map((d) => d.content)).size >= 3, 'o texto cresce em vários rascunhos')
  const last = repo.messagesRepo.path(session.id).pop()!
  assert.equal(last.message.content, words)
  assert.equal(last.message.reasoning, '**Pensando** no pedido.')
  assert.ok((last.meta.reasoningMs ?? 0) > 0, 'relógio do raciocínio')
  const sentBody = fake.log.filter((l) => l.path === '/v1/responses').at(-1)!.body as any
  assert.deepEqual(sentBody.reasoning, { effort: 'high', summary: 'detailed' })
  // cota dos cabeçalhos → evento `engine-quota` do provedor (anéis 5 h / semana)
  assert.deepEqual(
    quotas.at(-1)?.windows.map((w) => [w.id, w.label, w.usedPercent]),
    [
      ['session:codex:primary', '5 h', 12],
      ['window:codex:secondary', 'semana', 40]
    ]
  )
  assert.equal(quotaMod.chatgptQuota(p.id)?.kind, 'chatgpt')
  assert.ok(
    logs.some(
      (l) => /x-codex-primary-used-percent: 12/.test(l) && /x-request-id: req_teste/.test(l)
    ),
    logs.join('\n')
  )
  assert.ok(!logs.some((l) => /Bearer at-/.test(l)), 'o token nunca vai para o log')
  // linha do tempo do stream no log (tipos/contagens/tempos — diz se veio aos pedaços)
  const tl = logs.find((l) => l.startsWith('stream concluído (gpt-teste)'))
  assert.match(
    tl ?? '',
    /1ª leitura \+\d+,\d s · \d+ leituras · .*response\.output_text\.delta×5 \(\+\d+,\d s…\+\d+,\d s\)/
  )
  assert.ok(Number(/ · (\d+) leituras/.exec(tl!)![1]) >= 5, 'o corpo chegou em várias leituras')

  // a rota recusa o resumo "detailed" para o modelo → o mesmo pedido com "auto" (e daí em diante)
  fake.cfg.rejectDetailedSummary = true
  try {
    const n0 = fake.log.filter((l) => l.path === '/v1/responses').length
    runner.send(session.id, 'de novo')
    await waitFor(
      () => !runner.isRunning(session.id) && repo.sessionsRepo.get(session.id)!.status === 'idle',
      'fim do turno com o resumo recusado'
    )
    const calls = fake.log.filter((l) => l.path === '/v1/responses').slice(n0)
    assert.deepEqual(
      calls.map((c) => (c.body as any).reasoning.summary),
      ['detailed', 'auto']
    )
    assert.equal(repo.messagesRepo.path(session.id).pop()!.message.content, 'olá do ChatGPT')
    runner.send(session.id, 'mais uma')
    await waitFor(
      () => !runner.isRunning(session.id) && repo.sessionsRepo.get(session.id)!.status === 'idle',
      'fim do 3º turno'
    )
    const after = fake.log.filter((l) => l.path === '/v1/responses').slice(n0 + 2)
    assert.deepEqual(
      after.map((c) => (c.body as any).reasoning.summary),
      ['auto'],
      'lembrado para o modelo'
    )
    assert.ok(logs.some((l) => /resumo "detailed" recusado/.test(l)))
  } finally {
    fake.cfg.rejectDetailedSummary = false
    clearResponsesReasoning()
  }
})

test('chatgpt no runner: limite atingido (HTTP 429 e no stream) → texto com quando volta, sem card de rede nem repetição; chip com o limite; turno ok tira a marca', async () => {
  const { repo, runner, llm } = await load()
  const events = await import('../src/main/events.ts')
  const quotaMod = await import('../src/main/engines/quota.ts')
  const logs: string[] = []
  llm.setChatgptObserver({ quota: quotaMod.noteChatgptQuota, log: (l) => logs.push(l) })
  const p = repo.providersRepo.create({
    name: 'ChatGPT 4',
    kind: 'chatgpt',
    baseUrl: `${fake.base}/v1`,
    apiKey: '',
    headers: {}
  } as any)
  assert.equal((await authMod!.chatgptLogin(p.id)).ok, true)
  const { session } = repo.chatsRepo.create({
    config: { providerId: p.id, model: 'gpt-teste', cwd: TMP, enabledTools: [] } as any
  })
  const quotas: EngineQuota[] = []
  const off = events.onAgentEvent((e: AgentEvent) => {
    if (e.type === 'engine-quota' && e.quota.providerId === p.id) quotas.push(e.quota)
  })
  const turn = async (text: string, what: string): Promise<{ calls: number; last: any }> => {
    const n0 = fake.log.filter((l) => l.path === '/v1/responses').length
    runner.send(session.id, text)
    // um card de "falha de conexão" deixaria o turno esperando (e o waitFor estouraria)
    await waitFor(
      () =>
        !runner.isRunning(session.id) && repo.sessionsRepo.get(session.id)!.status !== 'running',
      what
    )
    assert.notEqual(repo.sessionsRepo.get(session.id)!.status, 'awaiting_retry')
    return {
      calls: fake.log.filter((l) => l.path === '/v1/responses').length - n0,
      last: repo.messagesRepo.path(session.id).pop()!
    }
  }
  try {
    // 1) HTTP 429 antes do stream (corpo do Codex: `usage_limit_reached` + `resets_in_seconds`)
    const t0 = Date.now()
    fake.cfg.apiError = {
      status: 429,
      body: {
        error: {
          type: 'usage_limit_reached',
          message: "You've hit your usage limit.",
          resets_in_seconds: 5400
        }
      }
    }
    let r = await turn('oi', 'fim do turno com 429')
    assert.equal(r.calls, 1, 'sem repetição automática')
    assert.equal(r.last.meta.kind, 'error')
    assert.match(
      r.last.message.content,
      /^Limite de uso da assinatura ChatGPT atingido — volta .*\(em 1 h 30 min\)\. Veja o uso em chatgpt\.com\/settings\/usage/
    )
    let q = quotaMod.chatgptQuota(p.id)!
    assert.equal(q.windows.length, 1)
    assert.deepEqual(
      [q.windows[0].id, q.windows[0].label, q.windows[0].usedPercent],
      ['limit', 'limite', 100]
    )
    assert.ok(Math.abs(q.windows[0].resetsAt! - (t0 + 5400_000)) < 5000, 'quando volta')
    assert.equal(quotas.at(-1)?.windows[0].usedPercent, 100, 'o chip mostra a janela esgotada')
    assert.ok(
      logs.some((l) => /^HTTP 429 .*usage_limit_reached/.test(l)),
      'corpo cru no log'
    )

    // 2) no meio do stream, o evento `error` com o erro aninhado (era o "erro desconhecido")
    fake.responses.push([
      { type: 'response.created', response: { model: 'gpt-teste' } },
      { type: 'response.output_text.delta', item_id: 'm', content_index: 0, delta: 'Começ' },
      {
        type: 'error',
        sequence_number: 2,
        error: { type: 'usage_limit_reached', message: "You've hit your usage limit." }
      }
    ])
    r = await turn('de novo', 'fim do turno com limite no stream')
    assert.equal(r.calls, 1, 'sem repetição automática')
    assert.equal(r.last.meta.kind, 'error')
    assert.match(
      r.last.message.content,
      /^Limite de uso da assinatura ChatGPT atingido\. Veja o uso/
    )
    assert.doesNotMatch(JSON.stringify(r.last), /desconhecido/)
    assert.ok(
      logs.some((l) =>
        /^erro no stream: error \{"sequence_number"|^erro no stream: error \{"error"/.test(l)
      ),
      logs.join('\n')
    )

    // 3) turno ok sem cabeçalhos depois do limite marcado → a marca sai (lista vazia apaga o chip)
    r = await turn('voltou?', 'fim do turno ok')
    assert.equal(r.last.message.content, 'olá do ChatGPT')
    assert.deepEqual(quotaMod.chatgptQuota(p.id)!.windows, [])
    const cleared = quotas.at(-1)!
    assert.deepEqual(cleared.windows, [])
    assert.equal(
      newerQuota(quotas.at(-2), cleared),
      cleared,
      'o renderer aceita a lista vazia do ChatGPT'
    )

    // 4) `response.failed` com o código do plano + cabeçalhos de cota já em 100%: sem marca extra
    fake.cfg.responseHeaders = {
      'x-codex-primary-used-percent': '100',
      'x-codex-primary-window-minutes': '300',
      'x-codex-primary-reset-after-seconds': '600'
    }
    fake.responses.push([
      { type: 'response.created', response: { model: 'gpt-teste' } },
      {
        type: 'response.failed',
        response: {
          status: 'failed',
          error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' }
        }
      }
    ])
    r = await turn('e agora', 'fim do turno com response.failed')
    assert.equal(r.calls, 1)
    assert.match(r.last.message.content, /^Limite de uso da assinatura ChatGPT atingido/)
    q = quotaMod.chatgptQuota(p.id)!
    assert.deepEqual(
      q.windows.map((w) => [w.id, w.usedPercent]),
      [['session:codex:primary', 100]]
    )
  } finally {
    off()
    delete fake.cfg.responseHeaders
    delete fake.cfg.apiError
  }
})

test('chatgpt: log de depuração em <userData>/logs/chatgpt-debug.log (em ordem, uma linha por registro)', async () => {
  const { chatgptDebugLog, chatgptDebugLogPath, flushChatgptDebugLog } =
    await import('../src/main/chatgpt/debugLog.ts')
  const { readFileSync } = await import('node:fs')
  chatgptDebugLog('HTTP 429 corpo: {"error":{"type":"usage_limit_reached"}}')
  chatgptDebugLog('linha\ncom quebra')
  await flushChatgptDebugLog()
  const file = chatgptDebugLogPath()
  assert.equal(file, join(TMP, 'logs', 'chatgpt-debug.log'))
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  assert.match(
    lines.at(-2)!,
    /^\[\d{4}-\d\d-\d\dT.*\] HTTP 429 corpo: \{"error":\{"type":"usage_limit_reached"\}\}$/
  )
  assert.match(lines.at(-1)!, /\] linha\\ncom quebra$/)
})
