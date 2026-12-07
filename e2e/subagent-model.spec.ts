/* eslint-disable @typescript-eslint/no-explicit-any */
// E2E da troca de modelo de um SUBAGENTE pela pílula do composer (app REAL buildado, Playwright +
// `e2e/launch.ts`, userData temporário, provedor OpenAI-compatible FALSO em 127.0.0.1 — nenhuma key,
// nenhum custo). Pedido do usuário (2026-12-07): "Não estou conseguindo mudar o modelo de um
// subagente (Ele abre as configurações do chat principal ao invés de abrir a caixa de seleção de
// modelo do subagente…)". Roteiro: o agente delega em segundo plano; o subagente fica no meio da 1ª
// chamada (o provedor falso segura a resposta) → abrir a subsessão → a pílula abre o popover DO
// SUBAGENTE (não as configurações do chat) → escolher outro modelo → a sessão grava o par novo, a
// config do chat não muda → a chamada SEGUINTE do subagente (ele estava rodando) já vai com o modelo
// novo; mensagem sua ao subagente também; a principal continua no modelo do chat. Capturas do
// popover e dos anéis ao lado da pílula, no escuro e no claro.
//
// Uso:
//   unset ELECTRON_RUN_AS_NODE
//   npm run build
//   CLEARCHAT_E2E_DIR=/tmp/algum-dir [CLEARCHAT_E2E_SHOTS=/pasta] node e2e/subagent-model.spec.ts
import type { ElectronApplication, Page } from 'playwright'
import { launchElectron } from './launch.ts'
import { createWriteStream, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const MODEL = 'fake/agente'
const OTHER = 'fake/outro'
const ROOT = resolve(import.meta.dirname, '..')
const BASE = resolve(
  process.env.CLEARCHAT_E2E_DIR || join(tmpdir(), 'clearchat-subagent-model-e2e')
)
const USER_DATA = join(BASE, 'userdata')
const CWD = join(BASE, 'projeto')
const SHOTS = resolve(process.env.CLEARCHAT_E2E_SHOTS || join(BASE, 'shots'))
/** Marca da tarefa do subagente (só nas mensagens dele). */
const TASK = 'TAREFA-SUB: ler a nota'

let server: Server | null = null
let fakeBase = ''
/** Requests ao provedor falso: de quem (principal/subagente) e com que modelo. */
const calls: { who: 'main' | 'sub'; model: string; user: string; tools: number }[] = []
/** A 1ª chamada do subagente fica presa até o teste soltar (ele está "rodando" enquanto isso). */
let releaseSub: () => void = () => {}
const subGate = new Promise<void>((r) => (releaseSub = r))

async function readBody(req: IncomingMessage): Promise<string> {
  let d = ''
  for await (const c of req) d += c
  return d
}

const textOf = (c: any): string =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c.map((p: any) => (p.type === 'text' ? p.text : '')).join('')
      : ''

async function startFake(): Promise<void> {
  server = createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && (req.url ?? '').endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            data: [
              { id: MODEL, name: 'Fake: Agente', context_length: 64_000 },
              { id: OTHER, name: 'Fake: Outro', context_length: 32_000 }
            ]
          })
        )
        return
      }
      const body = JSON.parse((await readBody(req)) || '{}')
      const msgs: any[] = body.messages ?? []
      const users = msgs.filter((m) => m.role === 'user').map((m) => textOf(m.content))
      // a 1ª mensagem do subagente é a tarefa (a principal recebe o aviso de conclusão com o título)
      const who = (users[0] ?? '').includes('TAREFA-SUB') ? 'sub' : 'main'
      const after = msgs.slice(msgs.map((m) => m.role).lastIndexOf('user') + 1)
      const tools = after.filter((m) => m.role === 'tool').length
      const user = users[users.length - 1] ?? ''
      calls.push({ who, model: body.model, user, tools })
      const base = { id: `f${calls.length}`, object: 'chat.completion.chunk', model: body.model }
      const send = (delta: any, finish: string): void => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta }] })}\n\n`)
        res.write(
          `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 1200, completion_tokens: 40, total_tokens: 1240 } })}\n\n`
        )
        res.end('data: [DONE]\n\n')
      }
      const toolCall = (name: string, args: unknown): any => ({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_${calls.length}`,
            type: 'function',
            function: { name, arguments: JSON.stringify(args) }
          }
        ]
      })
      if (who === 'sub') {
        // a 1ª chamada do subagente (a tarefa) espera o teste trocar o modelo; depois lê a nota
        if (user.includes('TAREFA-SUB') && tools === 0) {
          await subGate
          return send(toolCall('read_file', { path: 'nota.txt' }), 'tool_calls')
        }
        return send({ role: 'assistant', content: `SUB OK (${body.model})` }, 'stop')
      }
      if (user.startsWith('delegue') && tools === 0)
        return send(toolCall('delegate_task', { task: TASK, background: true }), 'tool_calls')
      return send({ role: 'assistant', content: `PRINCIPAL OK (${body.model})` }, 'stop')
    })()
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  fakeBase = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`
}

let app: ElectronApplication
let page: Page
const results: { name: string; ok: boolean; info?: string }[] = []
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const shot = (name: string): Promise<Buffer> =>
  page.screenshot({ path: join(SHOTS, `${name}.png`) })

async function step(name: string, fn: () => Promise<string | void>): Promise<void> {
  try {
    const info = await fn()
    results.push({ name, ok: true, info: info || undefined })
    console.log(`✔ ${name}${info ? ` — ${info}` : ''}`)
  } catch (e) {
    results.push({ name, ok: false, info: (e as Error).message })
    console.log(`✖ ${name} — ${(e as Error).message.split('\n').slice(0, 8).join('\n')}`)
    try {
      await shot(`FAIL-${name.replace(/[^\w]+/g, '_').slice(0, 60)}`)
      await page.keyboard.press('Escape')
    } catch {
      /* */
    }
  }
}

async function api<T = any>(path: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([p, a]) => {
      const fn = (p as string).split('.').reduce((o: any, k) => o[k], (window as any).api)
      return fn(...(a as unknown[]))
    },
    [path, args] as const
  ) as Promise<T>
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  ms: number,
  what: string
): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout esperando: ${what}`)
    await sleep(100)
  }
}

