// E2E da UI do AMBIENTE DO HOST (protocolo 1.28.0, §8.6 "Ambiente do host") contra o MOCK de UI
// (Playwright + `e2e/launch.ts`, sem backend): builda o renderer com VITE_CLEAR_MOCK=1 numa pasta de
// rascunho (não mexe em out/), abre `index.html?scenario=remote-host` — o chat "Refatorar o parser de
// SSE" roda no "PC do escritório" (macOS) e este aparelho é o controle remoto — e percorre:
//   configurações do chat → nota "Este chat roda em PC do escritório…", sem a aba Voz; Modelo: o
//   seletor com os provedores do host (Claude Code indisponível, com o motivo; lista do ChatGPT
//   como o host a vê); Geral: a pasta raiz do host, sem "Gerar título"; Chat › Diretório raiz:
//   raiz do host abreviada pela home de lá, "Alterar…" → seletor de pastas DO HOST (subir, home,
//   ocultas) → "Usar esta pasta" → raiz nova; painel: sem "Ver request".
// Screenshots em $CLEARCHAT_E2E_DIR/shots.
//
// Uso:
//   unset ELECTRON_RUN_AS_NODE
//   CLEARCHAT_E2E_DIR=/tmp/clearchat-host-env-ui node e2e/host-env-ui.spec.ts
//   (SKIP_BUILD=1 reaproveita o build anterior)
import type { ElectronApplication, Page } from 'playwright'
import { launchElectron } from './launch.ts'
import { chatConfigDialog, closeChatConfig, openChatConfig } from './uiHelpers.ts'
import { execSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const ROOT = resolve(import.meta.dirname, '..')
const BASE = resolve(process.env.CLEARCHAT_E2E_DIR || join(tmpdir(), 'clearchat-host-env-ui'))
const BUILD = join(BASE, 'build')
const SHOTS = join(BASE, 'shots')
const USER_DATA = join(BASE, 'userdata')

let app: ElectronApplication
let page: Page
const results: { name: string; ok: boolean; info?: string }[] = []

async function shot(name: string): Promise<void> {
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(SHOTS, `${name}.png`) })
}

