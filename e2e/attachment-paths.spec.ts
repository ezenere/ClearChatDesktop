/* eslint-disable @typescript-eslint/no-explicit-any */
// E2E do caminho dos anexos para as tools (protocolo 1.20.0 — app REAL buildado, Playwright +
// `e2e/launch.ts`, userData temporário, provedor OpenAI-compatible FALSO em 127.0.0.1 — nenhuma key,
// nenhum custo; microfone/câmera sempre negados): imagem colada no composer → a request leva a
// imagem e, logo depois, a linha `[cópia do anexo "…" (imagem, …) para as tools: <caminho>]`; o
// modelo (roteirizado) lê a cópia com read_file com o chat CONFINADO à raiz (a cópia fica fora dela)
// e passa a imagem a um subagente pelo `attachments` do delegate_task (o subagente recebe a imagem e
// a linha da cópia dele); a mensagem de tarefa mostra o anexo; o interruptor "Caminho dos anexos"
// (Configurações do chat › Chat › Raiz e ambiente) desligado → a próxima request vai sem a linha.
// As cópias ficam em <userData>/tmp-copies (CLEARCHAT_USER_DATA isola — nunca a pasta do app real).
//
// Uso:
//   unset ELECTRON_RUN_AS_NODE
//   npm run build
//   CLEARCHAT_E2E_DIR=/tmp/algum-dir [CLEARCHAT_E2E_SHOTS=/pasta] node e2e/attachment-paths.spec.ts
import type { ElectronApplication, Page } from 'playwright'
import { launchElectron } from './launch.ts'
import { closeChatConfig, openChatConfig } from './uiHelpers.ts'
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { deflateSync, crc32 } from 'node:zlib'
import assert from 'node:assert/strict'

const MODEL = 'fake/vision'
const ROOT = resolve(import.meta.dirname, '..')
const BASE = resolve(
  process.env.CLEARCHAT_E2E_DIR || join(tmpdir(), 'clearchat-attachment-paths-e2e')
)
const USER_DATA = join(BASE, 'userdata')
const CWD = join(BASE, 'projeto')
const SHOTS = resolve(process.env.CLEARCHAT_E2E_SHOTS || join(BASE, 'shots'))
const COPIES = join(USER_DATA, 'tmp-copies', 'attachments')
const TASK = 'TAREFA-SUB: descreva a imagem anexada'
const LINE_RE = /^\[cópia do anexo "(.+)" \(imagem, [^)]+\) para as tools: (.+)\]$/

