/* eslint-disable @typescript-eslint/no-explicit-any */
// Nome do modelo gravado pelo host (protocolo 1.21.0, §4.3.8 — `MessageMeta.modelName`): o ponto
// central em `messagesRepo` (append / branch / insertAt / update) e a lista em cache de
// `providers.ts`, sem Electron (módulo `electron` substituído por um stub), banco SQLite num
// diretório temporário e um provedor OpenAI-compatible FALSO em 127.0.0.1 (nenhuma key real, nenhum
// custo). Cobre: lista fria (grava sem o nome, busca em segundo plano uma vez, a próxima mensagem
// sai com o nome), regravação (mesmo model preserva, model trocado recalcula, nome explícito fica),
// insertAt / nova versão, provedor da subsessão, falha da lista (1 tentativa a cada 10 min) e o
// fallback pelo modelo pedido (motores de assinatura respondem com o id resolvido do apelido).
// Rodar: npm run test:unit
import { after, before, mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TMP = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-modelnames-'))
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

// ---------------- provedor falso ----------------
// `/<nome>/v1/models`: `ok` e `sub` respondem a lista (com nomes diferentes), `fail` dá 500.
let server: Server
let root = ''
const gets = new Map<string, number>()
const LISTS: Record<string, unknown[]> = {
  ok: [
    { id: 'acme/m1', name: 'Acme M1' },
    { id: 'acme/m2', name: 'Acme: M2' },
    { id: 'acme/bare' },
    { id: 'acme/same', name: 'acme/same' }
  ],
  sub: [{ id: 'acme/m1', name: 'Sub M1' }]
}

before(async () => {
  server = createServer((req, res) => {
    const m = /^\/([^/]+)\/v1\/models$/.exec(req.url ?? '')
    const key = m?.[1] ?? '?'
    gets.set(key, (gets.get(key) ?? 0) + 1)
    if (req.method === 'GET' && m && LISTS[key]) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: LISTS[key] }))
      return
    }
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'pane' } }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

type Mods = {
  repo: typeof import('../src/main/repo.ts')
  providers: typeof import('../src/main/providers.ts')
}
let mods: Mods | null = null
async function load(): Promise<Mods> {
  if (mods) return mods
  mods = {
    repo: await import('../src/main/repo.ts'),
    providers: await import('../src/main/providers.ts')
  }
  return mods
}

after(async () => {
  if (mods) (await import('../src/main/db.ts')).closeDb()
  server?.close()
  rmSync(TMP, { recursive: true, force: true })
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor<T>(fn: () => T | null | undefined | false, what: string): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - t0 > 8000) throw new Error(`timeout: ${what}`)
    await sleep(20)
  }
}

async function provider(key: string): Promise<string> {
  const { repo } = await load()
  return repo.providersRepo.create({
    name: `Falso ${key}`,
    baseUrl: `${root}/${key}/v1`,
    apiKey: 'k',
    headers: {}
  } as any).id
}
async function newChat(
  providerId: string,
  model = 'acme/m1'
): Promise<{ chatId: string; sid: string }> {
  const { repo } = await load()
  const { chat, session } = repo.chatsRepo.create({
    config: { providerId, model, cwd: TMP, enabledTools: [] } as any
  })
  return { chatId: chat.id, sid: session.id }
}
const reply = (t: string): any => ({ role: 'assistant', content: t })
/** O que está gravado no banco (não só o retorno). */
const stored = (id: string): any => mods!.repo.messagesRepo.get(id)!.meta

let okId = ''
test('lista fria: grava sem o nome e busca a lista em segundo plano (uma vez); a próxima sai com o nome', async () => {
  const { repo, providers } = await load()
  okId = await provider('ok')
  const { sid } = await newChat(okId)
  const a = repo.messagesRepo.append(sid, reply('um'), { model: 'acme/m1', durationMs: 5 })
  assert.equal(a.meta.modelName, undefined, 'sem a lista: sem o nome (sem esperar a rede)')
  assert.equal(stored(a.id).modelName, undefined)
  assert.equal(stored(a.id).durationMs, 5, 'o resto do meta intacto')
  // a 2ª mensagem com a lista ainda chegando não dispara outra busca
  repo.messagesRepo.append(sid, reply('dois'), { model: 'acme/m1' })
  await waitFor(() => providers.cachedModelName(okId, 'acme/m1'), 'lista em cache')
  assert.equal(gets.get('ok'), 1, 'uma busca só')
  const b = repo.messagesRepo.append(sid, reply('três'), { model: 'acme/m1' })
  assert.equal(b.meta.modelName, 'Acme M1')
  assert.equal(stored(b.id).modelName, 'Acme M1', 'gravado no banco')
  assert.equal(stored(a.id).modelName, undefined, 'a antiga não ganha o nome depois')
  // sem `model` (mensagem do usuário, resultado de tool): nada
  const u = repo.messagesRepo.append(sid, { role: 'user', content: 'oi' }, {})
  assert.deepEqual(u.meta, {})
  // nome igual ao id ou ausente na lista: não grava
  assert.equal(
    repo.messagesRepo.append(sid, reply('x'), { model: 'acme/same' }).meta.modelName,
    undefined
  )
  assert.equal(
    repo.messagesRepo.append(sid, reply('y'), { model: 'acme/bare' }).meta.modelName,
    undefined
  )
  assert.equal(
    repo.messagesRepo.append(sid, reply('z'), { model: 'fora/da-lista' }).meta.modelName,
    undefined
  )
  assert.equal(gets.get('ok'), 1, 'com a lista em cache, nenhuma busca nova')
})

