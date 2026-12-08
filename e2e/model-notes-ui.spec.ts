/* eslint-disable @typescript-eslint/no-explicit-any */
// E2E na UI real (Playwright + `e2e/launch.ts`, app buildado) da 1.23.0 — pedidos do usuário de
// 2026-12-07 — com provedores FALSOS (nenhuma key real, nenhum custo; o `claude` é o de e2e/fakes):
//   1. Falha do provedor: a conta sem crédito (402 do OpenRouter) e o limite de 5 h do Claude Code
//      ("You've hit your 5-hour limit · resets 9:50pm (America/Sao_Paulo)") aparecem como a FRASE
//      curta (o cru em "Erro original"); a request seguinte leva os avisos `[Sem crédito …]` /
//      `[Limite de uso atingido … o limite volta às 21:50 de … (America/Sao_Paulo).]` e o aviso de
//      troca de modelo da chamada em curso (@shared/modelNotices) — conferidos no corpo que chega ao
//      provedor falso e no stdin do `claude` falso.
//   2. Tarja "Subagente <título>" acima do campo de texto, com a borda do composer na cor do tema,
//      quando a sessão aberta é de um subagente; na principal, nada.
// Capturas no escuro e no claro. userData e HOME temporários, sync num endereço morto, microfone
// negado, fuso do app = America/Sao_Paulo.
//
// Uso:
//   unset ELECTRON_RUN_AS_NODE
//   npm run build
//   CLEARCHAT_E2E_DIR=/tmp/algum-dir node --import ./e2e/ts-hooks.mjs e2e/model-notes-ui.spec.ts
import type { ElectronApplication, Locator, Page } from 'playwright'
import { launchElectron } from './launch.ts'
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const ROOT = resolve(import.meta.dirname, '..')
const BASE = resolve(process.env.CLEARCHAT_E2E_DIR || join(tmpdir(), 'clearchat-model-notes'))
const SHOTS = resolve(process.env.CLEARCHAT_E2E_SHOTS || join(BASE, 'shots'))
const USER_DATA = join(BASE, 'user-data')
const HOME = join(BASE, 'home')
const BIN = join(HOME, '.local', 'bin')
const CWD = join(BASE, 'cwd')
const CLAUDE_LOG = join(BASE, 'fake-claude.jsonl')
const LIMIT_RAW = "You've hit your 5-hour limit · resets 9:50pm (America/Sao_Paulo)"
const OR_402 =
  '{"error":{"message":"Insufficient credits. Add more using https://openrouter.ai/settings/credits","code":402}}'
const CREDIT_PHRASE = 'Sem crédito no provedor "Conta Pobre": a chamada a Pobre M (pobre/m) falhou.'
const LIMIT_PHRASE =
  /^Limite de uso atingido no provedor "Claude Code" \(janela de 5 h\): a chamada a Haiku \(haiku\) falhou; o limite volta às 21:50 de \d{2}\/\d{2}\/\d{4} \(America\/Sao_Paulo\)\.$/

let llm: Server
let llmBase = ''
let app: ElectronApplication
let page: Page
const hits: { path: string; body: any }[] = []

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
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

// ---------------- provedores falsos ----------------
// /rico/v1: responde (`delegue` → delegate_task; `subtarefa` → "SUB OK"; último = tool → "FIM");
// /pobre/v1: 402 do OpenRouter ("Insufficient credits").

