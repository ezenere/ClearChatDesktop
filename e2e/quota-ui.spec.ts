/* eslint-disable @typescript-eslint/no-explicit-any */
// E2E da cota da assinatura SEM mandar mensagem (app REAL buildado, Playwright + `e2e/launch.ts`,
// userData e HOME temporários). Pedido do usuário (2026-12-07): "Eu estou tendo que mandar uma
// mensagem no chat para poder ver o uso do ChatGPT e do Claude… Seria bom que se a assinatura está
// cadastrada, ele buscasse o uso assim que eu abrir uma destas listas". O `claude` e o `agy` são os
// FALSOS (e2e/fakes — `get_usage` responde como o CLI 2.1.337: com
// CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, `rate_limits: null`); o ChatGPT não tem login aqui (veio
// pelo sync de outro aparelho — o login é local; o app não cria um ChatGPT sem login, então a 1ª
// execução o cria como genérico e o tipo vira `chatgpt` no banco, com o app fechado) e não tem
// leitura fora dos turnos (2026-12-08: a rota `wham/usage` não aceita esse login) — vale a última
// cota GUARDADA em disco (setting local `engineQuotaLast`), gravada na 1ª execução e lida depois de
// reabrir o app. Confere: seletor de
// modelo (anéis no cabeçalho de cada provedor), Configurações → Provedores (anéis + "5 h: 100% ·
// volta às …"), o chip do composer ao abrir o chat, e que as telas não martelam o CLI (uma leitura
// a cada 2 min; o clique no chip relê). Capturas (escuro) em $CLEARCHAT_E2E_SHOTS ou <dir>/shots.
//
// Uso:
//   unset ELECTRON_RUN_AS_NODE
//   npm run build
//   CLEARCHAT_E2E_DIR=/tmp/algum-dir node --import ./e2e/ts-hooks.mjs e2e/quota-ui.spec.ts
import type { ElectronApplication, Page } from 'playwright'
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
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'

const ROOT = resolve(import.meta.dirname, '..')
const BASE = resolve(process.env.CLEARCHAT_E2E_DIR || join(tmpdir(), 'clearchat-quota-e2e'))
const USER_DATA = join(BASE, 'userdata')
const HOME = join(BASE, 'home')
const BIN = join(HOME, '.local', 'bin')
const CLAUDE_LOG = join(BASE, 'fake-claude.jsonl')
const SHOTS = resolve(process.env.CLEARCHAT_E2E_SHOTS || join(BASE, 'shots'))

let app: ElectronApplication
let page: Page
const results: { name: string; ok: boolean; info?: string }[] = []
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const shot = async (name: string): Promise<void> => {
  await sleep(250)
  await page.screenshot({ path: join(SHOTS, `${name}.png`) })
}

