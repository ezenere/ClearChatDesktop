/* eslint-disable @typescript-eslint/no-explicit-any */
// Tela de provedores (2026-12-08): regras puras (@shared/providerRules — tipos oferecidos ao
// adicionar com os motores únicos, grupos da lista, motores duplicados, id do provedor novo vindo
// do renderer, ChatGPT só depois do login) e o descarte do login provisório do ChatGPT no main
// (chatgpt/auth.ts), contra a OpenAI FALSA (e2e/fakes/fakeOpenai.ts, 127.0.0.1) — nada chama a
// OpenAI de verdade.
// Rodar: node --import ./e2e/ts-hooks.mjs --test e2e/providerRules.test.ts
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startFakeOpenai, type FakeOpenai } from './fakes/fakeOpenai.ts'
import {
  duplicateEngines,
  isProviderIdCandidate,
  newProviderError,
  providerFormKinds,
  providerSaveBlock,
  splitProviders
} from '../src/shared/providerRules.ts'

const TMP = mkdtempSync(join(tmpdir(), 'provider-rules-'))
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

const P = (id: string, kind: string, baseUrl = ''): any => ({ id, kind, baseUrl })
const UUID = '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b'

test('tipos ao adicionar: Claude Code e Antigravity só se ainda não existem; o atual sempre fica', () => {
  const all = [
    'openai',
    'openrouter',
    'anthropic',
    'elevenlabs',
    'claude-code',
    'antigravity',
    'chatgpt'
  ]
  assert.deepEqual(providerFormKinds([], 'openrouter'), all)
  const withCc = [P('a', 'openrouter'), P('cc', 'claude-code')]
  const k1 = providerFormKinds(withCc, 'openrouter', 'novo')
  assert.ok(!k1.includes('claude-code'), 'Claude Code já existe → some ao adicionar')
  assert.ok(k1.includes('antigravity') && k1.includes('chatgpt'))
  // o ChatGPT pode ter vários
  const k2 = providerFormKinds([...withCc, P('g', 'chatgpt'), P('ag', 'antigravity')], 'openai')
  assert.deepEqual(k2, ['openai', 'openrouter', 'anthropic', 'elevenlabs', 'chatgpt'])
  // editar o próprio Claude Code: o tipo dele continua na lista
  assert.ok(providerFormKinds(withCc, 'claude-code', 'cc').includes('claude-code'))
  // motor sem `kind` (registro antigo): inferido pela URL
  assert.ok(
    !providerFormKinds([P('x', undefined as any, 'antigravity://local')], 'openai').includes(
      'antigravity'
    )
  )
  // duplicado vindo do sync: editar um deles mantém o tipo atual (sem sumir do Select)
  const dup = [P('cc', 'claude-code'), P('cc2', 'claude-code')]
  assert.ok(providerFormKinds(dup, 'claude-code', 'cc2').includes('claude-code'))
})

test('lista: assinaturas (motores, depois ChatGPT) separadas das APIs; duplicados só avisam', () => {
  const ps = [
    P('or', 'openrouter'),
    P('g1', 'chatgpt'),
    P('ag', 'antigravity'),
    P('el', 'elevenlabs'),
    P('cc', 'claude-code'),
    P('g2', 'chatgpt')
  ]
  const { subscriptions, apis } = splitProviders(ps)
  assert.deepEqual(
    subscriptions.map((p) => p.id),
    ['cc', 'ag', 'g1', 'g2']
  )
  assert.deepEqual(
    apis.map((p) => p.id),
    ['or', 'el']
  )
  assert.deepEqual(duplicateEngines(ps), [])
  assert.deepEqual(duplicateEngines([...ps, P('cc2', 'claude-code')]), ['claude-code'])
  // dois ChatGPT não são "duplicados" (cada um é uma conta)
  assert.deepEqual(duplicateEngines([P('a', 'chatgpt'), P('b', 'chatgpt')]), [])
})

