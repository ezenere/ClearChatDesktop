// E2E da UI da memória modular contra o MOCK de UI (Playwright + `e2e/launch.ts`, sem backend, sem key):
// builda o renderer com VITE_CLEAR_MOCK=1 numa pasta de rascunho (não mexe em out/), abre
// `index.html?scenario=memory` numa janela Electron mínima e percorre:
//   Configurações → Memórias (criar coleções em duas categorias, criar/editar/fixar/reordenar/
//   apagar memórias, detalhe, links [[slug]], substitui/substituída; sem "memórias de chats");
//   configurações do chat › Memória (selos da persona, ligar coleções, escrita, toggles, extrair
//   agora, (i) com o índice exato e o estado "Nada de memória vai para a API"; sem "Memória do
//   chat"); editor de personas (página Memória sem extrair/índice); Tools › Subagentes;
//   cards das tools de memória (chips → abre a memória; sem "Este chat") e card da extração;
//   páginas das configurações do chat (nada recolhível; resumo "N alterado(s)" na linha quando um
//   parâmetro difere do padrão; Enter na linha abre; JSON inválido com o erro no cabeçalho da
//   página; link que leva a uma página); painel direito só de arquivos (largura pelo divisor).
// Screenshots em $CLEARCHAT_E2E_DIR/shots (1280x820 e 900x600).
//
// Uso:
//   unset ELECTRON_RUN_AS_NODE
//   CLEARCHAT_E2E_DIR=/tmp/clearchat-memory-ui-e2e node e2e/memory-ui.spec.ts [filtro-para-parar]
//   (SKIP_BUILD=1 reaproveita o build anterior)
import type { ElectronApplication, Page } from 'playwright'
import { launchElectron } from './launch.ts'
import { execSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import {
  closeChatConfig,
  elementShot,
  openChatConfig,
  openSettings,
  openSubpages
} from './uiHelpers.ts'

const ROOT = resolve(import.meta.dirname, '..')
const BASE = resolve(process.env.CLEARCHAT_E2E_DIR || join(tmpdir(), 'clearchat-memory-ui-e2e'))
const BUILD = join(BASE, 'build')
const SHOTS = join(BASE, 'shots')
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
        .slice(0, process.env.E2E_VERBOSE ? 30 : 1)
        .join('\n')}`
    )
    try {
      await shot(`FAIL-${name.replace(/[^\w]+/g, '_')}`)
      for (let i = 0; i < 3; i++) await page.keyboard.press('Escape')
    } catch {
      /* */
    }
  }
  if (STOP_AFTER && name.includes(STOP_AFTER)) stopped = true
}

async function setSize(w: number, h: number): Promise<void> {
  await app.evaluate(
    ({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h),
    [w, h]
  )
  await page.waitForTimeout(300)
}

const settings = (): ReturnType<Page['locator']> => page.locator('[role="dialog"]')
const panel = (): ReturnType<Page['locator']> => page.getByTestId('right-panel')

async function openChat(title: string): Promise<void> {
  await page.getByTestId('chat-item').filter({ hasText: title }).first().click()
  await page.getByTestId('chat-scroller').waitFor()
}

/** Resumo da linha `page-link-<id>` da página aberta (o que a seção recolhida mostrava). */
const linkSummaryEl = (
  scope: ReturnType<Page['locator']>,
  id: string
): ReturnType<Page['locator']> =>
  scope.getByTestId(`page-link-${id}`).locator('xpath=..').getByTestId('page-link-summary')
const linkSummary = (scope: ReturnType<Page['locator']>, id: string): Promise<string> =>
  linkSummaryEl(scope, id).innerText()

async function openSettingsMemory(): Promise<void> {
  await page.getByRole('button', { name: 'Configurações', exact: true }).click()
  await settings().getByRole('button', { name: 'Memórias', exact: true }).click()
  await settings().getByTestId('memory-settings').waitFor()
}

async function closeSettings(): Promise<void> {
  await page.keyboard.press('Escape')
  await settings().waitFor({ state: 'detached' })
}

/** Abre o (i) (tooltip Radix) e devolve o texto. */
async function infoText(trigger: ReturnType<Page['locator']>): Promise<string> {
  const tip = page.locator('[data-radix-popper-content-wrapper]').last()
  for (let i = 0; ; i++) {
    await page.mouse.move(2, 2)
    await page.waitForTimeout(150)
    await trigger.scrollIntoViewIfNeeded()
    await trigger.hover()
    try {
      await tip.waitFor({ timeout: 2500 })
      await page.waitForTimeout(200)
      return (await tip.innerText()).trim()
    } catch (e) {
      if (i >= 2) throw e
    }
  }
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
app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 1280, height: 820, useContentSize: true, backgroundColor: '#0d0d10', show: true })
  win.loadFile(${JSON.stringify(join(BUILD, 'renderer', 'index.html'))}, { search: 'scenario=memory' })
})
app.on('window-all-closed', () => app.quit())
`
  )
  const env = { ...process.env } as Record<string, string>
  delete env.ELECTRON_RUN_AS_NODE
  app = await launchElectron({ args: [mainJs], env, timeout: 60_000 })
  page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await setSize(1280, 820)

  await step('chat com tools de memória e cards de extração', async () => {
    await page.getByTestId('chat-item').filter({ hasText: 'Planejamento do TCC' }).click()
    const cards = page.getByTestId('memory-extraction-card')
    await cards.first().waitFor()
    assert.equal(await cards.count(), 2)
    const summary = await cards.first().getByTestId('memory-extraction-summary').innerText()
    assert.match(summary, /2 criadas, 1 atualizada, 0 apagadas/)
    assert.match(summary, /após compactar/)
    assert.equal(await cards.nth(1).getAttribute('data-failed'), 'true')
    assert.match(await cards.nth(1).innerText(), /HTTP 429/)
    // chips das tools
    const chips = page.getByTestId('memory-changes')
    assert.ok((await chips.count()) >= 3)
    assert.ok(await page.getByText('Buscar memória').first().isVisible())
    assert.ok(await page.getByText('Gravar memória').first().isVisible())
    for (const t of await chips.allInnerTexts()) assert.doesNotMatch(t, /Este chat/)
    // card de extração: expandir e (i) com a request
    await cards
      .first()
      .getByRole('button', { name: /^Extração de memórias/ })
      .click()
    await cards.first().getByTestId('memory-changes').waitFor()
    const info = await infoText(
      cards.first().getByRole('button', { name: 'O que é enviado para a API', exact: true })
    )
    assert.match(info, /não é enviado à API/)
    assert.match(info, /memory_write/)
    await page.mouse.move(10, 10)
    await page.getByTestId('memory-extraction-card').first().scrollIntoViewIfNeeded()
    await shot('01-chat-extracao')
  })

  await step('busca: memórias encontradas com link', async () => {
    const search = page.locator('div.my-2', { hasText: 'Buscar memória' }).first()
    await search.scrollIntoViewIfNeeded()
    const found = search.getByTestId('memory-found')
    await found.waitFor()
    assert.match(await found.innerText(), /Orientação do TCC/)
    await shot('02-tool-busca')
  })

  await step('configurações do chat: nada recolhível; o específico em subpáginas', async () => {
    // (era "painel: tudo recolhido por padrão em todas as abas" — nas páginas as seções ficam
    // abertas e o que era recolhido virou subpágina)
    await openChat('Planejamento do TCC')
    const seen: string[] = []
    const links: string[] = []
    for (const tab of ['model', 'chat', 'tools', 'memory', 'voice']) {
      const dlg = await openChatConfig(page, tab)
      const content = dlg.locator(`[data-testid="chat-config-content"][data-tab="${tab}"]`)
      await content.getByTestId('page-title').waitFor()
      // toda seção montada é achatada (aberta) e não há cabeçalho de recolher
      assert.equal(await content.locator('[data-collapse-id]:not([data-flat])').count(), 0, tab)
      assert.equal(
        await content.locator('[data-testid^="collapse-"][aria-expanded]').count(),
        0,
        tab
      )
      seen.push(
        ...(await content
          .locator('[data-collapse-id]')
          .evaluateAll((els) => els.map((e) => e.getAttribute('data-collapse-id') ?? '')))
      )
      links.push(
        ...(await content
          .locator('[data-page-link]')
          .evaluateAll((els) => els.map((e) => e.getAttribute('data-page-link') ?? '')))
      )
    }
    for (const id of ['model', 'system-prompt', 'chat-persona', 'memory', 'memory-collections'])
      assert.ok(seen.includes(id), `seção ${id}`)
    for (const id of [
      'params',
      'request',
      'compaction',
      'list',
      'skills',
      'mcp',
      'extraction',
      'call'
    ])
      assert.ok(links.includes(id), `subpágina ${id}`)
    await closeChatConfig(page)
    return `${seen.length} seções abertas · ${links.length} subpáginas`
  })

  await step(
    'configurações do chat: subpáginas (resumo na linha, teclado, erro, link que leva à página)',
    async () => {
      await openChat('Planejamento do TCC')
      const dlg = await openChatConfig(page, 'model')
      const content = dlg.getByTestId('chat-config-content')
      const atRoot = (tab: string): Promise<void> =>
        dlg
          .locator(`[data-testid="chat-config-content"][data-tab="${tab}"]:not([data-path])`)
          .waitFor()
      // a página Modelo mostra o modelo com o raciocínio e o system prompt direto (sem abrir nada)
      await content.getByTestId('effort-levels').waitFor()
      await content.getByLabel('System prompt', { exact: true }).waitFor()
      // resumo do que difere do padrão na linha: ligar max_tokens → "N alterado(s) · … max_tokens 4.096"
      const before = await linkSummary(dlg, 'params')
      await openSubpages(dlg, ['params'])
      await content.getByRole('switch', { name: 'Enviar max_tokens' }).click()
      await dlg.getByTestId('page-back').click()
      await atRoot('model')
      assert.match(await linkSummary(dlg, 'params'), /alterados? · .*max_tokens 4\.096/)
      assert.equal(await linkSummaryEl(dlg, 'params').getAttribute('data-changed'), 'true')
      // teclado: Enter na linha abre a subpágina
      await dlg.getByTestId('page-link-params').focus()
      await page.keyboard.press('Enter')
      await dlg.locator('[data-page="params"]').waitFor()
      await content.getByRole('switch', { name: 'Enviar max_tokens' }).click()
      await dlg.getByTestId('page-back').click()
      await atRoot('model')
      assert.equal(await linkSummary(dlg, 'params'), before, 'max_tokens desligado → resumo volta')
      // JSON inválido no body extra: o erro aparece no cabeçalho da página
      await openSubpages(dlg, ['request'])
      const body = content.getByRole('textbox', { name: 'Body extra (JSON)' })
      await body.fill('{ "provider": ')
      const err = dlg.getByTestId('page-header-slot').getByTestId('collapse-error')
      await err.waitFor()
      assert.match(await err.innerText(), /JSON inválido|inválido/)
      await shot('00-colapso-json-invalido')
      await body.fill('')
      await err.waitFor({ state: 'detached' })
      // nada lembrado no localStorage (o antigo aberto/fechado das seções)
      assert.equal(
        await page.evaluate(() =>
          Object.keys(localStorage).some((k) => k.startsWith('clearchat.collapse.'))
        ),
        false,
        'nada lembrado'
      )
      // link que leva a uma página (Aprovações → "escolha um modelo" → Tools › Smart-Approve)
      await openChatConfig(page, 'tools/approvals')
      await content.getByTestId('smart-needs-model').click()
      await dlg
        .locator('[data-testid="chat-config-content"][data-tab="tools"][data-path="smart"]')
        .waitFor()
      await content.getByTestId('smart-approve-model').waitFor()
      await shot('00-colapso-tools')
      await closeChatConfig(page)
    }
  )

  await step('título no cabeçalho (renomear) e página Chat sem campo de título', async () => {
    await openChat('Planejamento do TCC')
    const dlg = await openChatConfig(page, 'chat')
    const content = dlg.getByTestId('chat-config-content')
    // a página Chat não tem o campo de título (o título é renomeado no cabeçalho do chat)
    assert.equal(await content.getByLabel('Título do chat').count(), 0)
    // raiz: caminho + "Ver arquivos" (o painel direito é só de arquivos) e as opções numa subpágina
    await content.getByTestId('chat-root').waitFor()
    await content.getByTestId('chat-root').getByRole('button', { name: 'Ver arquivos' }).waitFor()
    await openSubpages(dlg, ['root'])
    await content.getByRole('switch', { name: 'Confinar ferramentas à raiz' }).waitFor()
    await dlg.getByTestId('page-back').click()
    await shot('00-aba-chat')
    await closeChatConfig(page)
    // título: clique no cabeçalho → campo; Esc cancela, Enter salva
    const title = page.getByTestId('chat-title')
    await title.click()
    const input = page.getByRole('textbox', { name: 'Título do chat' })
    await input.fill('Rascunho descartado')
    await input.press('Escape')
    assert.equal(await title.innerText(), 'Planejamento do TCC')
    await title.click()
    await input.fill('TCC renomeado')
    await input.press('Enter')
    await page.getByTestId('chat-item').filter({ hasText: 'TCC renomeado' }).waitFor()
    assert.equal(await title.innerText(), 'TCC renomeado')
    await title.click()
    await input.fill('Planejamento do TCC')
    await input.press('Enter')
    await page.getByTestId('chat-item').filter({ hasText: 'Planejamento do TCC' }).waitFor()
  })

  await step('Memória (configurações do chat): herança da persona', async () => {
    const dlg = await openChatConfig(page, 'memory')
    const p = dlg.getByTestId('memory-panel')
    await p.waitFor()
    // (os resumos das seções recolhidas sumiram: a página Memória mostra a memória e as coleções)
    await p.locator('[data-collapse-id="memory-collections"]').waitFor()
    assert.equal(
      await p
        .getByTestId('memory-col-col-tcc')
        .getByTestId('memory-badge')
        .getAttribute('data-badge'),
      'added'
    )
    assert.equal(
      await p
        .getByTestId('memory-col-col-topics')
        .getByTestId('memory-badge')
        .getAttribute('data-badge'),
      'persona-off'
    )
    assert.equal(
      await p
        .getByTestId('memory-col-col-profile')
        .getByTestId('memory-badge')
        .getAttribute('data-badge'),
      'persona'
    )
    assert.ok(
      await p.getByTestId('memory-col-col-tcc').getByTestId('memory-write-mark').isVisible()
    )
    assert.match(await p.getByTestId('memory-persona-line').innerText(), /Ajustada neste chat/)
    assert.equal(await p.getByTestId('memory-status').getAttribute('data-active'), 'true')
    // não há memória "do chat": nem toggle, nem seção, nem link
    assert.equal(await p.getByRole('switch', { name: 'Memória do chat' }).count(), 0)
    assert.equal(await p.getByTestId('chat-memory-link').count(), 0)
    assert.doesNotMatch(await p.innerText(), /Memória do chat|Este chat/)
    await shot('03-painel-memoria')
    // índice da sessão: subpágina
    await openSubpages(dlg, ['index'])
    await dlg
      .getByTestId('memory-snapshot')
      .getByText(/congelado desde/)
      .waitFor({ timeout: 5000 })
    await dlg.getByTestId('page-back').click()
    await dlg
      .locator('[data-testid="chat-config-content"][data-tab="memory"]:not([data-path])')
      .waitFor()
  })

  await step('Memória: ligar coleção, escrita, toggles', async () => {
    const dlg = await openChatConfig(page, 'memory')
    const p = dlg.getByTestId('memory-panel')
    await p.getByTestId('memory-col-col-clearchat').click()
    assert.equal(
      await p.getByTestId('memory-col-col-clearchat').getAttribute('data-checked'),
      'true'
    )
    assert.equal(
      await p
        .getByTestId('memory-col-col-clearchat')
        .getByTestId('memory-badge')
        .getAttribute('data-badge'),
      'added'
    )
    // escrita de Áreas → ClearChat
    await p.getByRole('button', { name: 'Coleção de escrita: Áreas' }).click()
    await page
      .locator('[role="dialog"], body')
      .getByRole('button', { name: /ClearChat/ })
      .last()
      .click()
    await p.getByTestId('memory-col-col-clearchat').getByTestId('memory-write-mark').waitFor()
    assert.equal(
      await p.getByTestId('memory-col-col-tcc').getByTestId('memory-write-mark').count(),
      0
    )
    // desligar a coleção de escrita limpa a escrita da categoria
    await p.getByTestId('memory-col-col-clearchat').click()
    assert.match(
      await p.getByRole('button', { name: 'Coleção de escrita: Áreas' }).innerText(),
      /Nenhuma/
    )
    // de volta: TCC como escrita
    await p.getByRole('button', { name: 'Coleção de escrita: Áreas' }).click()
    await page
      .getByRole('button', { name: /Projeto TCC/ })
      .last()
      .click()
    // categoria Tópicos: desligar some com as coleções
    await p.getByRole('switch', { name: 'Categoria Tópicos' }).click()
    assert.equal(await p.getByTestId('memory-col-col-topics').count(), 0)
    await p.getByRole('switch', { name: 'Categoria Tópicos' }).click()
    // toggles (a seção Subagentes fica na própria página Memória)
    await p.getByRole('switch', { name: 'Memória nos subagentes (só busca/leitura)' }).click()
    assert.equal(
      await p
        .getByRole('switch', { name: 'Memória nos subagentes (só busca/leitura)' })
        .getAttribute('aria-checked'),
      'true'
    )
    await shot('04-painel-escrita')
  })

  await step('Memória: (i) com o índice exato', async () => {
    const dlg = await openChatConfig(page, 'memory')
    await page.waitForTimeout(700) // preview depois do flush da config
    // a seção Memória não tem título na página: o (i) fica no cabeçalho da página
    const info = await infoText(
      dlg
        .getByTestId('page-header-slot')
        .getByRole('button', { name: 'O que é enviado para a API', exact: true })
    )
    assert.match(info, /Índice exato/)
    assert.match(info, /Projeto TCC \[escrita\]/)
    assert.match(info, /memory_search/)
    assert.match(info, /Instruções/)
    await shot('05-painel-preview')
    await page.mouse.move(10, 10)
  })

  await step('Memória › Extração: extrair agora', async () => {
    const dlg = await openChatConfig(page, 'memory/extraction')
    const p = dlg.getByTestId('memory-panel')
    const before = await page.getByTestId('memory-extraction-card').count()
    const btn = p.getByTestId('memory-extract-now')
    await btn.scrollIntoViewIfNeeded()
    await btn.click()
    await p.getByText('Extraindo memórias…').waitFor()
    await shot('06-extraindo')
    await page.getByText(/Extração de memórias: 1 criada, 1 atualizada/).waitFor({ timeout: 8000 })
    await page.waitForFunction(
      (n) => document.querySelectorAll('[data-testid="memory-extraction-card"]').length > n,
      before
    )
    await shot('07-extraido')
    await dlg.getByTestId('page-back').click()
  })

  await step('Memória: desligada → nada vai para a API', async () => {
    const dlg = await openChatConfig(page, 'memory')
    const p = dlg.getByTestId('memory-panel')
    await p.getByRole('switch', { name: 'Memória neste chat' }).click()
    assert.equal(await p.getByTestId('memory-status').getAttribute('data-active'), 'false')
    assert.match(await p.getByTestId('memory-status').innerText(), /Nada de memória vai para a API/)
    await page.waitForTimeout(700)
    const info = await infoText(
      dlg
        .getByTestId('page-header-slot')
        .getByRole('button', { name: 'O que é enviado para a API', exact: true })
    )
    assert.match(info, /Nada de memória vai para a API/)
    await page.mouse.move(10, 10)
    await shot('08-painel-desligada')
    // "Extrair agora" (subpágina Extração) fica desabilitado
    await openSubpages(dlg, ['extraction'])
    assert.ok(await p.getByTestId('memory-extract-now').isDisabled())
    await dlg.getByTestId('page-back').click()
    await p.getByRole('switch', { name: 'Memória neste chat' }).click()
    assert.equal(await p.getByTestId('memory-status').getAttribute('data-active'), 'true')
  })

  await step('Tools › Subagentes: indicador de memória para subagentes', async () => {
    const dlg = await openChatConfig(page, 'tools/subagents')
    const line = dlg.getByTestId('subagent-memory')
    await line.scrollIntoViewIfNeeded()
    assert.match(await line.innerText(), /Memória para subagentes: ligada/)
    await shot('09-tools-subagentes')
    await line.getByRole('button', { name: /Memória/ }).click()
    // o link leva à página Memória (onde fica a seção Subagentes)
    await dlg.locator('[data-testid="chat-config-content"][data-tab="memory"]').waitFor()
    await dlg.getByTestId('memory-panel').waitFor()
    await dlg.locator('[data-collapse-id="memory-subagents"]').waitFor()
  })

  await step(
    'Tools › Skills: resumo na linha; o link dos subagentes leva aos ajustes',
    async () => {
      const dlg = await openChatConfig(page, 'tools')
      const content = dlg.getByTestId('chat-config-content')
      // (era a seção recolhível "Skills" com resumo: agora a linha da página Tools)
      assert.equal(
        await content.getByTestId('skills-panel').count(),
        0,
        'na página Tools, só a linha'
      )
      assert.match(await linkSummary(dlg, 'skills'), /^(desligadas|ligadas · .+)$/)
      await elementShot(
        page,
        dlg.getByTestId('page-link-skills').locator('xpath=..'),
        join(SHOTS, '09b-skills-fechada.png')
      )
      // teclado: Enter na linha abre a página
      await dlg.getByTestId('page-link-skills').focus()
      await page.keyboard.press('Enter')
      await content.getByTestId('skills-panel').waitFor()
      await dlg.getByTestId('page-back').click()
      await content.getByTestId('skills-panel').waitFor({ state: 'detached' })
      // o link "Skills" dos subagentes leva a "Ajustes das skills"
      await openSubpages(dlg, ['subagents'])
      await content
        .getByTestId('subagent-skills')
        .getByRole('button', { name: /Skills/ })
        .click()
      await dlg
        .locator(
          '[data-testid="chat-config-content"][data-tab="tools"][data-path="skills/settings"]'
        )
        .waitFor()
      await content.getByRole('switch', { name: 'Skills nos subagentes' }).waitFor()
      await closeChatConfig(page)
    }
  )

  await step('painel direito só de arquivos; configurações do chat com as 6 partes', async () => {
    // (era "painel: abas só com ícone" — as abas saíram do painel: Modelo/Chat/Tools/Memória/Voz
    // são a barra lateral do modal, com rótulo)
    await openChat('Planejamento do TCC')
    if (
      !(await panel()
        .isVisible()
        .catch(() => false))
    )
      await page.getByRole('button', { name: 'Abrir painel' }).click()
    const p = panel()
    assert.equal(await p.getByRole('tab').count(), 0, 'sem abas')
    assert.equal(await p.getByTestId('panel-title').innerText(), 'Arquivos')
    await p.getByRole('button', { name: 'Ver request' }).waitFor()
    await p.getByRole('button', { name: 'Configurações do chat' }).waitFor()
    await elementShot(
      page,
      p.getByTestId('panel-title').locator('..'),
      join(SHOTS, '09c-abas-idle.png')
    )
    const dlg = await openChatConfig(page, 'memory')
    const nav = dlg.getByTestId('config-nav')
    for (const name of ['Geral', 'Modelo', 'Chat', 'Tools', 'Memória', 'Voz']) {
      const b = nav.getByRole('button', { name, exact: true })
      assert.equal(await b.count(), 1, name)
      assert.ok((await b.boundingBox())!.width > 40, `rótulo de ${name} à vista`)
    }
    const current = (): Promise<string[]> =>
      nav
        .locator('[aria-current="page"]')
        .evaluateAll((els) => els.map((e) => (e.textContent ?? '').trim()))
    assert.deepEqual(await current(), ['Memória'])
    await nav.getByRole('button', { name: 'Tools', exact: true }).click()
    assert.deepEqual(await current(), ['Tools'])
    await elementShot(page, nav, join(SHOTS, '09d-abas-hover.png'))
    await closeChatConfig(page)
  })

  await step('Geral: "Propriedades" abre aqui — título, informações e apagar', async () => {
    const item = page.getByTestId('chat-item').filter({ hasText: 'Script de backup com rsync' })
    await item.click({ button: 'right' })
    await page.getByTestId('chat-menu-properties').click()
    const dlg = page.getByTestId('chat-config-modal')
    const general = dlg.locator('[data-testid="chat-config-content"][data-tab="general"]')
    await general.getByTestId('chat-general').waitFor()
    assert.match(await general.getByTestId('page-title').innerText(), /Geral/)
    const info = await general.getByTestId('chat-general').innerText()
    for (const label of ['Persona', 'Modelo', 'Pasta raiz', 'Criado em', 'Última atividade', 'ID'])
      assert.match(info, new RegExp(label), label)
    // título: Enter salva (a lista acompanha); vazio volta ao atual
    const input = general.getByTestId('chat-general-title')
    assert.equal(await input.inputValue(), 'Script de backup com rsync')
    await input.fill('Backup renomeado')
    await input.press('Enter')
    await page.getByTestId('chat-item').filter({ hasText: 'Backup renomeado' }).waitFor()
    await input.fill('   ')
    await input.press('Enter')
    assert.equal(await input.inputValue(), 'Backup renomeado')
    // a seta da linha leva à página onde aquilo muda
    await general.getByRole('button', { name: 'Trocar o modelo' }).click()
    await dlg.locator('[data-testid="chat-config-content"][data-tab="model"]').waitFor()
    await dlg.getByTestId('config-nav').getByRole('button', { name: 'Geral', exact: true }).click()
    await general.getByTestId('chat-general').waitFor()
    // apagar: confirmação no lugar; Cancelar volta; confirmar apaga e o modal fecha sozinho
    await general.getByTestId('chat-general-delete').click()
    await general.getByRole('button', { name: 'Cancelar' }).click()
    await general.getByTestId('chat-general-delete').click()
    await shot('09e-geral-apagar')
    await general.getByTestId('chat-general-delete-confirm').click()
    await dlg.waitFor({ state: 'hidden' })
    await page
      .getByTestId('chat-item')
      .filter({ hasText: 'Backup renomeado' })
      .waitFor({ state: 'detached' })
  })

  await step(
    'painel: largura pelo divisor (arrastar, teclado, duplo clique, lembrada)',
    async () => {
      await page.evaluate(() => localStorage.removeItem('clearchat.files.width'))
      await page.reload()
      await page.waitForLoadState('domcontentloaded')
      await openChat('Planejamento do TCC')
      if (
        !(await panel()
          .isVisible()
          .catch(() => false))
      )
        await page.getByRole('button', { name: 'Abrir painel' }).click()
      const p = panel()
      const split = p.getByTestId('panel-splitter')
      const width = async (): Promise<number> => Math.round((await p.boundingBox())!.width)
      assert.equal(await width(), 248, 'padrão = largura da barra de chats')
      assert.equal(await split.getAttribute('aria-label'), 'Redimensionar painel lateral')
      assert.equal(await split.getAttribute('aria-valuenow'), '248')
      // arrastar para a esquerda alarga
      const box = (await split.boundingBox())!
      await page.mouse.move(box.x + box.width / 2, box.y + 200)
      await page.mouse.down()
      await page.mouse.move(box.x + box.width / 2 - 60, box.y + 200, { steps: 4 })
      await page.mouse.move(box.x + box.width / 2 - 116, box.y + 200, { steps: 4 })
      await page.mouse.up()
      assert.equal(await width(), 364)
      assert.equal(await page.evaluate(() => localStorage.getItem('clearchat.files.width')), '364')
      await shot('09e-painel-largo')
      // teclado: → estreita 16 (Shift 64), End = mínimo, Home = máximo (o chat mantém 380 px)
      await split.focus()
      await page.keyboard.press('ArrowRight')
      assert.equal(await width(), 348)
      await page.keyboard.press('Shift+ArrowLeft')
      assert.equal(await width(), 412)
      await page.keyboard.press('End')
      assert.equal(await width(), 220)
      await page.keyboard.press('Home')
      const max = Number(await split.getAttribute('aria-valuemax'))
      const row = await page.evaluate(() => {
        const aside = document.querySelector('[data-testid="right-panel"]')!
        return aside.parentElement!.getBoundingClientRect().width
      })
      assert.equal(max, Math.min(720, Math.floor(row - 380)))
      assert.equal(await width(), max)
      // lembrada após recarregar
      await page.keyboard.press('End')
      await page.keyboard.press('Shift+ArrowLeft')
      await page.reload()
      await page.waitForLoadState('domcontentloaded')
      await openChat('Planejamento do TCC')
      if (
        !(await panel()
          .isVisible()
          .catch(() => false))
      )
        await page.getByRole('button', { name: 'Abrir painel' }).click()
      assert.equal(await width(), 284)
      assert.equal(await page.evaluate(() => localStorage.getItem('clearchat.files.width')), '284')
      // duplo clique volta ao padrão
      await split.focus()
      await page.keyboard.press('Shift+ArrowLeft')
      assert.equal(await width(), 348)
      await split.dblclick()
      assert.equal(await width(), 248)
    }
  )

  await step('ajuda (?) das opções: descrição no tooltip, não na página', async () => {
    await openChat('Planejamento do TCC')
    const dlg = await openChatConfig(page, 'tools/smart/advanced')
    const sec = dlg.locator('[data-collapse-id="smart-advanced"]')
    await sec.waitFor()
    // a descrição do toggle não fica à vista
    assert.equal(await sec.getByText(/Desligado \(padrão\): o juiz só aprova/).count(), 0)
    const help = sec.getByRole('button', { name: 'Ajuda: O juiz pode negar', exact: true })
    const text = await infoText(help)
    assert.match(text, /Desligado \(padrão\): o juiz só aprova ou pergunta a você/)
    assert.match(text, /Ligado: a chamada negada não roda/)
    assert.doesNotMatch(text, /Enviado à API/)
    // "Desligado…" e "Ligado…" em parágrafos separados
    const tip = page.getByTestId('help-tip-content').last()
    assert.equal(await tip.locator('p').count(), 2)
    await page.mouse.move(2, 2, { steps: 8 })
    await tip.waitFor({ state: 'detached', timeout: 2000 }).catch(async () => {
      await page.keyboard.press('Escape')
      await tip.waitFor({ state: 'detached' })
    })
    // teclado: focar o (?) abre o tooltip; Esc fecha só o tooltip (o modal fica)
    await help.focus()
    await page.getByTestId('help-tip-content').last().waitFor()
    await page.keyboard.press('Escape')
    await page.getByTestId('help-tip-content').last().waitFor({ state: 'detached' })
    assert.ok(await dlg.isVisible(), 'o Esc do tooltip fechou o modal')
    // (?) da seção e o </> do ApiInfo (ícone de código) no cabeçalho da página Smart-Approve
    await dlg.getByTestId('page-crumb').filter({ hasText: 'Smart-Approve' }).click()
    await dlg.locator('[data-testid="chat-config-content"][data-path="smart"]').waitFor()
    const head = dlg.getByTestId('page-header-slot')
    assert.ok(
      await head.getByRole('button', { name: 'Ajuda: Smart-Approve', exact: true }).isVisible()
    )
    assert.equal(
      await head
        .getByRole('button', { name: 'O que é enviado para a API', exact: true })
        .first()
        .locator('svg[data-icon="api"]')
        .count(),
      1
    )
    await shot('09b-ajuda-tooltip')
    await closeChatConfig(page)
  })

  await step('Configurações → Memórias: visão geral', async () => {
    await openSettingsMemory()
    const s = settings()
    assert.match(await s.getByTestId('memory-settings-cat-areas').innerText(), /Projeto TCC/)
    // sem a área "Memórias de chats": só as coleções das cinco categorias
    assert.equal(await s.getByTestId('memory-chat-groups').count(), 0)
    assert.doesNotMatch(
      await s.getByTestId('memory-settings').innerText(),
      /Memórias de chats|Este chat/
    )
    await shot('10-config-memorias')
  })

  await step('Configurações: criar coleções em duas categorias', async () => {
    const s = settings()
    for (const [cat, name, desc] of [
      ['areas', 'Viagem ao Japão', 'Roteiro, reservas e orçamento'],
      ['people', 'Trabalho', 'Colegas da Lumen']
    ]) {
      await s
        .getByTestId(`memory-settings-cat-${cat}`)
        .getByRole('button', { name: 'Nova coleção' })
        .click()
      const form = s.getByTestId('memory-collection-form')
      await form.getByLabel('Nome da coleção').fill(name)
      await form.getByLabel('Descrição da coleção').fill(desc)
      await form.getByRole('button', { name: 'Criar coleção' }).click()
      await s.getByTestId(`memory-settings-cat-${cat}`).getByText(name).waitFor()
    }
    // renomear
    const row = s
      .getByTestId('memory-settings-cat-people')
      .locator('[data-testid^="memory-collection-"]', { hasText: 'Trabalho' })
    await row.hover()
    await row.getByRole('button', { name: 'Editar Trabalho' }).click()
    await s
      .getByTestId('memory-collection-form')
      .getByLabel('Nome da coleção')
      .fill('Trabalho (Lumen)')
    await s.getByTestId('memory-collection-form').getByRole('button', { name: 'Salvar' }).click()
    await s.getByText('Trabalho (Lumen)').waitFor()
    await shot('11-config-colecoes-criadas')
  })

  await step('Configurações: criar, editar, fixar e apagar memória', async () => {
    const s = settings()
    await s.getByText('Viagem ao Japão').click()
    await s.getByTestId('memory-collection-view').waitFor()
    await s.getByRole('button', { name: 'Nova memória' }).click()
    const f = s.getByTestId('memory-new-form')
    await f.getByLabel('Título da memória').fill('Roteiro de Tóquio')
    await f.getByLabel('Resumo da memória').fill('5 dias em Tóquio em abril')
    assert.match(await f.getByTestId('memory-counter').first().innerText(), /17\/80/)
    await f.getByRole('button', { name: 'Criar memória' }).click()
    const d = s.getByTestId('memory-detail')
    await d.waitFor()
    // detalhes: adicionar 3, reordenar, editar, remover
    for (const fact of [
      'Hotel em Shinjuku',
      'JR Pass de 7 dias',
      'Visitar o [[marcos-orientador]]?'
    ]) {
      await d.getByLabel('Novo detalhe').fill(fact)
      await d.getByLabel('Novo detalhe').press('Enter')
      await d
        .getByTestId('memory-facts')
        .getByText(fact.replace(/\[\[.*\]\]\?/, '').trim())
        .first()
        .waitFor()
    }
    assert.match(await d.getByTestId('memory-facts-count').innerText(), /3\/15/)
    // link [[slug]] vira link para a memória
    assert.match(await d.getByTestId('memory-link').innerText(), /Marcos \(orientador\)/)
    const items = d.getByTestId('memory-facts').locator('li')
    await items.nth(1).hover()
    await items.nth(1).getByRole('button', { name: 'Subir' }).click()
    await page.waitForTimeout(200)
    assert.match(await items.nth(0).innerText(), /JR Pass/)
    await items.nth(2).hover()
    await items.nth(2).getByRole('button', { name: 'Remover' }).click()
    await page.waitForTimeout(200)
    assert.equal(await items.count(), 2)
    // editar o resumo inline (limite)
    await d.getByRole('button', { name: 'Editar resumo' }).click()
    const sum = d.getByLabel('resumo')
    await sum.fill('x'.repeat(170))
    assert.match(await d.getByTestId('memory-counter').first().innerText(), /170\/160/)
    await sum.fill('5 dias em Tóquio e 3 em Kyoto, em abril')
    await sum.press('Enter')
    await d.getByText('5 dias em Tóquio e 3 em Kyoto, em abril').waitFor()
    // fixar
    await d.getByRole('switch', { name: 'Sempre carregar' }).click()
    await page.waitForTimeout(200)
    assert.equal(
      await d.getByRole('switch', { name: 'Sempre carregar' }).getAttribute('aria-checked'),
      'true'
    )
    assert.match(await d.getByTestId('memory-updated').innerText(), /por você/)
    await shot('12-config-memoria-detalhe')
    // apagar
    await d.getByRole('button', { name: 'Apagar', exact: true }).click()
    await d.getByRole('button', { name: 'Apagar memória?' }).click()
    await s.getByTestId('memory-collection-view').waitFor()
    await s.getByText('Nenhuma memória nesta coleção.').waitFor()
  })

  await step('Configurações: lista da coleção, links e substituições', async () => {
    const s = settings()
    await s.getByTestId('page-back').click()
    await s.getByTestId('memory-settings-cat-areas').getByText('Projeto TCC').click()
    await s.getByTestId('memory-collection-view').waitFor()
    await shot('13-config-colecao')
    await s.getByTestId('memory-row-m-prazo').click()
    const d = s.getByTestId('memory-detail')
    assert.match(
      await d.getByTestId('memory-supersedes').innerText(),
      /Substitui: Prazos do semestre/
    )
    await d.getByTestId('memory-supersedes').getByRole('button').click()
    assert.match(
      await s.getByTestId('memory-detail').getByTestId('memory-superseded-by').innerText(),
      /Substituída por: Prazo de entrega/
    )
    await shot('14-config-substituida')
    // busca global
    await s.getByTestId('page-back').click()
    await s.getByTestId('page-back').click()
    await s.getByLabel('Buscar em todas as memórias').fill('orientador')
    await s.getByTestId('memory-search-results').waitFor()
    assert.match(await s.getByTestId('memory-search-results').innerText(), /Marcos/)
    await s.getByLabel('Buscar em todas as memórias').fill('')
    // o que o modelo gravou no chat fica na coleção de escrita da categoria (Pessoas → Padrão)
    await s.getByTestId('memory-collection-col-people').getByRole('button').first().click()
    assert.match(await s.getByTestId('memory-collection-view').innerText(), /Banca: Profa. Helena/)
    await closeSettings()
  })

  await step('chip da tool abre a memória nas Configurações', async () => {
    await page
      .getByTestId('memory-changes')
      .locator('button', { hasText: 'Banca: Profa. Helena' })
      .first()
      .click()
    await settings().getByTestId('memory-detail').waitFor()
    assert.match(await settings().getByTestId('memory-detail').innerText(), /Banca: Profa. Helena/)
    await closeSettings()
  })

  await step('editor de personas: seção de memória', async () => {
    const dlg = await openSettings(page, 'Personas')
    const row = dlg.getByTestId('preset-row').filter({ hasText: 'Assistente pessoal' })
    await row.getByTestId('preset-open').click()
    const ed = dlg.getByTestId('preset-editor')
    await ed.waitFor()
    // o editor reaproveita as páginas do chat: nada recolhível também
    for (const id of ['model', 'chat', 'tools', 'voice', 'memory']) {
      await openSubpages(dlg, [id])
      await dlg.locator(`[data-page$="${id}"]`).waitFor()
      assert.equal(await dlg.locator('[data-collapse-id]:not([data-flat])').count(), 0, id)
      if (id === 'memory') break
      await dlg.getByTestId('page-back').click()
      await ed.waitFor()
    }
    const sec = dlg.getByTestId('preset-memory')
    await sec.waitFor()
    await sec.locator('[data-collapse-id="memory-collections"]').waitFor()
    assert.equal(
      await sec.getByTestId('memory-col-col-profile').getAttribute('data-checked'),
      'true'
    )
    assert.equal(await sec.getByRole('switch', { name: 'Memória do chat' }).count(), 0)
    // sem o índice da sessão (só no chat) e sem "Extrair agora"
    assert.equal(await dlg.getByTestId('page-link-index').count(), 0)
    assert.equal(await sec.getByText('Atualizar memória').count(), 0)
    await shot('15-persona-memoria')
    await openSubpages(dlg, ['extraction'])
    await dlg
      .getByTestId('preset-memory')
      .locator('[data-collapse-id="memory-extraction"]')
      .waitFor()
    assert.equal(await dlg.getByTestId('memory-extract-now').count(), 0)
    await closeSettings()
  })

  await step('900x600', async () => {
    await setSize(900, 600)
    await openChat('Planejamento do TCC')
    // (era a aba Memória do painel: agora as configurações do chat › Memória)
    await openChatConfig(page, 'memory')
    await shot('16-900-painel')
    await closeChatConfig(page)
    await openSettingsMemory()
    await shot('17-900-config')
    await settings().getByTestId('memory-settings-cat-areas').getByText('Projeto TCC').click()
    await settings().getByTestId('memory-row-m-orientacao').click()
    await shot('18-900-detalhe')
    await closeSettings()
  })

  await app.close()
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} ok · shots em ${SHOTS}`)
  writeFileSync(join(BASE, 'report.json'), JSON.stringify(results, null, 2))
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