function solidPng(w: number, h: number, rgb: [number, number, number]): Buffer {
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(w).fill(rgb).flat())])
  const raw = Buffer.concat(Array(h).fill(row))
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(td))
    return Buffer.concat([len, td, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}
const PNG = solidPng(48, 32, [30, 110, 220])

// ---------------- provedor falso (roteirizado pela request) ----------------

let server: Server | null = null
let fakeBase = ''
const bodies: any[] = []
/** Caminho da cópia que o modelo "viu" na 1ª request (o roteiro usa nas tools). */
let seenPath = ''

async function readBody(req: IncomingMessage): Promise<string> {
  let d = ''
  for await (const c of req) d += c
  return d
}

const textsOf = (m: any): string[] =>
  typeof m?.content === 'string'
    ? [m.content]
    : (m?.content ?? []).filter((p: any) => p.type === 'text').map((p: any) => p.text)
const lineIn = (m: any): RegExpMatchArray | null => {
  for (const t of textsOf(m)) {
    const r = LINE_RE.exec(t)
    if (r) return r
  }
  return null
}
const isSub = (b: any): boolean =>
  (b.messages ?? []).some((m: any) => m.role === 'user' && textsOf(m).some((t) => t === TASK))

/** Nome da tool da última resposta do agente (a resposta pendente é o resultado dela). */
const lastCall = (b: any): string | undefined =>
  [...(b.messages ?? [])].reverse().find((m: any) => m.role === 'assistant')?.tool_calls?.[0]
    ?.function?.name

/**
 * O que o modelo falso responde: texto ou uma chamada de tool. Pelo estado (no Chat Completions a
 * mídia da read_file vai numa mensagem `user` depois do bloco de tools — a última nem sempre é `tool`).
 */
function script(b: any): { text?: string; call?: { name: string; args: any } } {
  if (isSub(b)) return { text: 'Um retângulo azul.' }
  const call = lastCall(b)
  if (call === 'read_file')
    return { call: { name: 'delegate_task', args: { task: TASK, attachments: [seenPath] } } }
  if (call === 'delegate_task') return { text: 'Pronto.' }
  const user = [...(b.messages ?? [])].reverse().find((m: any) => m.role === 'user')
  const line = lineIn(user)
  if (line && !seenPath) {
    seenPath = line[2]
    return { call: { name: 'read_file', args: { path: seenPath } } }
  }
  return { text: 'Certo.' }
}

async function startFake(): Promise<void> {
  server = createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && (req.url ?? '').endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            data: [
              {
                id: MODEL,
                context_length: 64_000,
                architecture: { input_modalities: ['text', 'image'] },
                supported_parameters: ['tools']
              }
            ]
          })
        )
        return
      }
      const body = JSON.parse((await readBody(req)) || '{}')
      bodies.push(body)
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const base = { id: `f${bodies.length}`, object: 'chat.completion.chunk', model: body.model }
      const chunk = (o: unknown): boolean => res.write(`data: ${JSON.stringify(o)}\n\n`)
      const r = script(body)
      if (r.call) {
        chunk({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${bodies.length}`,
                    type: 'function',
                    function: { name: r.call.name, arguments: JSON.stringify(r.call.args) }
                  }
                ]
              }
            }
          ]
        })
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
      } else {
        chunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: r.text } }] })
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
      }
      res.end('data: [DONE]\n\n')
    })()
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  fakeBase = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`
}

// ---------------- helpers ----------------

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
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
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

async function pasteImage(): Promise<string> {
  const chips = page.locator('[data-attachment-chip]')
  const before = await chips.count()
  await composer().evaluate((el, bytes) => {
    const dt = new DataTransfer()
    dt.items.add(new File([new Uint8Array(bytes)], 'image.png', { type: 'image/png' }))
    el.dispatchEvent(
      new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
    )
  }, Array.from(PNG))
  await waitFor(async () => (await chips.count()) > before, 10_000, 'chip do anexo colado')
  return (await chips.nth(before).getAttribute('data-attachment-chip')) ?? ''
}

async function send(text: string): Promise<void> {
  await composer().click()
  await composer().fill(text)
  await composer().press('Enter')
}

// ---------------- roteiro ----------------

async function main(): Promise<void> {
  rmSync(BASE, { recursive: true, force: true })
  mkdirSync(USER_DATA, { recursive: true })
  mkdirSync(CWD, { recursive: true })
  mkdirSync(SHOTS, { recursive: true })
  await startFake()

  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  delete env.ELECTRON_RUN_AS_NODE
  delete env.OPENROUTER_API_KEY
  // as cópias vão para <userData>/tmp-copies (não a base descartável do carregador dos testes)
  delete env.CLEARCHAT_ATTACHMENT_COPY_BASE
  env.CLEARCHAT_USER_DATA = USER_DATA
  env.CLEARCHAT_SYNC_URL = 'http://127.0.0.1:9'
  app = await launchElectron({ args: [ROOT], env, timeout: 60_000 })
  const log = createWriteStream(join(BASE, 'main.log'), { flags: 'a' })
  app.process().stdout?.pipe(log)
  app.process().stderr?.pipe(log)
  page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await app.evaluate(({ BrowserWindow, session }) => {
    session.defaultSession.setPermissionRequestHandler((_wc, _p, cb) => cb(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    BrowserWindow.getAllWindows()[0].setSize(1440, 900)
  })
  await page.waitForFunction(() => !!(window as any).api, null, { timeout: 30_000 })

  let chatId = ''
  await step('setup: provedor falso (visão) e chat confinado à raiz', async () => {
    const p = await api('providers.create', { name: 'Local', baseUrl: fakeBase, apiKey: 'k' })
    const c = await api('chats.create', {
      title: 'Caminho dos anexos',
      config: {
        providerId: p.id,
        model: MODEL,
        cwd: CWD,
        confineToRoot: true,
        enabledTools: ['read_file', 'delegate_task']
      }
    })
    chatId = c.id
    await page.reload()
    await page.waitForLoadState('domcontentloaded')
    await page.getByTestId('chat-item').filter({ hasText: 'Caminho dos anexos' }).click()
    await page.getByTestId('composer-card').waitFor()
  })

  let pasted = ''
  await step('imagem colada → request com a imagem e a linha da cópia logo depois', async () => {
    pasted = await pasteImage()
    const before = bodies.length
    await send('veja isto')
    await waitFor(() => bodies.length > before, 15_000, '1ª request')
    const u = [...bodies[before].messages].reverse().find((m: any) => m.role === 'user')
    const types = u.content.map((p: any) => p.type)
    assert.deepEqual(types, ['image_url', 'text', 'text'], JSON.stringify(types))
    assert.ok(u.content[0].image_url.url.startsWith('data:image/png;base64,'))
    const m = LINE_RE.exec(u.content[1].text)
    assert.ok(m, `linha: ${u.content[1].text}`)
    assert.equal(m![1], pasted)
    assert.ok(m![2].startsWith(COPIES), `cópia isolada no userData: ${m![2]}`)
    assert.deepEqual(readFileSync(m![2]), PNG, 'a cópia tem os bytes do anexo')
    assert.equal(u.content[2].text, 'veja isto')
    return m![2]
  })

  await step(
    'read_file lê a cópia mesmo confinado; delegate_task leva a imagem ao subagente',
    async () => {
      // o roteiro: read_file(cópia) → delegate_task(attachments: [cópia]) → subagente → "Pronto."
      const back = await waitFor(
        () => bodies.find((b) => !isSub(b) && lastCall(b) === 'delegate_task'),
        30_000,
        'resultado do subagente de volta ao agente'
      )
      assert.match(
        JSON.stringify(back.messages.filter((m: any) => m.role === 'tool').at(-1)),
        /Um retângulo azul/,
        'o resultado do delegate_task traz a resposta do subagente'
      )
      // resultado da read_file: a imagem (não um erro de confinamento)
      const afterRead = bodies.find((b) => !isSub(b) && lastCall(b) === 'read_file')
      assert.ok(afterRead, 'request depois da read_file')
      const toolMsg = afterRead.messages.find((m: any) => m.role === 'tool')
      const toolText = JSON.stringify(toolMsg)
      assert.ok(
        !/fora do diretório raiz/.test(toolText),
        `confinamento barrou: ${toolText.slice(0, 300)}`
      )
      assert.match(toolText, /\[imagem: /, 'read_file devolveu a imagem')
      // a request do subagente: anexo (descrição + imagem + linha da cópia dele) antes da tarefa
      const sub = bodies.find(isSub)
      assert.ok(sub, 'request do subagente')
      const task = sub.messages.find((m: any) => m.role === 'user' && Array.isArray(m.content))
      const kinds = task.content.map((p: any) => p.type)
      assert.deepEqual(kinds, ['text', 'image_url', 'text', 'text'], JSON.stringify(kinds))
      assert.match(task.content[0].text, new RegExp(`^\\[imagem: ${pasted.replace('.', '\\.')}, `))
      assert.ok(task.content[1].image_url.url.startsWith('data:image/png;base64,'))
      assert.ok(LINE_RE.test(task.content[2].text), `linha no subagente: ${task.content[2].text}`)
      assert.equal(task.content[3].text, TASK)
    }
  )

  await step('a mensagem de tarefa do subagente mostra o anexo', async () => {
    const card = page.getByTestId('delegate-card').last()
    await card.waitFor({ timeout: 15_000 })
    await card.getByRole('button', { name: 'Abrir subsessão' }).click()
    const img = page.locator('img[src^="clearchat-attachment://"]')
    await waitFor(async () => (await img.count()) > 0, 10_000, 'miniatura do anexo na subsessão')
    await page.getByText(TASK).first().waitFor({ timeout: 5000 })
    await sleep(300)
    await shot('subagente-com-anexo')
    return `${await img.count()} miniatura(s)`
  })

  await step('interruptor "Caminho dos anexos" desligado → sem a linha', async () => {
    await page.getByTestId('chat-item').filter({ hasText: 'Caminho dos anexos' }).click()
    const dlg = await openChatConfig(page, 'chat/root')
    const sw = dlg.getByRole('switch', { name: 'Caminho dos anexos' })
    await sw.waitFor({ timeout: 10_000 })
    assert.equal(await sw.getAttribute('aria-checked'), 'true', 'ligado por padrão')
    await shot('raiz-e-ambiente')
    await sw.click()
    const save = dlg.getByRole('button', { name: 'Salvar', exact: true })
    if (await save.isVisible().catch(() => false)) await save.click()
    await waitFor(
      async () => (await api('chats.get', chatId))?.config?.attachmentPaths === false,
      5000,
      'attachmentPaths=false gravado'
    )
    await closeChatConfig(page)
    await pasteImage()
    const before = bodies.length
    seenPath = 'x' // o roteiro não chama tools de novo
    await send('e agora?')
    await waitFor(() => bodies.length > before, 15_000, 'request')
    const u = [...bodies[before].messages].reverse().find((m: any) => m.role === 'user')
    const types = u.content.map((p: any) => p.type)
    assert.deepEqual(types, ['image_url', 'text'], JSON.stringify(types))
    assert.ok(!JSON.stringify(bodies[before]).includes('cópia do anexo'), 'nenhuma linha')
  })

  await step('cópias isoladas: nada na pasta temporária do app de verdade', async () => {
    const uid = typeof process.getuid === 'function' ? process.getuid() : null
    const real = join(tmpdir(), uid == null ? 'clearchat' : `clearchat-${uid}`, 'attachments')
    const mine = existsSync(COPIES)
    assert.ok(mine, 'cópias em <userData>/tmp-copies')
    return existsSync(real)
      ? `(a pasta real existe — de outro uso do app: ${real})`
      : 'pasta real intocada'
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