const composer = (): ReturnType<Page['locator']> =>
  page.getByTestId('composer-card').locator('textarea')
const pill = (): ReturnType<Page['locator']> => page.getByTestId('model-pill')
const quick = (): ReturnType<Page['locator']> => page.getByTestId('model-quick')

/** Aparência escura/clara (Configurações → Aparência) e recarrega a tela no mesmo chat. */
async function scheme(mode: 'dark' | 'light'): Promise<void> {
  const cur = (await api('settings.get', 'appearance')) ?? {}
  await api('settings.set', 'appearance', { ...cur, mode })
  await page.reload()
  await page.waitForLoadState('domcontentloaded')
  await page.waitForFunction((m) => document.documentElement.dataset.scheme === m, mode)
}

async function main(): Promise<void> {
  rmSync(BASE, { recursive: true, force: true })
  mkdirSync(USER_DATA, { recursive: true })
  mkdirSync(CWD, { recursive: true })
  writeFileSync(join(CWD, 'nota.txt'), 'nota do subagente\n')
  mkdirSync(SHOTS, { recursive: true })
  await startFake()

  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  delete env.ELECTRON_RUN_AS_NODE
  delete env.OPENROUTER_API_KEY
  env.CLEARCHAT_USER_DATA = USER_DATA
  // sem login nada vai à rede; mesmo assim, nunca o servidor real
  env.CLEARCHAT_SYNC_URL = 'http://127.0.0.1:9'
  app = await launchElectron({ args: [ROOT], env, timeout: 60_000 })
  const log = createWriteStream(join(BASE, 'main.log'), { flags: 'a' })
  app.process().stdout?.pipe(log)
  app.process().stderr?.pipe(log)
  page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await app.evaluate(({ BrowserWindow, session }) => {
    // microfone/câmera: sempre negados (nada de dispositivo real nos testes)
    session.defaultSession.setPermissionRequestHandler((_wc, _p, cb) => cb(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    BrowserWindow.getAllWindows()[0].setSize(1280, 820)
  })
  await page.waitForFunction(() => !!(window as any).api, null, { timeout: 30_000 })

  let chatId = ''
  let mainSid = ''
  let providerId = ''
  let subSid = ''
  await step('setup: provedor falso (2 modelos) e um chat que delega', async () => {
    providerId = (await api('providers.create', { name: 'Local', baseUrl: fakeBase, apiKey: 'k' }))
      .id
    const c = await api('chats.create', {
      title: 'Modelo do subagente',
      config: { providerId, model: MODEL, cwd: CWD, enabledTools: ['delegate_task', 'read_file'] }
    })
    chatId = c.id
    mainSid = c.mainSessionId
    await scheme('dark')
    await page.getByTestId('chat-item').filter({ hasText: 'Modelo do subagente' }).click()
    await composer().waitFor()
  })

  await step(
    'o agente delega em segundo plano; o subagente fica no meio da 1ª chamada',
    async () => {
      await composer().fill('delegue a leitura da nota')
      await page.getByTestId('composer-send').click()
      const sub = await waitFor(
        async () => (await api<any[]>('sessions.list', chatId)).find((s) => s.depth === 1),
        15_000,
        'subsessão criada'
      )
      subSid = sub.id
      await waitFor(
        async () => calls.some((c) => c.who === 'sub'),
        15_000,
        '1ª chamada do subagente'
      )
      const s = (await api<any[]>('sessions.list', chatId)).find((x) => x.id === subSid)
      assert.equal(s.status, 'running', 'subagente rodando')
      assert.equal(s.model, MODEL, 'subagente nasce com o modelo do chat')
    }
  )

  await step(
    'na subsessão, a pílula abre o seletor DO SUBAGENTE (não as configurações)',
    async () => {
      await page.getByRole('button', { name: 'Abrir subsessão' }).first().click()
      await page.getByText('Conversando com o subagente').waitFor()
      await pill().click()
      await quick().waitFor()
      assert.equal(await quick().getAttribute('data-scope'), 'subagent', 'popover do subagente')
      assert.equal(await page.getByTestId('chat-config-modal').count(), 0, 'sem configurações')
      await page.getByTestId('sub-model-picker').waitFor()
      assert.equal(await page.getByTestId('sub-model-picker').getAttribute('data-value'), MODEL)
      const effort = (await page.getByTestId('sub-model-effort').textContent()) ?? ''
      assert.ok(effort.includes('o do chat'), `raciocínio informado: ${effort}`)
      await shot('01-popover-subagente-escuro')
    }
  )

  await step('escolher outro modelo grava na subsessão; o chat continua no dele', async () => {
    await page.getByTestId('sub-model-picker').click()
    await page.locator(`[role="option"][data-model="${OTHER}"]`).click()
    await waitFor(
      async () =>
        (await api<any[]>('sessions.list', chatId)).find((x) => x.id === subSid)?.model === OTHER,
      5000,
      'modelo novo na subsessão'
    )
    const list = await api<any[]>('sessions.list', chatId)
    const s = list.find((x) => x.id === subSid)
    assert.equal(s.providerId, providerId, 'provedor da subsessão')
    const chat = (await api<any[]>('chats.list')).find((c) => c.id === chatId)
    assert.equal(chat.config.model, MODEL, 'config do chat intacta')
    assert.equal(list.find((x) => x.depth === 0)?.model, MODEL, 'principal intacta')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await waitFor(async () => (await pill().textContent())?.includes('Outro'), 3000, 'pílula')
  })

  await step(
    'a chamada SEGUINTE do subagente (ele estava rodando) vai com o modelo novo',
    async () => {
      releaseSub()
      await waitFor(
        async () =>
          (await api<any[]>('sessions.messages', subSid)).some((m) =>
            textOf(m.message.content).startsWith('SUB OK')
          ),
        15_000,
        'resposta final do subagente'
      )
      const sub = calls.filter((c) => c.who === 'sub')
      assert.equal(sub[0].model, MODEL, '1ª chamada (já em andamento) com o modelo antigo')
      assert.equal(sub[sub.length - 1].model, OTHER, `seguinte com o novo: ${JSON.stringify(sub)}`)
      return sub.map((c) => c.model).join(' → ')
    }
  )

  await step('mensagem sua ao subagente usa o modelo dele; a principal o do chat', async () => {
    await waitFor(
      async () =>
        (await api<any[]>('sessions.list', chatId)).find((x) => x.id === subSid)?.status !==
        'running',
      10_000,
      'subagente parado'
    )
    await composer().fill('oi, subagente')
    await page.getByTestId('composer-send').click()
    const c = await waitFor(
      async () => calls.find((x) => x.user.includes('oi, subagente')),
      10_000,
      'request do subagente'
    )
    assert.equal(c.who, 'sub')
    assert.equal(c.model, OTHER)
    await api('agent.send', mainSid, 'e a principal?')
    const m = await waitFor(
      async () => calls.find((x) => x.user.includes('e a principal?')),
      10_000,
      'request da principal'
    )
    assert.equal(m.who, 'main')
    assert.equal(m.model, MODEL)
  })

  await step('capturas: pílula + anéis e o popover, no claro', async () => {
    await sleep(500)
    const bar = page.getByTestId('composer-toolbar')
    await bar.screenshot({ path: join(SHOTS, '02-barra-escuro.png') })
    await scheme('light')
    // a tela recarregada volta à principal: abre a subsessão de novo
    await page.getByTestId('chat-item').filter({ hasText: 'Modelo do subagente' }).click()
    await page.getByRole('button', { name: 'Abrir subsessão' }).first().click()
    await page.getByText('Conversando com o subagente').waitFor()
    await sleep(400)
    await bar.screenshot({ path: join(SHOTS, '03-barra-claro.png') })
    await pill().click()
    await quick().waitFor()
    await sleep(300)
    await shot('04-popover-subagente-claro')
    await page.keyboard.press('Escape')
  })

  await app.close()
  server?.close()
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} passos ok`)
  process.exit(failed.length ? 1 : 0)
}

main().catch(async (e) => {
  console.error(e)
  try {
    await app?.close()
  } catch {
    /* */
  }
  server?.close()
  process.exit(1)
})
