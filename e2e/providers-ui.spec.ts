// E2E contra o MOCK de UI (Playwright + `e2e/launch.ts`, sem backend, sem chave, sem CLI e sem
// OpenAI — o login do ChatGPT é o FALSO do mockApi) da tela de provedores (2026-12-08):
//   1. lista em dois grupos: "Assinaturas" (Claude Code, ChatGPT) e "APIs" (OpenRouter, …);
//   2. Novo provedor: "Tipo / API" é o PRIMEIRO campo (antes de "Nome");
//   3. com um Claude Code já cadastrado, o tipo Claude Code não aparece ao adicionar (Antigravity e
//      ChatGPT sim); editando o Claude Code, o tipo dele fica;
//   4. ChatGPT novo: Adicionar desabilitado (com a dica) até o login; login falhou / cancelado →
//      mensagem e continua desabilitado; login ok → "Conectado como …" → Adicionar → 2º ChatGPT na
//      lista (id UUID gerado no formulário);
//   5. Cancelar o formulário depois de entrar descarta o login do id provisório;
//   6. editar um ChatGPT salvo: "Sair" / "Continue with ChatGPT" no mesmo formulário, Salvar livre;
//   7. dois Claude Code (sync): os dois na lista + aviso; 8. onboarding: tipo primeiro e o
//      "Continuar" do ChatGPT só depois do login.
// Capturas (tema escuro, o padrão) em $CLEARCHAT_E2E_DIR/shots e, se definido,
// copiadas para $PROVIDERS_SHOTS_DIR.
//
// Uso:
//   unset ELECTRON_RUN_AS_NODE
//   CLEARCHAT_E2E_DIR=/tmp/clearchat-providers-ui node --import ./e2e/ts-hooks.mjs e2e/providers-ui.spec.ts
//   (SKIP_BUILD=1 reaproveita o build anterior)
import type { ElectronApplication, Locator, Page } from 'playwright'
import { launchElectron } from './launch.ts'
import { execSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const ROOT = resolve(import.meta.dirname, '..')
const BASE = resolve(process.env.CLEARCHAT_E2E_DIR || join(tmpdir(), 'clearchat-providers-ui'))
const BUILD = join(BASE, 'build')
const SHOTS = join(BASE, 'shots')
const STOP_AFTER = process.argv[2] ?? ''
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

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
    console.log(`✖ ${name} — ${(e as Error).message.split('\n').slice(0, 6).join('\n')}`)
    try {
      await shot(`FAIL-${name.replace(/[^\w]+/g, '_')}`)
    } catch {
      /* */
    }
  }
  if (STOP_AFTER && name.includes(STOP_AFTER)) stopped = true
}

const dialog = (): Locator => page.getByTestId('settings-modal')
const editor = (): Locator => dialog().getByTestId('provider-editor')
const saveBtn = (): Locator => editor().getByTestId('provider-save')
const kindSelect = (scope: Locator): Locator =>
  scope.getByRole('button', { name: 'Tipo / API', exact: true })
const kindOption = (label: string): Locator =>
  page.locator('[data-popover] button').filter({ hasText: label }).first()

// o renderer tem CSP sem eval: o corpo vai como expressão do DevTools (Runtime.evaluate)
const mock = <T>(expr: string): Promise<T> => page.evaluate(expr) as Promise<T>

async function load(scenario: string): Promise<void> {
  await page.evaluate((s) => {
    location.search = `?scenario=${s}`
  }, scenario)
  await page.waitForLoadState('domcontentloaded')
  await page.waitForTimeout(600)
}

async function openProviders(): Promise<void> {
  if (!(await dialog().isVisible())) {
    await page.evaluate(`window.__clearStore.getState().setSettingsOpen(true, 'providers')`)
    await dialog().waitFor()
  }
  await page.waitForTimeout(250)
}

async function openNew(): Promise<void> {
  await openProviders()
  await dialog().getByRole('button', { name: 'Adicionar provedor' }).click()
  await editor().waitFor()
}