async function startLlm(): Promise<void> {
  llm = createServer((req, res) => {
    void (async () => {
      try {
        const url = req.url ?? ''
        const rich = url.startsWith('/rico/')
        if (req.method === 'GET' && url.endsWith('/models')) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              data: [
                {
                  ...(rich ? { id: 'rico/m', name: 'Rico M' } : { id: 'pobre/m', name: 'Pobre M' }),
                  context_length: 64_000,
                  supported_parameters: ['tools']
                }
              ]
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
        const key = said(lastUser?.content).split(/\s+/)[0]?.toLowerCase() ?? ''
        const chunk = (delta: any, finish?: string): string =>
          `data: ${JSON.stringify({
            id: 'f',
            object: 'chat.completion.chunk',
            model: body.model,
            choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }],
            ...(finish ? { usage: { prompt_tokens: 50, completion_tokens: 5 } } : {})
          })}\n\n`
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
        if (last?.role === 'tool') {
          res.end(
            chunk({ role: 'assistant', content: 'O subagente terminou.' }) +
              chunk({}, 'stop') +
              'data: [DONE]\n\n'
          )
          return
        }
        if (key === 'delegue') {
          res.end(
            chunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `call_${hits.length}`,
                  type: 'function',
                  function: {
                    name: 'delegate_task',
                    arguments: JSON.stringify({
                      task: 'subtarefa curta',
                      title: 'Pesquisa de preços'
                    })
                  }
                }
              ]
            }) +
              chunk({}, 'tool_calls') +
              'data: [DONE]\n\n'
          )
          return
        }
        const text = key === 'subtarefa' ? 'SUB OK' : `Resposta ${hits.length}`
        res.end(
          chunk({ role: 'assistant', content: text }) + chunk({}, 'stop') + 'data: [DONE]\n\n'
        )
      } catch (e) {
        console.error('[fake]', e)
        res.destroy()
      }
    })()
  })
  await new Promise<void>((r) => llm.listen(0, '127.0.0.1', r))
  llmBase = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`
}

/** `claude` falso no HOME temporário (o app acha em ~/.local/bin; o PATH não tem o real). */
function installClaude(): void {
  mkdirSync(BIN, { recursive: true })
  const p = join(BIN, 'claude')
  writeFileSync(
    p,
    `#!/bin/sh\nexec "${process.execPath}" "${join(ROOT, 'e2e', 'fakes', 'fakeClaude.mjs')}" "$@"\n`
  )
  chmodSync(p, 0o755)
  writeFileSync(
    join(HOME, '.fake-claude.json'),
    JSON.stringify({ log: CLAUDE_LOG, scenario: 'error', errorResult: LIMIT_RAW })
  )
}

