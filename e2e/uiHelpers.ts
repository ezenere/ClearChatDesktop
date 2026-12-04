// Helpers compartilhados pelos specs de UI (Playwright + Electron): screenshot de elemento e ModelPicker.
import type { Locator, Page } from 'playwright'

/**
 * Screenshot de um elemento recortado da janela, sem nunca redimensionar a viewport.
 *
 * `locator.screenshot()` de um elemento mais alto/largo que a janela usa `captureBeyondViewport`:
 * o Chromium redimensiona a viewport por alguns ms (no Electron passa até por 1×1) e o
 * `(max-width: 1179px)` do App vira "janela estreita" — o que recolhe o painel direito no meio do
 * passo (o próximo clique/fill no painel estoura o timeout). Aqui o elemento é rolado para a vista
 * e só a parte visível dele entra na imagem (`page.screenshot` com `clip` nunca mexe na viewport).
 */
export async function elementShot(page: Page, loc: Locator, path: string): Promise<void> {
  await loc.scrollIntoViewIfNeeded()
  const box = await loc.boundingBox()
  if (!box) throw new Error(`screenshot: elemento invisível (${path})`)
  const vp = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }))
  const x = Math.max(0, box.x)
  const y = Math.max(0, box.y)
  const width = Math.min(vp.w, box.x + box.width) - x
  const height = Math.min(vp.h, box.y + box.height) - y
  if (width <= 0 || height <= 0) throw new Error(`screenshot: elemento fora da janela (${path})`)
  await page.screenshot({ path, clip: { x, y, width, height } })
}

/**
 * Abre o ModelPicker (`combobox`) e escolhe o modelo `id`. Espera a busca abrir e ganhar o foco
 * antes de digitar e confere o valor digitado (sob carga, um fill antes do foco/abertura se perdia
 * ou caía no campo errado).
 */
export async function pickModel(
  page: Page,
  combobox: Locator,
  id: string,
  opts: { provider?: string } = {}
): Promise<void> {
  if ((await combobox.getAttribute('aria-expanded')) !== 'true') await combobox.click()
  const search = page.getByRole('textbox', { name: 'Buscar modelo' })
  await search.waitFor({ state: 'visible', timeout: 10_000 })
  // openList foca a busca num requestAnimationFrame: digitar antes disso perde o foco no meio
  await page.waitForFunction(
    () => document.activeElement?.getAttribute('aria-label') === 'Buscar modelo',
    undefined,
    { timeout: 5000 }
  )
  for (let i = 0; ; i++) {
    await search.fill(id)
    const v = await search.inputValue()
    if (v === id) break
    if (i >= 2) throw new Error(`busca de modelo: digitado "${id}", ficou "${v}"`)
  }
  const listbox = page.getByRole('listbox', { name: 'Modelos' })
  const sel = `[role=option]${opts.provider ? `[data-provider="${opts.provider}"]` : ''}[data-model="${id}"]`
  const opt = listbox.locator(sel).first()
  await opt.waitFor({ timeout: 15_000 })
  await opt.click()
  await listbox.waitFor({ state: 'detached', timeout: 5000 })
}

// ---------------- páginas aninhadas (2026-12-04) ----------------
// Configurações e configurações do chat são árvores de páginas: barra lateral (aba) + linhas
// `page-link-<id>` que abrem subpáginas; o caminho aparece em `page-title` e "← Pai" é `page-back`.
// Os ids das páginas: src/renderer/src/lib/settingsPages.ts (Configurações) e lib/configPages.ts
// (chat e persona).

/** Rótulos da barra lateral das configurações do chat (1º segmento do caminho). */
export const CONFIG_TAB_LABEL: Record<string, string> = {
  general: 'Geral',
  model: 'Modelo',
  chat: 'Chat',
  tools: 'Tools',
  memory: 'Memória',
  voice: 'Voz'
}

/** O modal das configurações do chat (aberto). */
export const chatConfigDialog = (page: Page): Locator => page.getByTestId('chat-config-modal')

/** O modal de Configurações (aberto). */
export const settingsDialog = (page: Page): Locator => page.getByTestId('settings-modal')

/** Abre as subpáginas `segs` (linhas `page-link-<id>`) a partir da página atual do modal. */
export async function openSubpages(scope: Locator, segs: readonly string[]): Promise<void> {
  for (const seg of segs) {
    const link = scope.getByTestId(`page-link-${seg}`)
    await link.waitFor({ timeout: 10_000 })
    await link.click()
    await scope.locator(`[data-page$="${seg}"]`).first().waitFor({ timeout: 10_000 })
  }
}

/**
 * Abre as configurações do chat ABERTO na página `path` (`'tools/smart/advanced'`): o ⚙ do painel
 * de arquivos (abre o painel se estiver fechado), a parte na barra lateral e as linhas.
 */
export async function openChatConfig(page: Page, path = 'model'): Promise<Locator> {
  const dlg = chatConfigDialog(page)
  if (!(await dlg.isVisible())) {
    const gear = page.getByTestId('open-chat-config')
    if (!(await gear.isVisible())) await page.getByRole('button', { name: 'Abrir painel' }).click()
    await gear.click()
    await dlg.waitFor({ timeout: 10_000 })
  }
  const [tab, ...rest] = path.split('/').filter(Boolean)
  await dlg
    .getByTestId('config-nav')
    .getByRole('button', { name: CONFIG_TAB_LABEL[tab ?? 'model'], exact: true })
    .click()
  await dlg.locator(`[data-testid="chat-config-content"][data-tab="${tab ?? 'model'}"]`).waitFor()
  await openSubpages(dlg, rest)
  return dlg
}

/** Fecha o modal das configurações do chat. */
export async function closeChatConfig(page: Page): Promise<void> {
  const dlg = chatConfigDialog(page)
  if (!(await dlg.isVisible())) return
  await dlg.getByRole('button', { name: 'Fechar', exact: true }).click()
  await dlg.waitFor({ state: 'detached', timeout: 5000 })
}

/**
 * Abre Configurações (botão da barra esquerda) na aba `label` (rótulo da barra lateral, exato) e
 * nas subpáginas `segs`.
 */
export async function openSettings(
  page: Page,
  label: string,
  segs: readonly string[] = []
): Promise<Locator> {
  const dlg = settingsDialog(page)
  if (!(await dlg.isVisible())) {
    await page.getByRole('button', { name: 'Configurações', exact: true }).click()
    await dlg.waitFor({ timeout: 10_000 })
  }
  await dlg.getByTestId('settings-nav').getByRole('button', { name: label, exact: true }).click()
  await openSubpages(dlg, segs)
  return dlg
}