/** O campo "Tipo / API" vem antes de "Nome" na ordem do documento (e na tela, acima). */
async function assertKindFirst(scope: Locator): Promise<string> {
  const kind = scope.getByTestId('provider-kind-field')
  const name = scope.getByTestId('provider-name-field')
  const order = await kind.evaluate(
    (k, n) => !!(k.compareDocumentPosition(n as Node) & Node.DOCUMENT_POSITION_FOLLOWING),
    await name.elementHandle()
  )
  assert(order, 'Tipo / API deve vir antes de Nome')
  const kb = (await kind.boundingBox())!
  const nb = (await name.boundingBox())!
  assert(kb.y < nb.y, `tipo acima do nome (${kb.y} < ${nb.y})`)
  // é o primeiro campo do formulário
  const firstLabel = (await scope.locator('label, span.font-medium').first().innerText()).trim()
  return `1º rótulo "${firstLabel}"`
}

async function kindOptions(scope: Locator): Promise<string[]> {
  await kindSelect(scope).click()
  await page.waitForTimeout(200)
  const labels = await page
    .locator('[data-popover] button > span > span:first-child')
    .allInnerTexts()
  await page.keyboard.press('Escape')
  await page.waitForTimeout(150)
  return labels.map((s) => s.trim()).filter(Boolean)
}

async function pickKind(scope: Locator, label: string): Promise<void> {
  await kindSelect(scope).click()
  await kindOption(label).click()
  await page.waitForTimeout(200)
}