async function step(name: string, fn: () => Promise<string | void>): Promise<void> {
  try {
    const info = await fn()
    results.push({ name, ok: true, info: info || undefined })
    console.log(`✔ ${name}${info ? ` — ${info}` : ''}`)
  } catch (e) {
    results.push({ name, ok: false, info: (e as Error).message })
    console.log(`✖ ${name} — ${(e as Error).message.split('\n').slice(0, 4).join('\n')}`)
    try {
      await shot(`FAIL-${name.replace(/[^\w]+/g, '_')}`)
    } catch {
      /* */
    }
  }
}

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
  const win = new BrowserWindow({ width: 1440, height: 900, useContentSize: true, backgroundColor: '#0d0d10', show: true, focusable: false, skipTaskbar: true })
  win.loadFile(${JSON.stringify(join(BUILD, 'renderer', 'index.html'))}, { search: 'scenario=remote-host' })
})
app.on('window-all-closed', () => app.quit())
`
  )
  const env = { ...process.env } as Record<string, string>
  delete env.ELECTRON_RUN_AS_NODE
  app = await launchElectron({ args: [mainJs], env, timeout: 60_000 })
  page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await page.getByTestId('chat-item').first().waitFor({ timeout: 20_000 })
  await page.getByTestId('chat-item').filter({ hasText: 'Refatorar o parser de SSE' }).click()
  await page.getByTestId('model-pill').waitFor({ timeout: 10_000 })

  const dlg = chatConfigDialog(page)

  await step('Modelo: nota do host, sem a aba Voz, seletor com os provedores do host', async () => {
    await openChatConfig(page, 'model')
    const note = dlg.getByTestId('host-env-note')
    await note.waitFor()
    assert.match(await note.innerText(), /Este chat roda em PC do escritório/)
    const nav = await dlg
      .getByTestId('config-nav')
      .getByRole('button')
      .evaluateAll((els) => els.map((e) => (e.textContent ?? '').trim()))
    assert.ok(!nav.some((t) => /^Voz/.test(t)), `sem Voz: ${nav.join(', ')}`)
    await shot('01-modelo-nota-host')
    await dlg.getByTestId('model-picker').first().click()
    const pop = page.getByRole('listbox', { name: 'Modelos' })
    await pop.waitFor()
    const why = page.getByTestId('model-provider-unavailable')
    await why.first().waitFor({ timeout: 5000 })
    assert.match(
      await why.first().innerText(),
      /Claude Code não está instalado no PC do escritório/
    )
    await page.locator('[data-provider="ChatGPT"][data-model="gpt-5.1-codex"]').first().waitFor()
    // o grupo indisponível (Claude Code) e o do ChatGPT à vista
    await pop.evaluate((el) => (el.scrollTop = el.scrollHeight))
    await shot('02-seletor-provedores-do-host')
    await page.keyboard.press('Escape')
    return nav.join(' | ')
  })

  await step('Geral: pasta raiz do host, sem "Gerar título"', async () => {
    await openChatConfig(page, 'general')
    const root = dlg.getByTestId('chat-general-root')
    await root.waitFor()
    assert.equal(await root.innerText(), '~/projetos/clearchat')
    assert.equal(await dlg.getByTestId('chat-general-generate-title').count(), 0)
    await shot('03-geral-raiz-do-host')
  })

  await step('Chat › Diretório raiz: raiz do host e o seletor de pastas DO HOST', async () => {
    await openChatConfig(page, 'chat')
    const path = dlg.getByTestId('chat-root-path')
    await path.waitFor()
    assert.equal(await path.innerText(), '~/projetos/clearchat')
    await shot('04-chat-raiz-do-host')
    await dlg.getByTestId('chat-root-change').click()
    const picker = page.getByTestId('host-folder-picker')
    await picker.waitFor()
    await page.getByTestId('host-folder-path').filter({ hasText: '~/projetos/clearchat' }).waitFor()
    await picker.getByRole('button', { name: 'Pasta de cima' }).click()
    await page
      .getByTestId('host-folder-path')
      .filter({ hasText: /^~\/projetos$/ })
      .waitFor()
    await page.getByTestId('host-folder-entry').filter({ hasText: 'site-loja' }).click()
    await page.getByTestId('host-folder-path').filter({ hasText: '~/projetos/site-loja' }).waitFor()
    await shot('05-seletor-de-pastas-do-host')
    await picker.getByRole('button', { name: 'Home de PC do escritório' }).click()
    await page.getByTestId('host-folder-path').filter({ hasText: /^~$/ }).waitFor()
    const visible = await page.getByTestId('host-folder-entry').allInnerTexts()
    assert.ok(!visible.includes('.config'), 'ocultas escondidas')
    await picker.getByRole('switch', { name: 'Mostrar pastas ocultas' }).click()
    await page.getByTestId('host-folder-entry').filter({ hasText: '.config' }).waitFor()
    await shot('06-seletor-home-com-ocultas')
    await page.getByTestId('host-folder-entry').filter({ hasText: 'projetos' }).click()
    await page.getByTestId('host-folder-entry').filter({ hasText: 'site-loja' }).click()
    await page.getByTestId('host-folder-use').click()
    await picker.waitFor({ state: 'detached' })
    await dlg.getByTestId('chat-root-path').filter({ hasText: '~/projetos/site-loja' }).waitFor()
    await shot('07-raiz-trocada-no-host')
    return visible.join(', ')
  })

  await step('Painel: sem "Ver request" num chat remoto', async () => {
    await closeChatConfig(page)
    const gear = page.getByTestId('open-chat-config')
    if (!(await gear.isVisible())) await page.getByRole('button', { name: 'Abrir painel' }).click()
    await gear.waitFor()
    assert.equal(await page.getByRole('button', { name: 'Ver request' }).count(), 0)
    await shot('08-painel-sem-ver-request')
  })

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} ok — shots em ${SHOTS}`)
  await app.close()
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
