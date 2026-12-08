/* eslint-disable @typescript-eslint/no-explicit-any */
// Protocolo 1.23.0 no RUNNER (sem Electron: `electron` substituído por um stub, banco SQLite num
// diretório temporário, dois provedores OpenAI-compatible FALSOS em 127.0.0.1 — "Conta Rica" responde,
// "Conta Pobre" devolve o 402 do OpenRouter). Cobre: a mensagem de erro do turno grava
// `meta.failure` + model/modelName/providerName da chamada que falhou; a request que SAI para o
// provedor leva o aviso de troca da chamada em curso e, depois, o aviso de falha no começo da
// mensagem seguinte; o resultado do `delegate_task` de um subagente sem crédito é SÓ a frase
// ("Erro: Sem crédito …", sem o HTTP cru) — em primeiro plano e no callback do segundo plano.
// Rodar: npm run test:unit
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TMP = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-notices-'))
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

const OR_402 =
  '{"error":{"message":"Insufficient credits. Add more using https://openrouter.ai/settings/credits","code":402}}'
const CREDIT = '[Sem crédito no provedor "Conta Pobre": a chamada a Pobre M (pobre/m) falhou.]'
const PHRASE = 'Erro: Sem crédito no provedor "Conta Pobre": a chamada a Pobre M (pobre/m) falhou.'

let server: Server
let base = ''
/** Corpos das chamadas ao provedor (com a rota). */
const hits: { path: string; body: any }[] = []
const textOf = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => p.text ?? '').join('') : ''
/** O que o usuário escreveu (sem os avisos derivados, que vêm em parágrafos "[…]"). */
const said = (c: any): string =>
  textOf(c)
    .split('\n\n')
    .filter((p) => !p.startsWith('['))
    .join(' ')
    .trim()

async function readBody(req: IncomingMessage): Promise<string> {
  let d = ''
  for await (const c of req) d += c
  return d
}
const chunk = (model: string, delta: any, finish?: string): string =>
  `data: ${JSON.stringify({ id: 'f', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }], ...(finish ? { usage: { prompt_tokens: 50, completion_tokens: 5 } } : {}) })}\n\n`

before(async () => {
  server = createServer((req, res) => {
    void (async () => {
      const url = req.url ?? ''
      const rich = url.startsWith('/rico/')
      if (req.method === 'GET' && url.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            data: [rich ? { id: 'rico/m', name: 'Rico M' } : { id: 'pobre/m', name: 'Pobre M' }]
          })
        )
        return
      }
      const body = JSON.parse((await readBody(req)) || '{}')
      hits.push({ path: url, body })
      if (!rich) {
        res.writeHead(402, { 'Content-Type': 'application/json' })
        res.end(OR_402)
        return
      }
      const msgs: any[] = body.messages ?? []
      const last = msgs[msgs.length - 1]
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
      const key = said(lastUser?.content).split(/\s+/)[0] ?? ''
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (last?.role === 'tool') {
        res.write(chunk(body.model, { role: 'assistant', content: `FIM: ${textOf(last.content)}` }))
        res.end(chunk(body.model, {}, 'stop') + 'data: [DONE]\n\n')
        return
      }
      if (key === 'delegue' || key === 'fundo') {
        res.write(
          chunk(body.model, {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `call_${hits.length}`,
                type: 'function',
                function: {
                  name: 'delegate_task',
                  arguments: JSON.stringify({
                    task: 'pesquise algo',
                    title: 'Pesquisa',
                    provider: 'Conta Pobre',
                    model: 'pobre/m',
                    ...(key === 'fundo' ? { background: true } : {})
                  })
                }
              }
            ]
          })
        )
        res.end(chunk(body.model, {}, 'tool_calls') + 'data: [DONE]\n\n')
        return
      }
      res.write(chunk(body.model, { role: 'assistant', content: `R${hits.length}` }))
      res.end(chunk(body.model, {}, 'stop') + 'data: [DONE]\n\n')
    })()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

type Mods = {
  runner: typeof import('../src/main/agent/runner.ts')
  repo: typeof import('../src/main/repo.ts')
  providers: typeof import('../src/main/providers.ts')
}
let mods: Mods | null = null
async function load(): Promise<Mods> {
  if (mods) return mods
  mods = {
    runner: await import('../src/main/agent/runner.ts'),
    repo: await import('../src/main/repo.ts'),
    providers: await import('../src/main/providers.ts')
  }
  return mods
}

