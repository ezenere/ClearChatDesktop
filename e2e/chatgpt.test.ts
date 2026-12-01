/* eslint-disable @typescript-eslint/no-explicit-any */
// ChatGPT (assinatura) — login oficial "Sign in with ChatGPT" para apps locais + Responses API
// (plano-assinaturas.md §1), contra a OpenAI FALSA (e2e/fakes/fakeOpenai.ts, 127.0.0.1): nada chama
// a OpenAI de verdade. Cobre o corpo da Responses (instruções, itens, tools em namespace, omissões),
// o stream (texto, raciocínio, tool calls, uso, erros do plano), o login (registro dinâmico, PKCE,
// id_token pelo JWKS, escopo do plano, reentrada com o cliente emitido, sair revogando), a renovação
// (perto do vencimento, 401 → renova e repete, erro terminal → entrar de novo) e um turno no runner
// com tool e o raciocínio cifrado voltando no passo seguinte.
// Rodar: node --import ./e2e/ts-hooks.mjs --test e2e/chatgpt.test.ts
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startFakeOpenai, textEvents, type FakeOpenai } from './fakes/fakeOpenai.ts'
import { chatgptErrorText, parseChatgptModels } from '../src/shared/chatgpt.ts'
import {
  applyResponsesEvent,
  clearResponsesReasoning,
  responsesEnded,
  toResponsesBody
} from '../src/main/agent/adapters/responses.ts'
import { newAccumulator } from '../src/main/agent/llm.ts'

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
  assert.deepEqual(body.reasoning, { effort: 'high', summary: 'auto' })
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
  assert.deepEqual(first.reasoning, { effort: 'low', summary: 'auto' })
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