function claudeTurns(): any[] {
  if (!existsSync(CLAUDE_LOG)) return []
  return readFileSync(CLAUDE_LOG, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((l) => l.stdin)
}

// ---------------- infra ----------------

async function launch(): Promise<void> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  delete env.ELECTRON_RUN_AS_NODE
  delete env.OPENROUTER_API_KEY
  delete env.ANTHROPIC_API_KEY
  env.CLEARCHAT_USER_DATA = USER_DATA
  env.CLEARCHAT_SYNC_URL = 'http://127.0.0.1:9'
  // nada do shell real (traria o HOME/PATH com o `claude` de verdade)
  env.CLEARCHAT_SKIP_SHELL_ENV = '1'
  env.HOME = HOME
  env.PATH = [dirname(process.execPath), '/usr/bin', '/bin'].join(':')
  // a hora do limite na tela e no aviso: no fuso do host
  env.TZ = 'America/Sao_Paulo'
  app = await launchElectron({ args: [ROOT], env, timeout: 60_000 })
  const log = createWriteStream(join(BASE, 'main.log'), { flags: 'a' })
  app.process().stdout?.pipe(log)
  app.process().stderr?.pipe(log)
  page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await app.evaluate(({ BrowserWindow, session }) => {
    session.defaultSession.setPermissionRequestHandler((_wc, _p, cb) => cb(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    const w = BrowserWindow.getAllWindows()[0]
    w?.setSize(1280, 820)
    w?.setFocusable(false)
    w?.blur()
  })
  await page.waitForFunction(() => !!(window as any).api, null, { timeout: 30_000 })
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
  what: string,
  ms = 20_000
): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout esperando: ${what}`)
    await sleep(100)
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`asserção falhou: ${msg}`)
}

async function shot(name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true })
  await sleep(300)
  await page.screenshot({ path: join(SHOTS, `${name}.png`) })
}

const results: { name: string; ok: boolean; info?: string }[] = []
async function step(name: string, fn: () => Promise<string | void>): Promise<void> {
  try {
    const info = await fn()
    results.push({ name, ok: true, info: info || undefined })
    console.log(`✔ ${name}${info ? ` — ${info}` : ''}`)
  } catch (e) {
    results.push({ name, ok: false, info: (e as Error).message })
    console.log(`✖ ${name} — ${(e as Error).message.split('\n').slice(0, 6).join('\n')}`)
    await shot(`erro-${results.length}`).catch(() => {})
  }
}

/** Aparência escura/clara e recarrega a tela. */
async function scheme(mode: 'dark' | 'light'): Promise<void> {
  const cur = (await api('settings.get', 'appearance')) ?? {}
  await api('settings.set', 'appearance', { ...cur, mode })
  await page.reload()
  await page.waitForLoadState('domcontentloaded')
  await page.waitForFunction((m) => document.documentElement.dataset.scheme === m, mode)
  await page.waitForFunction(() => !!(window as any).api, null, { timeout: 30_000 })
}

const composer = (): Locator => page.getByTestId('composer-card').locator('textarea').first()
let chatId = ''
let sid = ''
const messages = (id = sid): Promise<any[]> => api<any[]>('sessions.messages', id)
const session = async (id = sid): Promise<any> =>
  (await api<any[]>('sessions.list', chatId)).find((s) => s.id === id)
const settled = (): Promise<unknown> =>
  waitFor(async () => {
    const s = await session()
    return s && (s.status === 'idle' || s.status === 'error')
  }, 'turno terminado')

async function send(text: string): Promise<void> {
  await composer().click()
  await composer().fill(text)
  await composer().press('Enter')
  await sleep(300)
  await settled()
}

/** O corpo que chegou ao provedor falso com a mensagem `text` (a última). */
const hitFor = (text: string): { path: string; body: any } | undefined =>
  [...hits].reverse().find((h) => {
    const u = [...(h.body.messages ?? [])].reverse().find((m: any) => m.role === 'user')
    return said(u?.content) === text
  })

async function openChat(): Promise<void> {
  await page.getByTestId('chat-item').filter({ hasText: 'Avisos 1.23' }).first().click()
  await composer().waitFor({ timeout: 15_000 })
}

async function main(): Promise<void> {
  rmSync(BASE, { recursive: true, force: true })
  for (const d of [USER_DATA, HOME, CWD, SHOTS]) mkdirSync(d, { recursive: true })
  installClaude()
  await startLlm()
  await launch()

  let rich = ''
  let poor = ''
  let cc = ''
  const setModel = async (providerId: string, model: string): Promise<void> => {
    await api('chats.update', chatId, { config: { providerId, model } })
  }

  await step(
    'preparo: Conta Rica, Conta Pobre (402) e Claude Code (falso); chat que delega',
    async () => {
      rich = (
        await api('providers.create', {
          name: 'Conta Rica',
          kind: 'openai',
          baseUrl: `${llmBase}/rico/v1`,
          apiKey: 'fake'
        })
      ).id
      poor = (
        await api('providers.create', {
          name: 'Conta Pobre',
          kind: 'openai',
          baseUrl: `${llmBase}/pobre/v1`,
          apiKey: 'fake'
        })
      ).id
      cc = (
        await api('providers.create', {
          name: 'Claude Code',
          kind: 'claude-code',
          baseUrl: 'claude-code://local',
          apiKey: ''
        })
      ).id
      for (const p of [rich, poor, cc]) await api('providers.listModels', p)
      await api('settings.set', 'defaultProviderId', rich)
      await api('settings.set', 'defaultModel', 'rico/m')
      await api('settings.set', 'defaultCwd', CWD)
      const c = await api<any>('chats.create', {
        title: 'Avisos 1.23',
        config: { cwd: CWD, providerId: rich, model: 'rico/m', enabledTools: ['delegate_task'] }
      })
      chatId = c.id
      sid = c.mainSessionId
      await scheme('dark')
      await openChat()
    }
  )

  await step('1ª resposta na Conta Rica', async () => {
    await send('oi')
    const a = (await messages()).find((m) => m.message.role === 'assistant')
    assert(a?.meta.providerName === 'Conta Rica', `providerName ${a?.meta.providerName}`)
    assert(a?.meta.modelName === 'Rico M', `modelName ${a?.meta.modelName}`)
  })

  await step(
    'sem crédito: a frase curta na tela, o cru em "Erro original"; a request levou o aviso de troca',
    async () => {
      await setModel(poor, 'pobre/m')
      await send('de novo')
      const hit = hitFor('de novo')
      assert(hit?.path.startsWith('/pobre/'), 'chamou a Conta Pobre')
      const u = hit!.body.messages.find(
        (m: any) => m.role === 'user' && said(m.content) === 'de novo'
      )
      const want =
        '[Troca de modelo: agora responde Pobre M (pobre/m) pelo provedor "Conta Pobre"; antes era Rico M (rico/m) pelo provedor "Conta Rica".]\n\nde novo'
      assert(textOf(u.content) === want, `mensagem enviada: ${JSON.stringify(textOf(u.content))}`)
      const err = (await messages()).find((m) => m.meta.kind === 'error')
      assert(err?.meta.failure?.kind === 'credit', `failure ${JSON.stringify(err?.meta.failure)}`)
      const row = page.getByTestId('error-failure').last()
      await row.waitFor({ timeout: 10_000 })
      const shown = (await row.textContent())?.trim()
      assert(shown === CREDIT_PHRASE, `frase na tela: ${shown}`)
      assert((await page.getByTestId('error-raw').count()) === 0, 'o cru fica recolhido')
      await page.getByTestId('error-raw-toggle').last().click()
      const raw = (await page.getByTestId('error-raw').last().textContent()) ?? ''
      assert(raw.includes('Insufficient credits'), `cru: ${raw}`)
      await page.getByTestId('error-raw-toggle').last().click()
      await shot('erro-credito-escuro')
      return shown
    }
  )

  await step(
    'limite do Claude Code: frase com a hora (21:50, America/Sao_Paulo); o stdin levou os avisos',
    async () => {
      await setModel(cc, 'haiku')
      await send('e agora')
      const turn = await waitFor(async () => claudeTurns().at(-1), 'turno do claude falso')
      // a última mensagem da Messages API junta as do usuário sem resposta ("de novo" falhou): o
      // bloco de "e agora" abre com o aviso de falha e o de troca da chamada em curso
      const blocks = turn.stdin.message.content.map((b: any) => b.text)
      assert(blocks[0] === 'de novo', `1º bloco: ${blocks[0]}`)
      assert(
        blocks.at(-1) ===
          `[${CREDIT_PHRASE}]\n\n[Troca de modelo: agora responde Haiku (haiku) pelo provedor "Claude Code"; antes era Rico M (rico/m) pelo provedor "Conta Rica".]\n\ne agora`,
        `stdin: ${JSON.stringify(blocks)}`
      )
      const err = (await messages()).filter((m) => m.meta.kind === 'error').at(-1)
      assert(err?.meta.failure?.kind === 'limit', `failure ${JSON.stringify(err?.meta.failure)}`)
      assert(err?.meta.failure?.window === '5 h', 'janela')
      const row = page.getByTestId('error-failure').last()
      await row.waitFor({ timeout: 10_000 })
      const shown = (await row.textContent())?.trim() ?? ''
      assert(LIMIT_PHRASE.test(shown), `frase na tela: ${shown}`)
      await shot('erro-limite-escuro')
      return shown
    }
  )

  await step(
    'de volta à Conta Rica: cada aviso de falha na 1ª mensagem depois do seu erro; sem troca',
    async () => {
      await setModel(rich, 'rico/m')
      await send('voltei')
      const hit = hitFor('voltei')
      assert(hit?.path.startsWith('/rico/'), 'chamou a Conta Rica')
      const u = hit!.body.messages
        .filter((m: any) => m.role === 'user')
        .map((m: any) => textOf(m.content))
      assert(u.length === 4, `mensagens do usuário: ${JSON.stringify(u)}`)
      assert(u[0] === 'oi' && u[1] === 'de novo', `sem avisos: ${JSON.stringify(u.slice(0, 2))}`)
      // o erro de crédito veio antes de "e agora"; o do limite, antes de "voltei"
      assert(u[2] === `[${CREDIT_PHRASE}]\n\ne agora`, `e agora: ${JSON.stringify(u[2])}`)
      const [lim, body] = (u[3] as string).split('\n\n')
      assert(LIMIT_PHRASE.test(lim.slice(1, -1)), `aviso do limite: ${lim}`)
      assert(body === 'voltei', `conteúdo: ${body}`)
      assert(
        !JSON.stringify(hit!.body).includes('Troca de modelo'),
        'sem aviso de troca (mesmo par)'
      )
      return lim
    }
  )

  let subSid = ''
  await step(
    'tarja do subagente: "Subagente <título>" acima do campo, borda na cor do tema (escuro)',
    async () => {
      assert((await page.getByTestId('subagent-tab').count()) === 0, 'na principal, sem tarja')
      await send('delegue a pesquisa')
      const sub = await waitFor(
        async () => (await api<any[]>('sessions.list', chatId)).find((s) => s.depth === 1),
        'subsessão'
      )
      subSid = sub.id
      await waitFor(async () => (await session(subSid))?.status === 'done', 'subagente terminou')
      await page.getByRole('button', { name: 'Abrir subsessão' }).first().click()
      await page.getByText('Conversando com o subagente').waitFor({ timeout: 10_000 })
      const tab = page.getByTestId('subagent-tab')
      await tab.waitFor({ timeout: 10_000 })
      const label = (await tab.textContent())?.trim()
      assert(label === 'Subagente Pesquisa de preços', `tarja: ${label}`)
      const colors = await page.evaluate(() => {
        const t = document.querySelector('[data-testid="subagent-tab"]') as HTMLElement
        const c = document.querySelector('[data-testid="composer-card"]') as HTMLElement
        return {
          tab: getComputedStyle(t).backgroundColor,
          border: getComputedStyle(c).borderTopColor,
          sub: c.dataset.subagent,
          gap: c.getBoundingClientRect().top - t.getBoundingClientRect().bottom
        }
      })
      assert(colors.sub === 'true', 'card marcado')
      assert(colors.tab === colors.border, `tarja ${colors.tab} × borda ${colors.border}`)
      assert(Math.abs(colors.gap) <= 1, `a tarja encosta na borda (${colors.gap}px)`)
      await shot('tarja-subagente-escuro')
      return `${label} · ${colors.border}`
    }
  )

  await step('capturas no claro: tarja do subagente e os dois erros curtos', async () => {
    await scheme('light')
    await openChat()
    await page.getByRole('button', { name: 'Abrir subsessão' }).first().click()
    await page.getByTestId('subagent-tab').waitFor({ timeout: 10_000 })
    const colors = await page.evaluate(() => ({
      tab: getComputedStyle(document.querySelector('[data-testid="subagent-tab"]')!)
        .backgroundColor,
      border: getComputedStyle(document.querySelector('[data-testid="composer-card"]')!)
        .borderTopColor
    }))
    assert(colors.tab === colors.border, `claro: tarja ${colors.tab} × borda ${colors.border}`)
    await shot('tarja-subagente-claro')
    await page.getByRole('button', { name: 'Voltar à principal' }).click()
    await page.getByTestId('error-failure').first().waitFor({ timeout: 10_000 })
    assert((await page.getByTestId('subagent-tab').count()) === 0, 'na principal, sem tarja')
    await page.getByTestId('error-failure').first().scrollIntoViewIfNeeded()
    await shot('erro-credito-claro')
    await page.getByTestId('error-failure').last().scrollIntoViewIfNeeded()
    await shot('erro-limite-claro')
  })

  await app.close().catch(() => {})
  llm.close()
  const failed = results.filter((r) => !r.ok)
  console.log(
    `\n${results.length - failed.length}/${results.length} passos ok · capturas em ${SHOTS}`
  )
  process.exit(failed.length ? 1 : 0)
}

main().catch(async (e) => {
  console.error(e)
  await app?.close().catch(() => {})
  llm?.close()
  process.exit(1)
})