after(async () => {
  if (mods) {
    for (const sid of mods.runner.runningSessions()) await mods.runner.stop(sid).catch(() => {})
    ;(await import('../src/main/db.ts')).closeDb()
  }
  server?.close()
  rmSync(TMP, { recursive: true, force: true })
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor<T>(
  fn: () => T | null | undefined | false,
  ms = 10_000,
  what = ''
): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`)
    await sleep(20)
  }
}

let rich = ''
let poor = ''
async function setup(): Promise<Mods> {
  const m = await load()
  if (!rich) {
    const mk = (name: string, path: string): string =>
      m.repo.providersRepo.create({
        name,
        baseUrl: `${base}/${path}/v1`,
        apiKey: 'k',
        headers: {}
      } as any).id
    rich = mk('Conta Rica', 'rico')
    poor = mk('Conta Pobre', 'pobre')
    // as listas em cache (o nome do modelo vai na mensagem e no aviso)
    await m.providers.listModels(m.repo.providersRepo.get(rich)!)
    await m.providers.listModels(m.repo.providersRepo.get(poor)!)
  }
  return m
}
async function newChat(enabledTools: string[] = []): Promise<{ chatId: string; sid: string }> {
  const { repo } = await setup()
  const { chat, session } = repo.chatsRepo.create({
    config: { providerId: rich, model: 'rico/m', cwd: TMP, enabledTools: enabledTools as any }
  })
  return { chatId: chat.id, sid: session.id }
}
const path = (sid: string): any[] => mods!.repo.messagesRepo.path(sid)
/** Manda e espera o turno acabar (ocioso ou com erro). */
async function turn(sid: string, text: string): Promise<void> {
  mods!.runner.send(sid, text)
  await sleep(30)
  await waitFor(() => !mods!.runner.isRunning(sid), 15_000, `turno "${text}"`)
}
const hitFor = (text: string): { path: string; body: any } =>
  [...hits].reverse().find((h) => {
    const u = [...(h.body.messages ?? [])].reverse().find((m: any) => m.role === 'user')
    return said(u?.content) === text
  })!

test('erro de crédito no turno: meta.failure + par da chamada; a request leva o aviso de troca e, depois, o de falha', async () => {
  const { repo } = await setup()
  const { chatId, sid } = await newChat()
  await turn(sid, 'oi')
  const first = path(sid).find((m) => m.message.role === 'assistant')
  assert.equal(first.meta.modelName, 'Rico M')
  assert.equal(first.meta.providerName, 'Conta Rica')

  // troca para a conta sem crédito (vale na próxima chamada)
  repo.chatsRepo.update(chatId, { config: { providerId: poor, model: 'pobre/m' } } as any)
  repo.sessionsRepo.setModel(sid, 'pobre/m') // como o IPC chats.update faz
  await turn(sid, 'de novo')
  const toPoor = hitFor('de novo')
  assert.ok(toPoor.path.startsWith('/pobre/'))
  const u = toPoor.body.messages.find(
    (m: any) => m.role === 'user' && said(m.content) === 'de novo'
  )
  assert.equal(
    textOf(u.content),
    '[Troca de modelo: agora responde Pobre M (pobre/m) pelo provedor "Conta Pobre"; antes era Rico M (rico/m) pelo provedor "Conta Rica".]\n\nde novo'
  )
  const err = path(sid).find((m) => m.meta.kind === 'error')
  assert.ok(err, 'mensagem de erro gravada')
  assert.deepEqual(err.meta.failure, { kind: 'credit' })
  assert.equal(err.meta.model, 'pobre/m')
  assert.equal(err.meta.modelName, 'Pobre M')
  assert.equal(err.meta.providerName, 'Conta Pobre')
  assert.match(err.meta.error, /HTTP 402.*Insufficient credits/, 'o cru continua no meta.error')

  // de volta à conta que responde: o aviso de falha abre a mensagem; sem troca (a última resposta
  // é do mesmo par) e sem o aviso de troca na mensagem da chamada que falhou
  repo.chatsRepo.update(chatId, { config: { providerId: rich, model: 'rico/m' } } as any)
  repo.sessionsRepo.setModel(sid, 'rico/m')
  await turn(sid, 'voltei')
  const back = hitFor('voltei')
  assert.ok(back.path.startsWith('/rico/'))
  const users = back.body.messages
    .filter((m: any) => m.role === 'user')
    .map((m: any) => textOf(m.content))
  assert.deepEqual(users, ['oi', 'de novo', `${CREDIT}\n\nvoltei`])
  assert.equal(JSON.stringify(back.body).split('Troca de modelo').length - 1, 0)
})

test('delegate_task com subagente sem crédito: o pai recebe SÓ a frase (primeiro plano)', async () => {
  const { repo } = await setup()
  const { chatId, sid } = await newChat(['delegate_task'])
  await turn(sid, 'delegue já')
  const tool = path(sid).find((m) => m.message.role === 'tool')
  assert.equal(tool.message.content, PHRASE)
  assert.equal(tool.meta.toolStatus, 'error')
  // o que voltou ao modelo do pai na request seguinte
  const fim = hits.at(-1)!
  const sent = fim.body.messages.find((m: any) => m.role === 'tool')
  assert.equal(textOf(sent.content), PHRASE)
  assert.ok(!JSON.stringify(fim.body).includes('402'), 'nada do HTTP cru')
  // o erro do subagente fica gravado com a falha classificada
  const sub = repo.sessionsRepo.list(chatId).find((s: any) => s.depth === 1)!
  const err = path(sub.id).find((m) => m.meta.kind === 'error')
  assert.deepEqual(err.meta.failure, { kind: 'credit' })
  assert.equal(err.meta.providerName, 'Conta Pobre')
})

test('delegate_task em segundo plano: o callback que chega ao pai também é só a frase', async () => {
  const { sid } = await setup().then(() => newChat(['delegate_task']))
  await turn(sid, 'fundo agora')
  const cb = await waitFor(
    () => path(sid).find((m) => m.meta.kind === 'subagent-callback'),
    15_000,
    'callback'
  )
  const text = textOf(cb.message.content)
  assert.match(text, /^\[Subagente "Pesquisa" \(id [^)]+\) falhou\]\n/)
  assert.ok(text.endsWith(`\n${PHRASE}`), text)
  assert.ok(!text.includes('HTTP'))
  await waitFor(() => !mods!.runner.isRunning(sid), 15_000, 'pai ocioso')
})
