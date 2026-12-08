// E2E da UI do SHELL EM SEGUNDO PLANO (protocolo 1.24.0) contra o MOCK de UI (Playwright +
// `e2e/launch.ts`, sem backend, sem key): builda o renderer com VITE_CLEAR_MOCK=1 numa pasta de
// rascunho (não mexe em out/), abre `index.html?scenario=shell-bg` numa janela Electron mínima
// (userData isolado) e percorre:
//   cards `shell-done` no chat (terminou com falha, parado por você, app fechado — comando, código/
//   sinal, duração, últimas linhas; aberto: a saída inteira e o log) → cards do `shell` que ficou em
//   segundo plano (wait_for e timeout_ms: chip, id, estado ao vivo, Parar) → chip "1 processo" no
//   header e o popover → Parar → aviso "encerrado pelo usuário" no chat e o chip neutro →
//   Configurações → Aprovações (item Processos = shell com background/wait_for).
// Screenshots em $CLEARCHAT_E2E_DIR/shots.
//
// Uso:
//   unset ELECTRON_RUN_AS_NODE
//   CLEARCHAT_E2E_DIR=/tmp/clearchat-shell-bg-ui node e2e/shell-bg-ui.spec.ts [filtro-para-parar]
//   (SKIP_BUILD=1 reaproveita o build anterior)
import type { ElectronApplication, Page } from 'playwright'
import { launchElectron } from './launch.ts'
import { execSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const ROOT = resolve(import.meta.dirname, '..')
const BASE = resolve(process.env.CLEARCHAT_E2E_DIR || join(tmpdir(), 'clearchat-shell-bg-ui'))
const BUILD = join(BASE, 'build')
const SHOTS = join(BASE, 'shots')
const USER_DATA = join(BASE, 'userdata')
const STOP_AFTER = process.argv[2] ?? ''

let app: ElectronApplication
let page: Page
let stopped = false
const results: { name: string; ok: boolean; info?: string }[] = []

async function shot(name: string): Promise<void> {
  await page.waitForTimeout(250)
  await page.screenshot({ path: join(SHOTS, `${name}.png`) })
}

async function step(name: string, fn: () => Promise<string | void>): Promise<void> {
  if (stopped) return
  try {
    const info = await fn()
    results.push({ name, ok: true, info: info || undefined })
    console.log(`✔ ${name}${info ? ` — ${info}` : ''}`)
  } catch (e) {
    results.push({ name, ok: false, info: (e as Error).message })
    console.log(
      `✖ ${name} — ${(e as Error).message
        .split('\n')
        .slice(0, process.env.E2E_VERBOSE ? 30 : 3)
        .join('\n')}`
    )
    try {
      await shot(`FAIL-${name.replace(/[^\w]+/g, '_')}`)
    } catch {
      /* */
    }
  }
  if (STOP_AFTER && name.includes(STOP_AFTER)) stopped = true
}

const badge = (): ReturnType<Page['locator']> => page.getByTestId('processes-badge')
const popover = (): ReturnType<Page['locator']> => page.getByTestId('processes-popover')
const doneCards = (): ReturnType<Page['locator']> => page.getByTestId('shell-done')

async function main(): Promise<void> {
  rmSync(SHOTS, { recursive: true, force: true })
  rmSync(USER_DATA, { recursive: true, force: true })
  mkdirSync(SHOTS, { recursive: true })
  if (!process.env.SKIP_BUILD) {
    execSync(`npx electron-vite build --outDir "${BUILD}"`, {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, VITE_CLEAR_MOCK: '1' }
    })
  }
  const mainJs = join(BASE, 'mock-main.cjs')
  writeFileSync(
    mainJs,
    `const { app, BrowserWindow } = require('electron')
// userData isolado — nunca a pasta real do app
app.setPath('userData', ${JSON.stringify(USER_DATA)})
app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 1440, height: 900, useContentSize: true, backgroundColor: '#0d0d10', show: true })
  win.loadFile(${JSON.stringify(join(BUILD, 'renderer', 'index.html'))}, { search: 'scenario=shell-bg' })
})
app.on('window-all-closed', () => app.quit())
`
  )
  const env = { ...process.env } as Record<string, string>
  delete env.ELECTRON_RUN_AS_NODE
  app = await launchElectron({ args: [mainJs], env, timeout: 60_000 })
  page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(1440, 900)
  )
  await page.getByTestId('chat-item').first().waitFor({ timeout: 20_000 })

  await step('chat com comandos em segundo plano: chip "1 processo"', async () => {
    await page.getByTestId('chat-item').filter({ hasText: 'Servidor e testes' }).first().click()
    await page.getByTestId('chat-scroller').waitFor()
    await badge().waitFor()
    assert.match(await badge().innerText(), /1 processo$/)
    await shot('01-chat')
  })

  await step('cards shell-done: falha, parado por você, app fechado', async () => {
    assert.equal(await doneCards().count(), 3)
    const closed = await doneCards().nth(0).innerText()
    assert.match(closed, /Comando em segundo plano terminou emulador/)
    assert.match(closed, /encerrado porque o app fechou · 47 min/)
    assert.match(closed, /p4/)
    assert.match(closed, /\$ emulator -avd Pixel_8 -no-snapshot/)
    assert.match(closed, /Increasing screen off timeout/)
    const failed = doneCards().nth(1)
    const t = await failed.innerText()
    assert.match(t, /código 1 · 17 min 12 s/)
    assert.match(t, /\$ npm test/)
    // fechado: só as últimas linhas
    assert.match(t, /Tests: 2 failed, 41 passed, 43 total/)
    assert.doesNotMatch(t, /382 linhas anteriores/)
    assert.equal(
      await failed.getByTestId('shell-done-status').evaluate((e) => e.className),
      'text-danger'
    )
    const user = await doneCards().nth(2).innerText()
    assert.match(user, /watch · encerrado pelo usuário \(sinal SIGTERM\) · 6 min/)
    await failed.scrollIntoViewIfNeeded()
    await shot('02-cards-shell-done')
    // aberto: a saída inteira e o caminho do log
    await failed.locator('[role="button"]').first().click()
    await page.waitForTimeout(150)
    const open = await failed.innerText()
    assert.match(open, /382 linhas anteriores — use shell_logs/)
    assert.match(open, /AssertionError: expected 1 to equal 0/)
    assert.match(open, /\.config\/ClearChat\/processes\/cshell-p2\.log/)
    await shot('03-shell-done-aberto')
  })

  await step('cards do shell em segundo plano: chip, id, estado ao vivo, Parar', async () => {
    const jobs = page.getByTestId('shell-job')
    assert.equal(await jobs.count(), 2)
    const w = await jobs.nth(0).innerText()
    assert.match(w, /em segundo plano/)
    assert.match(w, /p1/)
    assert.match(w, /aguarda \/ready in\//)
    assert.match(w, /rodando/)
    assert.equal(await jobs.nth(0).getByRole('button', { name: 'Parar' }).count(), 1)
    const t = await jobs.nth(1).innerText()
    assert.match(t, /p2/)
    assert.match(t, /saiu \(código 1\)/)
    await jobs.nth(0).scrollIntoViewIfNeeded()
    await shot('04-cards-shell')
  })

  await step('popover do chip: p1 rodando, p2 encerrado com falha', async () => {
    await badge().click()
    await popover().waitFor()
    const items = popover().getByTestId('process-item')
    assert.equal(await items.count(), 2)
    assert.match(await items.filter({ hasText: 'vite' }).innerText(), /p1\s+rodando há/)
    assert.match(await items.filter({ hasText: 'npm test' }).innerText(), /p2\s+saiu \(código 1\)/)
    await shot('05-popover')
  })

  await step('Parar no chip → aviso "encerrado pelo usuário" no chat; chip neutro', async () => {
    await popover()
      .getByTestId('process-item')
      .filter({ hasText: 'vite' })
      .getByTestId('process-stop')
      .click()
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="shell-done"]').length === 4
    )
    await page.keyboard.press('Escape')
    await popover().waitFor({ state: 'detached' })
    const last = await doneCards().nth(3).innerText()
    assert.match(
      last,
      /Comando em segundo plano terminou vite · encerrado pelo usuário \(sinal SIGTERM\)/
    )
    assert.match(last, /\$ npm run dev/)
    assert.match(await badge().innerText(), /1 encerrado/)
    await doneCards().nth(3).scrollIntoViewIfNeeded()
    await shot('06-parado-pelo-usuario')
  })

  await step('Configurações → Aprovações: Processos = shell com background/wait_for', async () => {
    await page.getByRole('button', { name: 'Configurações', exact: true }).click()
    const dlg = page.locator('[role="dialog"]')
    await dlg.getByRole('button', { name: 'Aprovações', exact: true }).click()
    const row = dlg.getByText('shell (background / wait_for)', { exact: true })
    await row.scrollIntoViewIfNeeded()
    await row.waitFor()
    await shot('07-aprovacoes')
    await page.keyboard.press('Escape')
  })

  await app.close()
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} ok · screenshots em ${SHOTS}`)
  if (failed.length) process.exit(1)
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