test('id do provedor novo vindo do renderer: UUID v4, ainda livre; ChatGPT só já conectado', () => {
  assert.equal(isProviderIdCandidate(UUID), true)
  assert.equal(isProviderIdCandidate(crypto.randomUUID()), true)
  for (const bad of [
    '',
    'p1',
    UUID.toUpperCase(),
    '3f2b8c1e-9a4d-1e6f-8b7a-1c2d3e4f5a6b', // versão 1
    `${UUID} `,
    `../${UUID}`,
    42,
    null,
    { id: UUID }
  ])
    assert.equal(isProviderIdCandidate(bad), false, String(bad))
  const base = { exists: () => false, chatgptLoggedIn: () => false }
  assert.equal(newProviderError({ ...base, id: undefined, kind: 'openrouter' }), null)
  assert.equal(newProviderError({ ...base, id: UUID, kind: 'openrouter' }), null)
  assert.equal(newProviderError({ ...base, id: 'p1', kind: 'openai' }), 'Id de provedor inválido.')
  assert.match(
    newProviderError({ ...base, id: UUID, kind: 'openai', exists: () => true })!,
    /Já existe/
  )
  assert.match(newProviderError({ ...base, id: UUID, kind: 'chatgpt' })!, /Entre com a sua conta/)
  assert.match(newProviderError({ ...base, id: undefined, kind: 'chatgpt' })!, /Entre com/)
  assert.equal(
    newProviderError({ ...base, id: UUID, kind: 'chatgpt', chatgptLoggedIn: (i) => i === UUID }),
    null
  )
  // o botão: só o ChatGPT NOVO sem login fica bloqueado
  assert.match(
    providerSaveBlock({ kind: 'chatgpt', isNew: true, chatgptLoggedIn: false })!,
    /Entre com a sua conta do ChatGPT/
  )
  assert.equal(providerSaveBlock({ kind: 'chatgpt', isNew: true, chatgptLoggedIn: true }), null)
  assert.equal(providerSaveBlock({ kind: 'chatgpt', isNew: false, chatgptLoggedIn: false }), null)
  assert.equal(providerSaveBlock({ kind: 'openrouter', isNew: true, chatgptLoggedIn: false }), null)
})

test('ChatGPT: login no id provisório; descartar (formulário fechado sem salvar) revoga e apaga tudo', async () => {
  const a = await import('../src/main/chatgpt/auth.ts')
  a.configureChatgptAuth({ openUrl: (u) => fake.authorize(u) })
  const id = crypto.randomUUID()
  assert.deepEqual(await a.chatgptLogin(id), { ok: true, email: 'pessoa@exemplo.com' })
  assert.equal(a.chatgptStatus(id).loggedIn, true)
  const revokes = fake.log.filter((l) => l.path === '/revoke').length
  await a.discardChatgptLogin(id)
  assert.equal(fake.log.filter((l) => l.path === '/revoke').length, revokes + 1, 'revogou')
  // nada fica no setting local: nem tokens, nem o cliente/conta (o provedor nunca existiu)
  assert.deepEqual(a.chatgptStatus(id), { loggedIn: false })
  const { getDb } = await import('../src/main/db.ts')
  const row = getDb().prepare("SELECT value FROM settings WHERE key = 'chatgptAuth'").get() as any
  assert.ok(!String(row?.value ?? '').includes(id), 'o id provisório sumiu do chatgptAuth')
  // descartar um id sem login: nada acontece (nem chamada à OpenAI)
  const before = fake.log.length
  await a.discardChatgptLogin(crypto.randomUUID())
  assert.equal(fake.log.length, before)
})

test('ChatGPT: descartar com o login em andamento cancela — nada é gravado', async () => {
  const a = await import('../src/main/chatgpt/auth.ts')
  let release: () => void = () => {}
  let pendingUrl = ''
  // o "navegador" só responde quando liberado (o usuário ainda está na página da OpenAI)
  a.configureChatgptAuth({
    openUrl: (u) => {
      pendingUrl = u
      return new Promise<void>((r) => (release = r))
    }
  })
  const id = crypto.randomUUID()
  const p = a.chatgptLogin(id)
  await new Promise((r) => setTimeout(r, 50))
  release()
  await a.discardChatgptLogin(id)
  const r = await p
  assert.equal(r.ok, false)
  if (!r.ok) assert.match(r.error, /cancelado/)
  assert.ok(pendingUrl.includes('/api/accounts/authorize'))
  assert.deepEqual(a.chatgptStatus(id), { loggedIn: false })
})

test('ChatGPT: ao subir, login de formulário novo não salvo (marcado) é revogado; o de provedor salvo fica', async () => {
  const a = await import('../src/main/chatgpt/auth.ts')
  a.configureChatgptAuth({ openUrl: (u) => fake.authorize(u) })
  const orphan = crypto.randomUUID()
  const saved = crypto.randomUUID()
  const unmarked = crypto.randomUUID()
  for (const id of [orphan, saved, unmarked]) assert.equal((await a.chatgptLogin(id)).ok, true)
  a.markChatgptPending(orphan, true)
  a.markChatgptPending(saved, true)
  const revokes = fake.log.filter((l) => l.path === '/revoke').length
  await a.sweepOrphanChatgptLogins((id) => id === saved)
  assert.equal(fake.log.filter((l) => l.path === '/revoke').length, revokes + 1)
  assert.deepEqual(a.chatgptStatus(orphan), { loggedIn: false })
  assert.equal(a.chatgptStatus(saved).loggedIn, true, 'provedor salvo: o login fica')
  assert.equal(a.chatgptStatus(unmarked).loggedIn, true, 'só os ids marcados são varridos')
  const { getDb } = await import('../src/main/db.ts')
  const row = getDb()
    .prepare("SELECT value FROM settings WHERE key = 'chatgptPendingProviders'")
    .get() as any
  assert.equal(row, undefined, 'a marca some depois da varredura')
})
