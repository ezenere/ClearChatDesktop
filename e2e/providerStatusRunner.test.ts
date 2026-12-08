/* eslint-disable @typescript-eslint/no-explicit-any */
// Situação dos provedores no `list_models` — a fiação com o runner REAL (item A, 2026-12-08): uma
// chamada que falha por falta de crédito grava a última falha do provedor (setting local), uma que dá
// certo a limpa, e o `list_models` que o MODELO chama mostra "situação: sem crédito desde …" no
// cabeçalho do provedor que está sem crédito — antes de ele lançar subagentes. Módulo `electron`
// trocado por um stub, banco temporário e dois provedores falsos em 127.0.0.1 (nenhuma chave real,
// nenhuma API real). Rodar: npm run test:unit
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const TMP = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-pstatus-'))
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

const MODEL = 'fake/agent'
// Dois provedores no MESMO servidor: A em /v1 (sempre ok), B em /v1b (sem crédito enquanto `bBroke`).
let server: Server
let origin = ''
let bBroke = true
const textOf = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => p.text ?? '').join('') : ''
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
      const isB = (req.url ?? '').startsWith('/v1b')
      if (req.method === 'GET' && (req.url ?? '').endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: MODEL, context_length: 64000 }] }))
        return
      }
      const body = JSON.parse((await readBody(req)) || '{}')
      if (isB && bBroke) {
        res.writeHead(402, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            error: {
              code: 402,
              message: 'Insufficient credits. Add more using https://openrouter.ai/settings/credits'
            }
          })
        )
        return
      }
      const msgs: any[] = body.messages ?? []
      const last = msgs[msgs.length - 1]
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
      const key = textOf(lastUser?.content).trim().split(/\s+/)[0] || ''
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (last?.role !== 'tool' && key === 'modelos') {
        res.write(
          chunk(body.model, {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_modelos',
                type: 'function',
                function: { name: 'list_models', arguments: '{}' }
              }
            ]
          })
        )
        res.end(chunk(body.model, {}, 'tool_calls') + 'data: [DONE]\n\n')
        return
      }
      res.write(
        chunk(body.model, { role: 'assistant', content: last?.role === 'tool' ? 'FIM' : 'OK' })
      )
      res.end(chunk(body.model, {}, 'stop') + 'data: [DONE]\n\n')
    })()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

type Mods = {
  runner: typeof import('../src/main/agent/runner.ts')
  repo: typeof import('../src/main/repo.ts')
  status: typeof import('../src/main/providerStatus.ts')
  db: typeof import('../src/main/db.ts')
}
let m: Mods
before(async () => {
  m = {
    runner: await import('../src/main/agent/runner.ts'),
    repo: await import('../src/main/repo.ts'),
    status: await import('../src/main/providerStatus.ts'),
    db: await import('../src/main/db.ts')
  }
})
after(async () => {
  for (const sid of m?.runner.runningSessions() ?? []) await m.runner.stop(sid).catch(() => {})
  m?.db.closeDb()
  server?.close()
  rmSync(TMP, { recursive: true, force: true })
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor<T>(fn: () => T | null | undefined | false, ms = 8000): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error('timeout')
    await sleep(20)
  }
}

const provider = (name: string, baseUrl: string): string =>
  m.repo.providersRepo.create({ name, baseUrl, apiKey: 'k', headers: {} } as any).id
function chatOn(providerId: string, enabledTools: string[] = []): { chatId: string; sid: string } {
  const { chat, session } = m.repo.chatsRepo.create({
    config: { providerId, model: MODEL, cwd: TMP, enabledTools: enabledTools as any }
  })
  return { chatId: chat.id, sid: session.id }
}
const idle = (sid: string): Promise<unknown> =>
  waitFor(() => !m.runner.isRunning(sid) && m.repo.sessionsRepo.get(sid)!.status !== 'running')

test('a chamada sem crédito grava a última falha do provedor; o sucesso depois a limpa; o list_models mostra enquanto vale', async () => {
  const a = provider('Falso A', `${origin}/v1`)
  const b = provider('Falso B', `${origin}/v1b`)
  assert.equal(m.status.providerStatus.active(b), null)

  // B sem crédito (402): o turno falha e a falha fica gravada no provedor
  const onB = chatOn(b)
  m.runner.send(onB.sid, 'oi')
  await sleep(50)
  await idle(onB.sid)
  const err = m.repo.messagesRepo.path(onB.sid).find((x) => x.meta.kind === 'error')
  assert.equal(err?.meta.failure?.kind, 'credit', 'a mensagem de erro leva a falha (1.23.0)')
  const f = m.status.providerStatus.active(b)
  assert.equal(f?.kind, 'credit')
  assert.equal(f?.model, MODEL)
  assert.equal(m.status.providerStatus.active(a), null, 'o outro provedor não é afetado')

  // o agente (provedor A) chama list_models: B aparece com a situação; A (ok) sem
  const onA = chatOn(a, ['list_models'])
  m.runner.send(onA.sid, 'modelos')
  const tool = await waitFor(
    () =>
      !m.runner.isRunning(onA.sid) &&
      m.repo.messagesRepo
        .path(onA.sid)
        .find(
          (x) => x.message.role === 'tool' && (x.message as any).tool_call_id === 'call_modelos'
        )
  )
  const text = textOf((tool.message as any).content)
  const lines = text.split('\n')
  assert.match(lines[0], /^\[modelos de 2 provedores/)
  assert.ok(
    lines.some((l) => l === '[Falso A] (provedor desta sessão)'),
    text
  )
  assert.ok(
    lines.some((l) => /^\[Falso B\] · situação: sem crédito desde \d{2}:\d{2}$/.test(l)),
    text
  )
  assert.ok(m.status.providerStatus.get(a)?.okAt, 'o sucesso de A também fica gravado')

  // B volta a ter crédito: o próximo sucesso limpa a falha
  bBroke = false
  m.runner.send(onB.sid, 'de novo')
  await sleep(50)
  await idle(onB.sid)
  assert.equal(m.status.providerStatus.active(b), null, 'sucesso depois da falha: não vale mais')
  m.runner.send(onA.sid, 'modelos')
  await sleep(50)
  await idle(onA.sid)
  const tools = m.repo.messagesRepo
    .path(onA.sid)
    .filter((x) => x.message.role === 'tool' && (x.message as any).tool_call_id === 'call_modelos')
  const text2 = textOf((tools.at(-1)!.message as any).content)
  assert.ok(!text2.includes('situação'), text2)
})