test('regravação: mesmo model preserva o nome; model trocado recalcula; nome explícito fica', async () => {
  const { repo } = await load()
  const { sid } = await newChat(okId)
  const m = repo.messagesRepo.append(sid, reply('r'), { model: 'acme/m1' })
  assert.equal(m.meta.modelName, 'Acme M1')
  // como o custo do /generation: espalha o meta e muda outro campo
  let u = repo.messagesRepo.update(m.id, m.message, {
    ...m.meta,
    usage: { promptTokens: 1, completionTokens: 2, cost: 0.5 }
  })
  assert.equal(u.meta.modelName, 'Acme M1')
  assert.equal(stored(m.id).usage.cost, 0.5)
  // meta remontado sem o nome, mesmo model → preserva o de antes
  u = repo.messagesRepo.update(m.id, m.message, { model: 'acme/m1', interrupted: true })
  assert.equal(stored(m.id).modelName, 'Acme M1')
  assert.equal(u.meta.interrupted, true)
  // edição do texto sem meta (IPC / sync): meta intacto
  repo.messagesRepo.update(m.id, reply('editado'))
  assert.equal(stored(m.id).modelName, 'Acme M1')
  assert.equal(stored(m.id).interrupted, true)
  // model trocado com o nome antigo espalhado → recalcula
  u = repo.messagesRepo.update(m.id, m.message, { ...stored(m.id), model: 'acme/m2' })
  assert.equal(u.meta.modelName, 'Acme: M2')
  assert.equal(stored(m.id).modelName, 'Acme: M2')
  // model trocado para um sem nome → o nome antigo sai
  repo.messagesRepo.update(m.id, m.message, { ...stored(m.id), model: 'fora/da-lista' })
  assert.equal('modelName' in stored(m.id), false)
  // model trocado com um nome novo informado → fica
  repo.messagesRepo.update(m.id, m.message, { model: 'acme/m1', modelName: 'Escolhido' })
  assert.equal(stored(m.id).modelName, 'Escolhido')
  // nome informado numa mensagem nova: limpo e cortado; igual ao id → não grava
  const long = repo.messagesRepo.append(sid, reply('l'), {
    model: 'acme/m1',
    modelName: `  ${'n'.repeat(100)} `
  })
  assert.equal(long.meta.modelName, 'n'.repeat(64))
  const same = repo.messagesRepo.append(sid, reply('s'), { model: 'acme/m1', modelName: 'acme/m1' })
  assert.equal('modelName' in same.meta, false)
})

test('insertAt e nova versão (branch) também gravam; subsessão usa o provedor dela', async () => {
  const { repo, providers } = await load()
  const { chatId, sid } = await newChat(okId)
  const first = repo.messagesRepo.append(sid, { role: 'user', content: 'pergunta' }, {})
  const ans = repo.messagesRepo.append(sid, reply('resposta'), { model: 'acme/m1' })
  // fronteira de compactação inserida antes da pergunta
  const r = repo.messagesRepo.insertAt(
    sid,
    first.seq,
    { role: 'user', content: 'resumo' },
    {
      synthetic: true,
      kind: 'compaction',
      model: 'acme/m2'
    }
  )
  assert.equal(r.message.meta.modelName, 'Acme: M2')
  assert.equal(stored(r.message.id).modelName, 'Acme: M2')
  const alt = repo.messagesRepo.addSibling(ans.id, reply('outra'), { model: 'acme/m2' })
  assert.equal(alt.meta.modelName, 'Acme: M2')
  // subsessão com provedor próprio: o nome vem da lista DELE
  const subId = await provider('sub')
  await providers.listModels(repo.providersRepo.get(subId)!)
  const sub = repo.sessionsRepo.create({
    chatId,
    parentSessionId: sid,
    parentToolCallId: null,
    depth: 1,
    model: 'acme/m1',
    providerId: subId,
    title: 's',
    task: 't',
    status: 'done'
  } as any)
  assert.equal(
    repo.messagesRepo.append(sub.id, reply('sub'), { model: 'acme/m1' }).meta.modelName,
    'Sub M1'
  )
  assert.equal(
    repo.messagesRepo.append(sid, reply('main'), { model: 'acme/m1' }).meta.modelName,
    'Acme M1',
    'a principal segue o provedor do chat'
  )
})