async function main(): Promise<void> {
  rmSync(SHOTS, { recursive: true, force: true })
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
// microfone: a guarda do e2e/launch.ts (dispositivo falso, permissão negada)
app.setPath('userData', ${JSON.stringify(join(BASE, 'user-data'))})
app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 1440, height: 900, useContentSize: true, backgroundColor: '#0d0d10', show: true })
  win.loadFile(${JSON.stringify(join(BUILD, 'renderer', 'index.html'))}, { search: 'scenario=providers' })
})
app.on('window-all-closed', () => app.quit())
`
  )
  const env = { ...process.env } as Record<string, string>
  delete env.ELECTRON_RUN_AS_NODE
  app = await launchElectron({ args: [mainJs], env, timeout: 60_000 })
  page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await page.waitForTimeout(800)

  await step('lista: grupo "Assinaturas" (Claude Code, ChatGPT) separado de "APIs"', async () => {
    await openProviders()
    const subs = dialog().getByTestId('providers-subscriptions')
    const apis = dialog().getByTestId('providers-apis')
    await subs.waitFor()
    assert.equal(
      (await subs.locator('h3').innerText()).trim(),
      'Assinaturas',
      'rótulo do grupo das assinaturas'
    )
    assert.equal((await apis.locator('h3').innerText()).trim(), 'APIs')
    const subNames = await subs.getByRole('button', { name: /^Editar / }).allInnerTexts()
    const apiNames = await apis.getByRole('button', { name: /^Editar / }).allInnerTexts()
    assert(subNames[0].startsWith('Claude Code'), subNames.join('|'))
    assert(subNames[1].startsWith('ChatGPT'), subNames.join('|'))
    assert(apiNames.some((n) => n.startsWith('OpenRouter')))
    assert(!apiNames.some((n) => /Claude Code|ChatGPT/.test(n)))
    const details = await subs.getByTestId('provider-row-detail').allInnerTexts()
    assert(/Neste computador · CLI claude/.test(details[0]), details[0])
    await subs.getByText('eu@exemplo.com').waitFor()
    assert.equal(await dialog().getByTestId('providers-duplicate-engines').count(), 0)
    await shot('01-lista-assinaturas')
    return `assinaturas: ${subNames.length} · APIs: ${apiNames.length}`
  })

  await step('novo provedor: "Tipo / API" é o primeiro campo', async () => {
    await openNew()
    const info = await assertKindFirst(editor())
    await shot('02-novo-tipo-primeiro')
    return info
  })

  await step(
    'com Claude Code cadastrado, o tipo Claude Code não aparece ao adicionar',
    async () => {
      const opts = await kindOptions(editor())
      assert(!opts.includes('Claude Code (assinatura)'), opts.join(' | '))
      assert(opts.includes('Antigravity (assinatura Google)'), opts.join(' | '))
      assert(opts.includes('ChatGPT (assinatura)'), opts.join(' | '))
      assert(opts.includes('OpenRouter'), opts.join(' | '))
      return opts.join(' | ')
    }
  )

  await step('ChatGPT novo: Adicionar desabilitado (com a dica) até o login', async () => {
    await pickKind(editor(), 'ChatGPT (assinatura)')
    await editor().getByTestId('chatgpt-login-button').waitFor()
    assert.equal(await saveBtn().isDisabled(), true, 'Adicionar desabilitado')
    const hint = (await editor().getByTestId('provider-save-hint').innerText()).trim()
    assert.equal(hint, 'Entre com a sua conta do ChatGPT para adicionar.')
    assert.equal(await editor().getByTestId('chatgpt-login-hint').count(), 0, 'aviso antigo some')
    assert.equal(
      (await editor().getByTestId('chatgpt-login-button').innerText()).trim(),
      'Continue with ChatGPT'
    )
    await shot('03-chatgpt-antes-do-login')
    return hint
  })

  await step(
    'login falhou e login cancelado: mensagem e Adicionar continua desabilitado',
    async () => {
      await mock(`window.__clearMockChatgptFail = 'o ChatGPT recusou (access_denied)'`)
      await editor().getByTestId('chatgpt-login-button').click()
      await editor().getByTestId('chatgpt-login-error').waitFor({ timeout: 5000 })
      const err = (await editor().getByTestId('chatgpt-login-error').innerText()).trim()
      assert.match(err, /O login não foi concluído: o ChatGPT recusou/)
      assert.equal(await saveBtn().isDisabled(), true)
      // cancelado no meio
      await editor().getByTestId('chatgpt-login-button').click()
      await editor().getByTestId('chatgpt-login-cancel').click()
      await editor().getByText('Login cancelado.').waitFor({ timeout: 5000 })
      assert.equal(await saveBtn().isDisabled(), true)
      return `${err} · Login cancelado.`
    }
  )

  let newId = ''
  await step('login ok → "Conectado como …" → Adicionar → 2º ChatGPT na lista', async () => {
    newId = (await editor().getAttribute('data-provider-id')) ?? ''
    assert.match(newId, UUID_RE, 'id gerado no formulário (UUID v4)')
    await editor().getByTestId('chatgpt-login-button').click()
    await editor().getByTestId('chatgpt-login-status').waitFor({ timeout: 5000 })
    const st = (await editor().getByTestId('chatgpt-login-status').innerText()).trim()
    assert.equal(st, 'Conectado como voce@exemplo.com')
    assert.equal(await saveBtn().isDisabled(), false, 'Adicionar liberado')
    assert.equal(await editor().getByTestId('provider-save-hint').count(), 0)
    await editor().getByRole('textbox', { name: 'Nome' }).fill('ChatGPT (trabalho)')
    await shot('04-chatgpt-depois-do-login')
    await saveBtn().click()
    const subs = dialog().getByTestId('providers-subscriptions')
    await subs.getByRole('button', { name: 'Editar ChatGPT (trabalho)' }).waitFor()
    const ids = await mock<string[]>(
      `window.__clearMockApi.providers.list().then((ps) => ps.map((p) => p.id))`
    )
    assert(ids.includes(newId), 'o provedor foi criado com o id do formulário')
    await subs.getByText('voce@exemplo.com').waitFor()
    await shot('05-lista-com-2-chatgpt')
    return `${st} · id ${newId.slice(0, 8)}…`
  })

  await step('Cancelar depois de entrar: o login do id provisório é descartado', async () => {
    await openNew()
    await pickKind(editor(), 'ChatGPT (assinatura)')
    const id = (await editor().getAttribute('data-provider-id')) ?? ''
    assert.notEqual(id, newId, 'cada formulário novo tem o seu id')
    await editor().getByTestId('chatgpt-login-button').click()
    await editor().getByTestId('chatgpt-login-status').waitFor({ timeout: 5000 })
    const before = await mock<{ loggedIn: boolean }>(
      `window.__clearMockApi.chatgpt.status(${JSON.stringify(id)})`
    )
    assert.equal(before.loggedIn, true)
    await editor().getByRole('button', { name: 'Cancelar', exact: true }).click()
    await dialog().getByTestId('providers-subscriptions').waitFor()
    await page.waitForTimeout(300)
    const after = await mock<{ loggedIn: boolean }>(
      `window.__clearMockApi.chatgpt.status(${JSON.stringify(id)})`
    )
    assert.equal(after.loggedIn, false, 'descartado ao fechar sem salvar')
    // o salvo continua
    const saved = await mock<{ loggedIn: boolean }>(
      `window.__clearMockApi.chatgpt.status(${JSON.stringify(newId)})`
    )
    assert.equal(saved.loggedIn, true, 'o provedor salvo mantém o login')
    return 'logado → Cancelar → sem login no id provisório'
  })

  await step(
    'editar ChatGPT salvo: Sair e entrar de novo no mesmo formulário; Salvar livre',
    async () => {
      await dialog().getByRole('button', { name: 'Editar ChatGPT', exact: true }).click()
      await editor().waitFor()
      await assertKindFirst(editor())
      const st = editor().getByTestId('chatgpt-login-status')
      await st.waitFor()
      assert.match(await st.innerText(), /eu@exemplo\.com/)
      await editor().getByRole('button', { name: 'Sair', exact: true }).click()
      await editor().getByTestId('chatgpt-login-button').waitFor()
      assert.equal(await saveBtn().isDisabled(), false, 'editar não exige login')
      assert.equal((await saveBtn().innerText()).trim(), 'Salvar')
      await editor().getByTestId('chatgpt-login-button').click()
      await st.waitFor({ timeout: 5000 })
      await editor().getByRole('button', { name: 'Cancelar', exact: true }).click()
      // editar não descarta o login do provedor salvo
      await page.waitForTimeout(300)
      const s = await mock<{ loggedIn: boolean }>(`window.__clearMockApi.chatgpt.status('p-gpt')`)
      assert.equal(s.loggedIn, true)
      return 'Sair → Continue with ChatGPT → Conectado'
    }
  )

  await step('editar o Claude Code: o tipo dele continua no Select', async () => {
    await dialog().getByRole('button', { name: 'Editar Claude Code', exact: true }).click()
    await editor().waitFor()
    const opts = await kindOptions(editor())
    assert(opts.includes('Claude Code (assinatura)'), opts.join(' | '))
    await editor().getByRole('button', { name: 'Cancelar', exact: true }).click()
    return opts.join(' | ')
  })

  await step('dois Claude Code (sync): os dois na lista + aviso; nenhum some', async () => {
    await load('providers-dup')
    await openProviders()
    const subs = dialog().getByTestId('providers-subscriptions')
    await subs.waitFor()
    const names = await subs.getByRole('button', { name: /^Editar / }).allInnerTexts()
    assert.equal(names.filter((n) => n.startsWith('Claude Code')).length, 2, names.join('|'))
    const warn = (await dialog().getByTestId('providers-duplicate-engines').innerText()).trim()
    assert.equal(warn, 'Há mais de um Claude Code; os chats usam o escolhido em cada um.')
    await shot('06-lista-claude-code-duplicado')
    // adicionar: ainda sem Claude Code
    await openNew()
    const opts = await kindOptions(editor())
    assert(!opts.includes('Claude Code (assinatura)'))
    return warn
  })

  await step('onboarding: tipo primeiro; ChatGPT só continua depois do login', async () => {
    await load('onboarding')
    await page.getByTestId('onboarding-provider').click()
    const form = page.locator('form')
    await form.getByTestId('provider-kind-field').waitFor()
    const info = await assertKindFirst(form)
    const cont = form.getByRole('button', { name: /Continuar/ })
    await pickKind(form, 'ChatGPT (assinatura)')
    await form.getByTestId('chatgpt-login-button').waitFor()
    assert.equal(await cont.isDisabled(), true)
    await form.getByTestId('provider-save-hint').waitFor()
    await shot('07-onboarding-chatgpt-antes')
    await form.getByTestId('chatgpt-login-button').click()
    await form.getByTestId('chatgpt-login-status').waitFor({ timeout: 5000 })
    assert.equal(await cont.isDisabled(), false)
    await shot('08-onboarding-chatgpt-depois')
    return info
  })

  await app.close()
  const out = process.env.PROVIDERS_SHOTS_DIR
  if (out) {
    mkdirSync(out, { recursive: true })
    for (const f of readdirSync(SHOTS)) copyFileSync(join(SHOTS, f), join(out, f))
  }
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} ok — screenshots em ${SHOTS}`)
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
