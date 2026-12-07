/* eslint-disable @typescript-eslint/no-explicit-any */
// E2E do rascunho do composer por chat (app REAL buildado, Playwright + `e2e/launch.ts`, userData
// temporário, provedor OpenAI-compatible FALSO em 127.0.0.1 — nenhuma key, nenhum custo;
// microfone/câmera sempre negados): no chat A, texto de várias linhas + imagem colada (o mesmo
// caminho de colar dos outros specs) e o cursor no meio → abrir o chat B mostra o campo DELE (vazio,
// sem anexo); um rascunho longo no B (rola por dentro) → voltar ao A traz texto, anexo, cursor,
// altura e foco; o B mantém o dele (com a rolagem); enviar no A leva texto + imagem ao provedor e
// limpa o campo; A → B → A depois de enviar: campo vazio, sem anexo.
//
// Uso:
//   unset ELECTRON_RUN_AS_NODE
//   npm run build
//   CLEARCHAT_E2E_DIR=/tmp/algum-dir [CLEARCHAT_E2E_SHOTS=/pasta] node e2e/composer-draft.spec.ts
import type { ElectronApplication, Page } from 'playwright'
import { launchElectron } from './launch.ts'
import { createWriteStream, mkdirSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const MODEL = 'fake/vision'
const ROOT = resolve(import.meta.dirname, '..')
const BASE = resolve(
  process.env.CLEARCHAT_E2E_DIR || join(tmpdir(), 'clearchat-composer-draft-e2e')
)
const USER_DATA = join(BASE, 'userdata')
const CWD = join(BASE, 'projeto')
const SHOTS = resolve(process.env.CLEARCHAT_E2E_SHOTS || join(BASE, 'shots'))
const CHAT_A = 'Rascunho A'
const CHAT_B = 'Rascunho B'
const TEXT_A = 'primeira linha\nsegunda linha do rascunho\nterceira linha'
/**
 * Seleção no meio do texto do A: a palavra "linha" da 2ª linha. Volta como CURSOR no fim dela: com
 * IME no Linux (fcitx5/IBus) o preedit vazio que chega no foco apagava o trecho selecionado
 * (lib/composerDrafts → draftSelection) — o passo seguinte simula esse preedit.
 */
const SEL_A = { start: TEXT_A.indexOf('linha do'), end: TEXT_A.indexOf('linha do') + 5 }
/** Rascunho do B maior que o campo (máx. 14 linhas): rola por dentro. */
const TEXT_B = Array.from({ length: 24 }, (_, i) => `linha ${i + 1} do B`).join('\n')
const SEL_B = TEXT_B.indexOf('linha 9 do B')

let server: Server | null = null
let fakeBase = ''
const bodies: any[] = []

async function readBody(req: IncomingMessage): Promise<string> {
  let d = ''
  for await (const c of req) d += c
  return d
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
                architecture: { input_modalities: ['text', 'image'] }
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
      chunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'Certo.' } }] })
      chunk({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }
      })
      res.end('data: [DONE]\n\n')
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

/** Textos (e `[image_url]`) da última mensagem `user` da última request ao provedor falso. */
function lastUserContent(): string {
  const b = bodies[bodies.length - 1]
  const u = [...(b?.messages ?? [])].reverse().find((m: any) => m.role === 'user')
  if (!u) return ''
  return typeof u.content === 'string'
    ? u.content
    : u.content.map((p: any) => (p.type === 'text' ? p.text : `[${p.type}]`)).join('|')
}

const composer = (): ReturnType<Page['locator']> =>
  page.getByTestId('composer-card').locator('textarea')
const chips = (): ReturnType<Page['locator']> => page.locator('[data-attachment-chip]')

/** Estado do campo: valor, seleção, altura, rolagem e foco. */
async function field(): Promise<{
  value: string
  start: number
  end: number
  height: number
  scrollTop: number
  focused: boolean
}> {
  return composer().evaluate((el: HTMLTextAreaElement) => ({
    value: el.value,
    start: el.selectionStart,
    end: el.selectionEnd,
    height: el.getBoundingClientRect().height,
    scrollTop: el.scrollTop,
    focused: document.activeElement === el
  }))
}