test('lista que falha: grava sem o nome e tenta de novo só depois de 10 min', async () => {
  const { repo, providers } = await load()
  const failId = await provider('fail')
  const { sid } = await newChat(failId)
  const a = repo.messagesRepo.append(sid, reply('a'), { model: 'acme/m1' })
  await waitFor(() => gets.get('fail') === 1, 'a busca da lista')
  await sleep(100)
  const b = repo.messagesRepo.append(sid, reply('b'), { model: 'acme/m1' })
  await sleep(150)
  assert.equal(gets.get('fail'), 1, 'sem nova tentativa dentro do intervalo')
  assert.equal(a.meta.modelName, undefined)
  assert.equal(b.meta.modelName, undefined)
  assert.equal(providers.cachedModelName(failId, 'acme/m1'), undefined)
  // passados os 10 min, a próxima mensagem tenta de novo
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 10 * 60_000 + 1 })
  try {
    repo.messagesRepo.append(sid, reply('c'), { model: 'acme/m1' })
  } finally {
    mock.timers.reset()
  }
  await waitFor(() => gets.get('fail') === 2, 'nova tentativa depois do intervalo')
})

test('cachedModelName: id respondido fora da lista → o nome do modelo pedido (nunca o id do pedido)', async () => {
  const { providers } = await load()
  assert.equal(providers.cachedModelName(okId, 'acme/m1'), 'Acme M1')
  assert.equal(providers.cachedModelName(okId, 'acme/m1-2026-12-01', 'acme/m1'), 'Acme M1')
  assert.equal(
    providers.cachedModelName(okId, 'acme/bare-2026', 'acme/bare'),
    undefined,
    'pedido sem nome na lista: nada (não grava o apelido como nome)'
  )
  assert.equal(providers.cachedModelName(okId, 'x', 'y'), undefined)
  assert.equal(providers.cachedModelName(okId, null), undefined)
  assert.equal(providers.cachedModelName('sem-cache', 'acme/m1'), undefined)
  assert.equal(providers.cachedModelName(null, 'acme/m1'), undefined)
})

// `MessageMeta.providerName` (1.21.0, §4.3.8): o provedor que atendeu — a mesma regra do modelName
test('providerName: o informado fica (limpo e cortado); senão o provedor da sessão; regravação preserva', async () => {
  const { repo } = await load()
  const { sid } = await newChat(okId)
  const a = repo.messagesRepo.append(sid, reply('a'), { model: 'acme/m1' })
  assert.equal(a.meta.providerName, 'Falso ok', 'sem informar: o provedor da sessão agora')
  assert.equal(stored(a.id).providerName, 'Falso ok')
  // o runner informa o que atendeu (ex.: o provedor da chamada de voz)
  const b = repo.messagesRepo.append(sid, reply('b'), {
    model: 'acme/m1',
    providerName: '  Voz   da chamada '
  })
  assert.equal(stored(b.id).providerName, 'Voz da chamada')
  // meta remontado sem o campo, mesmo model → preserva
  repo.messagesRepo.update(b.id, b.message, { model: 'acme/m1', interrupted: true })
  assert.equal(stored(b.id).providerName, 'Voz da chamada')
  // edição do texto sem meta: intacto
  repo.messagesRepo.update(b.id, reply('b2'))
  assert.equal(stored(b.id).providerName, 'Voz da chamada')
  // model trocado com o nome antigo espalhado → recalcula (provedor da sessão)
  repo.messagesRepo.update(b.id, b.message, { ...stored(b.id), model: 'acme/m2' })
  assert.equal(stored(b.id).providerName, 'Falso ok')
  const long = repo.messagesRepo.append(sid, reply('l'), {
    model: 'acme/m1',
    providerName: 'p'.repeat(80)
  })
  assert.equal(long.meta.providerName, 'p'.repeat(64))
  // sem model (usuário, resultado de tool): nada
  const u = repo.messagesRepo.append(sid, { role: 'user', content: 'x' }, {})
  assert.equal('providerName' in u.meta, false)
  // provedor que não existe mais: sem o campo — e a regravação não o inventa depois
  const gone = await newChat('provedor-apagado')
  const g = repo.messagesRepo.append(gone.sid, reply('g'), { model: 'acme/m1' })
  assert.equal('providerName' in stored(g.id), false)
  repo.messagesRepo.update(g.id, g.message, { model: 'acme/m1', durationMs: 3 })
  assert.equal('providerName' in stored(g.id), false)
})