async function step(name: string, fn: () => Promise<string | void>): Promise<void> {
  try {
    const info = await fn()
    results.push({ name, ok: true, info: info || undefined })
    console.log(`✔ ${name}${info ? ` — ${info}` : ''}`)
  } catch (e) {
    results.push({ name, ok: false, info: (e as Error).message })
    console.log(`✖ ${name} — ${(e as Error).message.split('\n').slice(0, 8).join('\n')}`)
    await shot(`FAIL-${name.replace(/[^\w]+/g, '_').slice(0, 60)}`).catch(() => {})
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

/** Pedidos `get_usage` que o `claude` falso recebeu (e se vieram sem o modo "só essencial"). */
function usageCalls(): { nonessentialOff: boolean }[] {
  if (!existsSync(CLAUDE_LOG)) return []
  return readFileSync(CLAUDE_LOG, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((l) => l.getUsage)
}

/** `claude`/`agy` falsos no HOME temporário (o app acha em ~/.local/bin; o PATH não tem os reais). */
function installFakes(): void {
  mkdirSync(BIN, { recursive: true })
  const node = process.execPath
  for (const [name, file] of [
    ['claude', 'fakeClaude.mjs'],
    ['agy', 'fakeAgy.mjs']
  ]) {
    const p = join(BIN, name)
    writeFileSync(p, `#!/bin/sh\nexec "${node}" "${join(ROOT, 'e2e', 'fakes', file)}" "$@"\n`)
    chmodSync(p, 0o755)
  }
  writeFileSync(
    join(HOME, '.fake-claude.json'),
    JSON.stringify({ log: CLAUDE_LOG, usage: { fiveHour: 100, sevenDay: 9 } })
  )
}

function appEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  delete env.ELECTRON_RUN_AS_NODE
  delete env.OPENROUTER_API_KEY
  env.CLEARCHAT_USER_DATA = USER_DATA
  env.CLEARCHAT_SYNC_URL = 'http://127.0.0.1:9'
  // nada do shell real (o ambiente resolvido traria o HOME/PATH com o `claude` de verdade)
  env.CLEARCHAT_SKIP_SHELL_ENV = '1'
  env.HOME = HOME
  env.PATH = [dirname(process.execPath), '/usr/bin', '/bin'].join(':')
  return env
}

async function launch(tag: string): Promise<void> {
  app = await launchElectron({ args: [ROOT], env: appEnv(), timeout: 60_000 })
  const log = createWriteStream(join(BASE, `main-${tag}.log`), { flags: 'a' })
  app.process().stdout?.pipe(log)
  app.process().stderr?.pipe(log)
  page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await app.evaluate(({ BrowserWindow, session }) => {
    session.defaultSession.setPermissionRequestHandler((_wc, _p, cb) => cb(false))
    session.defaultSession.setPermissionCheckHandler(() => false)
    BrowserWindow.getAllWindows()[0].setSize(1280, 820)
  })
  await page.waitForFunction(() => !!(window as any).api, null, { timeout: 30_000 })
}

async function main(): Promise<void> {
  rmSync(BASE, { recursive: true, force: true })
  for (const d of [USER_DATA, HOME, SHOTS]) mkdirSync(d, { recursive: true })
  installFakes()

  // 1ª execução: os provedores de assinatura, um chat no Claude Code e a última cota do ChatGPT
  // (o que um turno teria deixado guardado) — depois fecha, como quem reabre o app
  const read3hAgo = Date.now() - 3 * 3600_000
  let chatgptId = ''
  await launch('1')
  await step(
    'setup: Claude Code, Antigravity e ChatGPT + um chat no Claude Code (sem mensagem)',
    async () => {
      const cc = await api('providers.create', {
        name: 'Claude Code',
        kind: 'claude-code',
        baseUrl: 'claude-code://local',
        apiKey: ''
      })
      await api('providers.create', {
        name: 'Antigravity',
        kind: 'antigravity',
        baseUrl: 'antigravity://local',
        apiKey: ''
      })
      // genérico agora; vira ChatGPT no banco depois de fechar (ver o cabeçalho)
      const gpt = await api('providers.create', {
        name: 'ChatGPT',
        kind: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: ''
      })
      chatgptId = gpt.id
      await api('chats.create', {
        title: 'Uso sem mensagem',
        config: { providerId: cc.id, model: 'default' }
      })
      await api('settings.set', 'engineQuotaLast', {
        [`chatgpt:${gpt.id}`]: {
          kind: 'chatgpt',
          providerId: gpt.id,
          windows: [
            { id: 'session:codex:primary', label: '5 h', usedPercent: 30 },
            { id: 'window:codex:secondary', label: 'semana', usedPercent: 12 }
          ],
          at: read3hAgo
        }
      })
      assert.equal(usageCalls().length, 0, 'nada lido antes de abrir uma lista')
    }
  )
  await app.close()
  // o ChatGPT que veio "pelo sync": o tipo direto no banco, com o app fechado
  execFileSync('sqlite3', [
    join(USER_DATA, 'clearchat.db'),
    `UPDATE providers SET kind = 'chatgpt' WHERE id = '${chatgptId.replace(/'/g, '')}'`
  ])

  await launch('2')
  await step(
    'seletor de modelo aberto: anéis do Claude Code (lido agora) e do ChatGPT (guardado)',
    async () => {
      await page.getByTestId('model-picker').first().click()
      const list = page.getByRole('listbox', { name: 'Modelos' })
      await list.waitFor({ timeout: 10_000 })
      const group = (name: string): ReturnType<Page['locator']> =>
        page.locator(`[data-testid="model-group"][data-provider="${name}"]`)
      await group('Claude Code').getByTestId('provider-quota').waitFor({ timeout: 15_000 })
      await group('ChatGPT').getByTestId('provider-quota').waitFor({ timeout: 10_000 })
      await group('Antigravity').getByTestId('provider-quota').waitFor({ timeout: 15_000 })
      const cc = await group('Claude Code').getByTestId('provider-quota').getAttribute('aria-label')
      assert.match(cc ?? '', /5 h 100% · semana 9%/)
      const gpt = await group('ChatGPT').getByTestId('provider-quota').getAttribute('aria-label')
      assert.match(gpt ?? '', /5 h 30% · semana 12%/)
      const calls = usageCalls()
      assert.equal(calls.length, 1, 'uma leitura do Claude Code')
      assert.equal(calls[0].nonessentialOff, false, 'sem o modo "só essencial" (a causa)')
      await group('Claude Code').getByTestId('provider-quota').hover()
      await shot('01-seletor-de-modelos')
      await page.keyboard.press('Escape')
      return `${cc} | ${gpt}`
    }
  )

  await step('Configurações → Provedores: anéis + texto curto em cada assinatura', async () => {
    await page.getByRole('button', { name: 'Configurações', exact: true }).click()
    await page
      .getByTestId('settings-nav')
      .getByRole('button', { name: 'Provedores', exact: true })
      .click()
    const line = (name: string): ReturnType<Page['locator']> =>
      page.locator(`[data-testid="provider-usage"][data-provider="${name}"]`)
    await line('Claude Code').waitFor({ timeout: 10_000 })
    const cc = await line('Claude Code').innerText()
    assert.match(cc, /^5 h: 100% · volta às \d\d:\d\d · semana: 9%$/)
    const gpt = await line('ChatGPT').innerText()
    assert.match(gpt, /^5 h: 30% · semana: 12% · lida há 3 h$/)
    const agy = await line('Antigravity').innerText()
    assert.match(agy, /^semana: 25%/)
    assert.equal(usageCalls().length, 1, 'mesma leitura (cache de 2 min)')
    await shot('02-lista-de-provedores')
    await page.keyboard.press('Escape')
    return `${cc} | ${gpt} | ${agy}`
  })

  await step(
    'chat com o Claude Code aberto: o chip ao lado do gasto, sem mandar mensagem',
    async () => {
      await page.getByTestId('chat-item').filter({ hasText: 'Uso sem mensagem' }).click()
      const chip = page.getByTestId('quota-chip')
      await chip.waitFor({ timeout: 10_000 })
      assert.equal(await chip.getAttribute('data-outer'), '100')
      assert.equal(await chip.getAttribute('data-inner'), '9')
      // voltar para a janela: dentro dos 2 min não relê
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await sleep(500)
      assert.equal(usageCalls().length, 1, 'foco dentro de 2 min não relê')
      await page.mouse.move(10, 400)
      await chip.hover()
      await page.getByText('Cota da assinatura (Claude)').waitFor({ timeout: 8000 })
      await shot('03-chip-do-composer')
      // o clique relê na hora
      await chip.click()
      await sleep(1500)
      assert.equal(usageCalls().length, 2, 'o clique relê')
      return `${usageCalls().length} leituras no total`
    }
  )

  await step('chat no ChatGPT (sem login): o chip mostra a última cota guardada', async () => {
    const c = await api('chats.create', {
      title: 'ChatGPT guardado',
      config: { providerId: chatgptId, model: 'gpt-x' }
    })
    await page.evaluate(async (id) => {
      await (window as any).api.chats.list()
      return id
    }, c.id)
    await page.reload()
    await page.waitForFunction(() => !!(window as any).api, null, { timeout: 30_000 })
    await page.getByTestId('chat-item').filter({ hasText: 'ChatGPT guardado' }).click()
    const chip = page.getByTestId('quota-chip')
    await chip.waitFor({ timeout: 10_000 })
    assert.equal(await chip.getAttribute('data-outer'), '30')
    await page.mouse.move(10, 400)
    await chip.hover()
    await page.getByText(/lida há 3 h/).waitFor({ timeout: 8000 })
    await shot('04-chip-chatgpt-guardado')
  })

  await app.close()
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
  process.exit(1)
})
