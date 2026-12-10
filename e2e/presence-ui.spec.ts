// E2E contra o MOCK de UI (Playwright + `e2e/launch.ts`, sem backend/chave): (1) o aviso dentro do app
// de uma pendência de outro aparelho (presença, sync §24.5) — o evento `sync-attention` vira um toast
// fixo com "Abrir", que abre o chat e some; a lista seguinte sem o aviso o tira da tela; dois avisos +
// um toast comum; fechar pelo X não volta; (2) o rodapé de versão das Configurações na barra lateral
// com versão nova ("Nova versão X disponível" + "Baixar" + "Verificar atualizações" sem estourar a
// largura). userData isolado (CLEARCHAT_USER_DATA + app.setPath numa pasta temporária). Screenshots em
// $CLEARCHAT_SHOTS_DIR (padrão $CLEARCHAT_E2E_DIR/shots).
//
// Uso:
//   unset ELECTRON_RUN_AS_NODE
//   CLEARCHAT_E2E_DIR=/tmp/clearchat-presence-ui node e2e/presence-ui.spec.ts
//   (SKIP_BUILD=1 reaproveita o build anterior)
import type { ElectronApplication, Page } from 'playwright'
import { launchElectron } from './launch.ts'
import { execSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const ROOT = resolve(import.meta.dirname, '..')
const BASE = resolve(process.env.CLEARCHAT_E2E_DIR || join(tmpdir(), 'clearchat-presence-ui'))
const BUILD = join(BASE, 'build')
const SHOTS = resolve(process.env.CLEARCHAT_SHOTS_DIR || join(BASE, 'shots'))

const results: { name: string; ok: boolean; info?: string }[] = []
let app: ElectronApplication
let page: Page

async function shot(name: string, el?: ReturnType<Page['locator']>): Promise<void> {
  await page.waitForTimeout(300)
  if (el) await el.screenshot({ path: join(SHOTS, `${name}.png`) })
  else await page.screenshot({ path: join(SHOTS, `${name}.png`) })
}

async function step(name: string, fn: () => Promise<string | void>): Promise<void> {
  try {
    const info = await fn()
    results.push({ name, ok: true, info: info || undefined })
    console.log(`✔ ${name}${info ? ` — ${info}` : ''}`)
  } catch (e) {
    results.push({ name, ok: false, info: (e as Error).message })
    console.log(`✖ ${name} — ${(e as Error).message.split('\n').slice(0, 6).join('\n')}`)
    await shot(`FAIL-${name.replace(/[^\w]+/g, '_')}`).catch(() => {})
  }
}

async function launch(scenario: string, w: number, h: number): Promise<void> {
  const userData = join(BASE, `user-data-${scenario}`)
  mkdirSync(userData, { recursive: true })
  const mainJs = join(BASE, `mock-main-${scenario}.cjs`)
  writeFileSync(
    mainJs,
    `const { app, BrowserWindow } = require('electron')
// microfone: a guarda do e2e/launch.ts (dispositivo falso, permissão negada)
app.setPath('userData', ${JSON.stringify(userData)})
app.whenReady().then(() => {
  const win = new BrowserWindow({ width: ${w}, height: ${h}, useContentSize: true, backgroundColor: '#0d0d10', show: true })
  win.loadFile(${JSON.stringify(join(BUILD, 'renderer', 'index.html'))}, { search: 'scenario=${scenario}' })
})
app.on('window-all-closed', () => app.quit())
`
  )
  const env = { ...process.env } as Record<string, string>
  delete env.ELECTRON_RUN_AS_NODE
  env.CLEARCHAT_USER_DATA = userData
  app = await launchElectron({ args: [mainJs], env, timeout: 60_000 })
  page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await page.getByRole('button', { name: 'Configurações', exact: true }).waitFor()
  await page.waitForTimeout(400)
}

const emit = (e: unknown): Promise<void> =>
  page.evaluate((ev) => {
    ;(window as unknown as { __clearMockEmit: (x: unknown) => void }).__clearMockEmit(ev)
  }, e)

const notice = (key: string, chatId: string, text: string): Record<string, unknown> => ({
  key,
  chatId,
  kind: 'approval',
  deviceId: 'dev-vm',
  text,
  live: false
})

const toast = (key: string): ReturnType<Page['locator']> =>
  page.locator(`[data-testid="toast"][data-key="attention:${key}"]`)

async function main(): Promise<void> {
  mkdirSync(SHOTS, { recursive: true })
  if (!process.env.SKIP_BUILD) {
    execSync(`npx electron-vite build --outDir "${BUILD}"`, {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, VITE_CLEAR_MOCK: '1' }
    })
  }

  // ---------------- (1) aviso de pendência de outro aparelho ----------------
  await launch('chat', 1280, 800)
  const A = 'VM do escritório está pedindo aprovação em “Ideias de nomes para o app”'
  const Q = 'PC de casa tem uma pergunta em “Script de backup com rsync”'
  await step('aviso: entra fixo com "Abrir", ao lado de um toast comum', async () => {
    await emit({ type: 'sync-attention', notices: [notice('r1', 'c2', A)] })
    await toast('r1').waitFor()
    assert.equal((await toast('r1').innerText()).includes(A), true)
    assert.equal(await toast('r1').getByTestId('toast-action').innerText(), 'Abrir')
    await emit({
      type: 'sync-attention',
      notices: [notice('r1', 'c2', A), { ...notice('r2', 'c4', Q), kind: 'question' }]
    })
    await toast('r2').waitFor()
    await emit({
      type: 'sync-notice',
      kind: 'info',
      text: 'Este dispositivo agora executa o chat.'
    })
    await shot('01-aviso-pendencia-outro-aparelho')
    await shot('02-aviso-pendencia-detalhe', page.locator('.fixed.right-4.bottom-4'))
    // passa do tempo do toast comum: os avisos ficam
    await page.waitForTimeout(3500)
    assert.equal(await toast('r1').count(), 1, 'fixo')
    assert.equal(await toast('r2').count(), 1, 'fixo')
    return `${await page.locator('[data-testid="toast"]').count()} toasts depois de 3,5 s`
  })
  await step('aviso: a lista sem ele (pendência resolvida) tira da tela', async () => {
    await emit({ type: 'sync-attention', notices: [notice('r1', 'c2', A)] })
    await toast('r2').waitFor({ state: 'detached' })
    assert.equal(await toast('r1').count(), 1)
  })
  await step('aviso: "Abrir" abre o chat e o aviso some', async () => {
    await toast('r1').getByTestId('toast-action').click()
    await toast('r1').waitFor({ state: 'detached' })
    await page.getByText('Ideias de nomes para o app').first().waitFor()
    await shot('03-aviso-abrir-abriu-o-chat')
  })
  await step('aviso: fechado pelo X não volta enquanto a pendência existir', async () => {
    await emit({
      type: 'sync-attention',
      notices: [{ ...notice('r3', 'c3', Q), kind: 'question' }]
    })
    await toast('r3').waitFor()
    await toast('r3').getByRole('button', { name: 'Fechar notificação' }).click()
    await toast('r3').waitFor({ state: 'detached' })
    await emit({
      type: 'sync-attention',
      notices: [{ ...notice('r3', 'c3', Q), kind: 'question' }]
    })
    await page.waitForTimeout(300)
    assert.equal(await toast('r3').count(), 0)
  })
  await step(
    'rodapé das Configurações sem versão nova: "Verificar atualizações" alinhado ao texto',
    async () => {
      await page.getByRole('button', { name: 'Configurações', exact: true }).click()
      await page.getByTestId('settings-sidebar').waitFor()
      await page.waitForTimeout(600) // fim da animação de abertura do modal (medidas estáveis)
      const footer = page.locator('.settings-nav-footer')
      const verificar = footer.getByRole('button', { name: 'Verificar atualizações' })
      await verificar.waitFor()
      const tx = (await footer.getByText('ClearChat', { exact: false }).first().boundingBox())!.x
      const vb = (await verificar.boundingBox())!
      assert.ok(Math.abs(vb.x + 10 - tx) <= 1.5, `ícone alinhado ao texto (${vb.x} × ${tx})`)
      await shot('06-configuracoes-rodape-sem-versao-nova', footer)
    }
  )
  await app.close()

  // ---------------- (2) rodapé de versão nas Configurações ----------------
  await launch('update', 1440, 900)
  await step(
    'rodapé das Configurações: versão nova + Baixar + Verificar atualizações',
    async () => {
      await page.getByRole('button', { name: 'Configurações', exact: true }).click()
      await page.getByTestId('settings-sidebar').waitFor()
      await page.waitForTimeout(600) // fim da animação de abertura do modal (medidas estáveis)
      const footer = page.locator('.settings-nav-footer')
      await footer.getByText('Nova versão 0.7.0 disponível').waitFor()
      const baixar = footer.getByRole('button', { name: 'Baixar' })
      const verificar = footer.getByRole('button', { name: 'Verificar atualizações' })
      await baixar.waitFor()
      await verificar.waitFor()
      const fb = (await footer.boundingBox())!
      const bb = (await baixar.boundingBox())!
      const vb = (await verificar.boundingBox())!
      const inside = (b: { x: number; width: number }): boolean =>
        b.x >= fb.x - 0.5 && b.x + b.width <= fb.x + fb.width + 0.5
      assert.ok(inside(bb), `Baixar dentro do rodapé (${JSON.stringify({ fb, bb })})`)
      assert.ok(inside(vb), `Verificar dentro do rodapé (${JSON.stringify({ fb, vb })})`)
      const overflow = await footer.evaluate((el) => el.scrollWidth - el.clientWidth)
      assert.ok(overflow <= 0, `sem rolagem horizontal (${overflow}px)`)
      // um embaixo do outro, alinhados ao texto: o "Baixar" (cheio) na coluna; o fantasma com o ícone nela
      const tx = (await footer.getByText('ClearChat', { exact: false }).first().boundingBox())!.x
      assert.ok(vb.y >= bb.y + bb.height - 1, 'Verificar desce de linha')
      assert.ok(Math.abs(bb.x - tx) <= 1.5, `Baixar alinhado ao texto (${bb.x} × ${tx})`)
      assert.ok(
        Math.abs(vb.x + 10 - tx) <= 1.5,
        `ícone do Verificar alinhado ao texto (${vb.x} × ${tx})`
      )
      await shot('04-configuracoes-rodape-versao-nova')
      await shot('05-configuracoes-rodape-detalhe', footer)
      return `rodapé ${Math.round(fb.width)}px; Baixar y=${Math.round(bb.y)}, Verificar y=${Math.round(vb.y)}`
    }
  )
  await app.close()

  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} ok — screenshots em ${SHOTS}`)
  if (failed.length) process.exitCode = 1
}

main().catch(async (e) => {
  console.error(e)
  await app?.close().catch(() => {})
  process.exit(1)
})