/** Abre o chat pela sidebar e espera o composer dele montar. */
async function openChat(title: string): Promise<void> {
  await page.getByTestId('chat-item').filter({ hasText: title }).click()
  await page
    .locator('[data-testid="chat-item"][data-selected]')
    .filter({ hasText: title })
    .waitFor({ timeout: 5000 })
  await composer().waitFor()
  // o campo novo monta no mesmo commit da troca; um respiro para o foco do autoFocus
  await sleep(150)
}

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
    BrowserWindow.getAllWindows()[0].setSize(1440, 900)
  })
  await page.waitForFunction(() => !!(window as any).api, null, { timeout: 30_000 })

  let sidA = ''
  await step('setup: provedor falso (com visão) e dois chats', async () => {
    const p = await api('providers.create', { name: 'Local', baseUrl: fakeBase, apiKey: 'k' })
    const config = { providerId: p.id, model: MODEL, cwd: CWD, enabledTools: [] }
    const a = await api('chats.create', { title: CHAT_A, config })
    await api('chats.create', { title: CHAT_B, config })
    sidA = a.mainSessionId
    await page.reload()
    await page.waitForLoadState('domcontentloaded')
    await openChat(CHAT_A)
  })

  let heightA = 0
  await step('A: texto de 3 linhas + imagem colada + cursor no meio', async () => {
    await composer().fill(TEXT_A)
    await composer().evaluate(async (el) => {
      const c = document.createElement('canvas')
      c.width = c.height = 48
      const g = c.getContext('2d')!
      g.fillStyle = '#1478dc'
      g.fillRect(0, 0, 48, 48)
      const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/png'))
      const dt = new DataTransfer()
      dt.items.add(new File([blob], 'quadrado.png', { type: 'image/png' }))
      el.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
      )
    })
    // pronto (no store do main): a miniatura vira o botão "Ver …"
    await page.getByRole('button', { name: 'Ver quadrado.png', exact: true }).waitFor()
    await composer().evaluate((el: HTMLTextAreaElement, s) => {
      el.focus()
      el.setSelectionRange(s.start, s.end)
    }, SEL_A)
    const f = await field()
    assert.equal(f.value, TEXT_A)
    assert.deepEqual([f.start, f.end], [SEL_A.start, SEL_A.end])
    heightA = f.height
    assert.ok(heightA >= 3 * 24, `campo com 3 linhas (${heightA}px)`)
    await shot('01-a-rascunho')
    return `altura ${heightA}px`
  })

  let scrollB = 0
  await step('B: o campo dele (vazio, sem anexo); rascunho longo que rola por dentro', async () => {
    await openChat(CHAT_B)
    const f = await field()
    assert.equal(f.value, '', 'campo do B vazio')
    assert.equal(await chips().count(), 0, 'sem os anexos do A')
    assert.ok(f.height < heightA, `campo de uma linha (${f.height}px < ${heightA}px)`)
    await composer().fill(TEXT_B)
    // cursor na 9ª linha: o campo rola até ela (fica entre o topo e o fim)
    await composer().evaluate((el: HTMLTextAreaElement, at) => {
      el.focus()
      el.setSelectionRange(at, at)
    }, SEL_B)
    await sleep(100)
    const b = await field()
    assert.ok(b.scrollTop > 0, `rola por dentro (scrollTop ${b.scrollTop})`)
    scrollB = b.scrollTop
    await shot('02-b-rascunho')
    return `scrollTop ${scrollB}px`
  })

  await step('volta ao A: texto, anexo, cursor, altura e foco como estavam', async () => {
    await openChat(CHAT_A)
    const f = await field()
    assert.equal(f.value, TEXT_A, 'texto do A')
    assert.deepEqual([f.start, f.end], [SEL_A.end, SEL_A.end], 'cursor do A (fim da seleção)')
    assert.ok(Math.abs(f.height - heightA) <= 1, `altura ${f.height}px (antes ${heightA}px)`)
    assert.ok(f.focused, 'foco no campo')
    assert.deepEqual(
      await chips().evaluateAll((els) => els.map((e) => e.getAttribute('data-attachment-chip'))),
      ['quadrado.png'],
      'anexo do A'
    )
    await shot('03-a-de-volta')
  })

  await step('IME no foco (preedit vazio, sem composição) não apaga nada do A', async () => {
    // o que o fcitx5/IBus manda quando o campo novo ganha o foco: com uma seleção no campo, o
    // Chromium apaga o trecho (deleteContentBackward) — por isso a seleção volta como cursor
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 })
    await cdp.detach()
    await sleep(100)
    const f = await field()
    assert.equal(f.value, TEXT_A, 'texto do A intacto')
    assert.deepEqual([f.start, f.end], [SEL_A.end, SEL_A.end], 'cursor no mesmo lugar')
  })

  await step('B mantém o dele: texto, cursor e rolagem', async () => {
    await openChat(CHAT_B)
    const f = await field()
    assert.equal(f.value, TEXT_B, 'texto do B')
    assert.deepEqual([f.start, f.end], [SEL_B, SEL_B], 'cursor do B')
    assert.ok(Math.abs(f.scrollTop - scrollB) <= 2, `rolagem ${f.scrollTop}px (antes ${scrollB}px)`)
    assert.equal(await chips().count(), 0, 'sem anexo no B')
  })

  await step('enviar no A: texto + imagem na request; campo e anexos limpos', async () => {
    // de novo pela sidebar (mais uma ida e volta): o envio sai do campo restaurado
    await openChat(CHAT_A)
    assert.equal((await field()).value, TEXT_A, 'rascunho do A antes de enviar')
    assert.equal(await chips().count(), 1, 'anexo do A antes de enviar')
    const before = bodies.length
    await composer().press('Enter')
    await waitFor(async () => bodies.length > before, 15_000, 'request no provedor falso')
    const sent = lastUserContent()
    assert.ok(sent.includes(TEXT_A), `texto na request: ${sent.slice(0, 200)}`)
    assert.ok(sent.includes('[image_url]'), `imagem na request: ${sent.slice(0, 200)}`)
    assert.equal((await field()).value, '', 'campo limpo')
    assert.equal(await chips().count(), 0, 'anexos limpos')
    // resposta gravada (a sessão volta a ociosa)
    await waitFor(
      async () =>
        (await api<any[]>('sessions.messages', sidA)).some(
          (m) => m.message.role === 'assistant' && m.message.content === 'Certo.'
        ),
      15_000,
      'resposta do modelo falso'
    )
  })

  await step(
    'A → B → A depois de enviar: campo vazio, sem anexo (o B segue com o dele)',
    async () => {
      await openChat(CHAT_B)
      assert.equal((await field()).value, TEXT_B, 'rascunho do B intacto')
      await openChat(CHAT_A)
      const f = await field()
      assert.equal(f.value, '', 'campo do A vazio')
      assert.equal(await chips().count(), 0, 'sem anexo no A')
      await shot('04-a-depois-de-enviar')
    }
  )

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
