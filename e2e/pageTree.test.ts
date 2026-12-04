// Páginas aninhadas (2026-12-04): o formato puro (`lib/pageTree.ts`), a busca que acha subpáginas nas
// Configurações (`lib/settingsNav.ts` + `lib/settingsPages.ts`) e a árvore das configurações do chat
// e da persona (`lib/configPages.ts`). Sem DOM, sem Electron. Rodar: npm run test:unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  findShape,
  flattenShape,
  navHit,
  searchShapes,
  splitPath,
  type PageShape
} from '../src/renderer/src/lib/pageTree.ts'
import { filterSettingsNav, settingsTabShape } from '../src/renderer/src/lib/settingsNav.ts'
import { SETTINGS_PAGES } from '../src/renderer/src/lib/settingsPages.ts'
import {
  CONFIG_PAGES,
  CONFIG_ROOT,
  CONFIG_TABS,
  filterConfigNav,
  SECTION_PAGE
} from '../src/renderer/src/lib/configPages.ts'

const TREE: PageShape = {
  id: 'approvals',
  title: 'Aprovações',
  keywords: ['terminal'],
  children: [
    { id: 'smart', title: 'Smart-Approve', keywords: ['juiz'] },
    {
      id: 'lists',
      title: 'Listas',
      keywords: ['whitelist'],
      children: [
        { id: 'commands', title: 'Comandos', keywords: ['shell'] },
        { id: 'pages', title: 'Páginas', keywords: ['urls'] }
      ]
    }
  ]
}

test('caminhos: split, find e flatten (pré-ordem, sem a raiz)', () => {
  assert.deepEqual(splitPath('lists/commands/'), ['lists', 'commands'])
  assert.deepEqual(splitPath(''), [])
  assert.equal(findShape(TREE, ['lists', 'pages'])?.title, 'Páginas')
  assert.equal(findShape(TREE, [])?.id, 'approvals')
  assert.equal(findShape(TREE, ['lists', 'nada']), null)
  assert.deepEqual(
    flattenShape(TREE).map((e) => e.path.join('/')),
    ['smart', 'lists', 'lists/commands', 'lists/pages']
  )
  assert.deepEqual(flattenShape(TREE)[2].trail, ['Listas', 'Comandos'])
})

test('busca: título > palavra-chave; ancestral completa os termos; empate → mais rasa', () => {
  // título da subpágina
  assert.deepEqual(searchShapes(TREE, 'comandos')[0].path, ['lists', 'commands'])
  // palavra-chave igual (score 3) com a palavra que casou
  const shell = searchShapes(TREE, 'shell')[0]
  assert.deepEqual([shell.path, shell.score, shell.keyword], [['lists', 'commands'], 3, 'shell'])
  // "listas comandos": "listas" vem do ancestral, "comandos" da própria página
  assert.deepEqual(searchShapes(TREE, 'listas comandos')[0].path, ['lists', 'commands'])
  // sem acento/caixa
  assert.deepEqual(searchShapes(TREE, 'PAGINAS')[0].path, ['lists', 'pages'])
  // nada casa na própria página → não entra (só o ancestral não basta)
  assert.deepEqual(
    searchShapes(TREE, 'listas').map((m) => m.path.join('/')),
    ['lists']
  )
  assert.deepEqual(searchShapes(TREE, '   '), [])
  // rótulo da linha da barra: "Listas › Comandos · shell"
  assert.deepEqual(navHit(TREE, 'shell'), {
    score: 3,
    keyword: 'Listas › Comandos · shell',
    sub: { path: ['lists', 'commands'], label: 'Listas › Comandos' }
  })
  assert.equal(navHit(TREE, 'xyzzy'), null)
})

test('Configurações: a busca acha subpáginas e o destino abre o caminho', () => {
  const r = filterSettingsNav('whitelist')
  assert.equal(r.best?.id, 'approvals')
  assert.equal(r.bestSub?.target, 'approvals/lists')
  assert.equal(filterSettingsNav('tavily').bestSub?.target, 'web/tavily')
  assert.equal(filterSettingsNav('preâmbulos').bestSub?.target, 'audio/call/fillers')
  // aba sem subpágina que case: abre a raiz
  assert.equal(filterSettingsNav('microfone').bestSub, null)
  // ids únicos entre irmãos em todas as abas
  for (const [tab, pages] of Object.entries(SETTINGS_PAGES)) {
    const walk = (list: readonly PageShape[], at: string): void => {
      const ids = list.map((p) => p.id)
      assert.equal(new Set(ids).size, ids.length, `${tab}${at}: ids repetidos`)
      for (const p of list) walk(p.children ?? [], `${at}/${p.id}`)
    }
    walk(pages, '')
  }
  // título da raiz = o da página (Conectores · Servidores MCP)
  assert.match(settingsTabShape('mcp').title, /^Conectores/)
})

test('configurações do chat: seis partes (Geral só no chat), foco das seções antigas e busca', () => {
  assert.deepEqual(
    CONFIG_ROOT.children?.map((c) => c.id),
    [...CONFIG_TABS]
  )
  // toda seção antiga (focusConfig) leva a uma página que existe
  for (const [section, path] of Object.entries(SECTION_PAGE))
    assert(findShape(CONFIG_ROOT, path), `${section} → ${path.join('/')}`)
  // busca: subpágina vira destino "tab/sub"
  const r = filterConfigNav('temperature')
  assert.equal(r.best?.id, 'model')
  assert.equal(r.bestSub?.target, 'model/params')
  assert.equal(filterConfigNav('prompt do juiz').bestSub?.target, 'tools/smart/advanced/prompt')
  assert.equal(filterConfigNav('compactação').bestSub?.target, 'chat/compaction')
  // Geral: título, renomear, apagar
  assert.equal(filterConfigNav('renomear').best?.id, 'general')
  assert.equal(filterConfigNav('apagar chat').best?.id, 'general')
  // vazio: as seis, sem melhor
  const all = filterConfigNav('')
  assert.equal(all.total, 6)
  assert.equal(all.best, null)
  assert.equal(filterConfigNav('xyzzy').total, 0)
  // títulos das partes = os da barra
  assert.deepEqual(
    CONFIG_TABS.map((t) => CONFIG_PAGES[t].title),
    ['Geral', 'Modelo', 'Chat', 'Tools', 'Memória', 'Voz']
  )
})
