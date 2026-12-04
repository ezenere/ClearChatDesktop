// Páginas aninhadas das Configurações, das configurações do chat e do editor de persona (2026-12-04 —
// "o mais importante de cada uma fica na própria página e os mais específicos vão entrando em
// submenus"): o FORMATO (ids, títulos, palavras da busca) é puro e mora aqui e em
// `settingsPages.ts`/`configPages.ts`; o conteúdo de cada página vem do React
// (`components/ui/pages.tsx`). Lógica pura — testada em e2e/pageTree.test.ts.

/** Formato de uma página: id do segmento no caminho, título e termos da busca. */
export interface PageShape {
  id: string
  title: string
  /** Termos das configurações da página (minúsculas; acentos são ignorados na busca). */
  keywords?: readonly string[]
  children?: readonly PageShape[]
}

/** Minúsculas, sem acentos, espaços colapsados. */
export function normalizeSearch(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

/** Caminho como texto (`['lists','commands']` → `lists/commands`). */
export const pathKey = (path: readonly string[]): string => path.join('/')

/** `'approvals/lists'` → `['approvals','lists']` (vazios somem). */
export const splitPath = (p: string): string[] => p.split('/').filter(Boolean)

export interface ShapeEntry {
  shape: PageShape
  /** Caminho a partir da raiz (sem o id da raiz). */
  path: string[]
  /** Títulos do caminho (sem a raiz). */
  trail: string[]
}

/** Todas as páginas abaixo da raiz (pré-ordem; a raiz não entra). */
export function flattenShape(root: PageShape): ShapeEntry[] {
  const out: ShapeEntry[] = []
  const walk = (s: PageShape, path: string[], trail: string[]): void => {
    for (const c of s.children ?? []) {
      const p = [...path, c.id]
      const t = [...trail, c.title]
      out.push({ shape: c, path: p, trail: t })
      walk(c, p, t)
    }
  }
  walk(root, [], [])
  return out
}

/** Página do caminho, ou null (caminho com segmento desconhecido). */
export function findShape(root: PageShape, path: readonly string[]): PageShape | null {
  let cur: PageShape | undefined = root
  for (const seg of path) {
    cur = cur?.children?.find((c) => c.id === seg)
    if (!cur) return null
  }
  return cur ?? null
}

export interface PageMatch {
  /** Caminho da página (vazio = a raiz). */
  path: string[]
  trail: string[]
  /** 5 = título começa com a busca, 4 = título contém; 3/2/1 = palavra-chave igual/prefixo/contém. */
  score: number
  /** Palavra-chave que casou quando o título não casou. */
  keyword?: string
}

/**
 * Melhor página de `root` para a busca (termos em qualquer ordem; cada termo precisa aparecer no
 * título, numa palavra-chave da página ou no título de um ancestral — "listas comandos" acha
 * Listas › Comandos). Empate: a mais rasa, depois a ordem da árvore. `rootTitle` e `rootKeywords`
 * contam para a raiz (ex.: a aba).
 */
export function searchShapes(
  root: PageShape,
  query: string,
  rootKeywords: readonly string[] = root.keywords ?? []
): PageMatch[] {
  const terms = normalizeSearch(query).split(' ').filter(Boolean)
  if (!terms.length) return []
  const whole = terms.join(' ')
  const entries: { path: string[]; trail: string[]; title: string; keywords: readonly string[] }[] =
    [
      { path: [], trail: [], title: root.title, keywords: rootKeywords },
      ...flattenShape(root).map((e) => ({
        path: e.path,
        trail: e.trail,
        title: e.shape.title,
        keywords: e.shape.keywords ?? []
      }))
    ]
  const rootTitle = normalizeSearch(root.title)
  const out: (PageMatch & { order: number })[] = []
  entries.forEach((e, order) => {
    const title = normalizeSearch(e.title)
    const keys = e.keywords.map(normalizeSearch)
    const ancestors = [rootTitle, ...e.trail.slice(0, -1).map(normalizeSearch)]
    const own = [title, ...keys]
    // todo termo casa em algo da página ou de um ancestral, e pelo menos um casa na própria página
    if (!terms.every((t) => own.some((h) => h.includes(t)) || ancestors.some((h) => h.includes(t))))
      return
    if (!terms.some((t) => own.some((h) => h.includes(t)))) return
    const ownTerms = terms.filter((t) => own.some((h) => h.includes(t)))
    const ownWhole = ownTerms.join(' ')
    let score: number
    let keyword: string | undefined
    if (title.startsWith(whole) || title.startsWith(ownWhole)) score = 5
    else if (ownTerms.every((t) => title.includes(t))) score = 4
    else {
      let best = { score: 0, i: -1 }
      keys.forEach((k, i) => {
        const s =
          k === whole || k === ownWhole
            ? 3
            : k.startsWith(whole) || k.startsWith(ownWhole)
              ? 2
              : ownTerms.some((t) => k.includes(t))
                ? 1
                : 0
        if (s > best.score) best = { score: s, i }
      })
      score = Math.max(best.score, 1)
      keyword = best.i >= 0 ? e.keywords[best.i] : undefined
    }
    out.push({ path: e.path, trail: e.trail, score, keyword, order })
  })
  return out
    .sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.order - b.order)
    .map((m) => ({ path: m.path, trail: m.trail, score: m.score, keyword: m.keyword }))
}

/** Resultado da busca numa barra lateral: a melhor página de uma aba (raiz = a aba). */
export interface NavHit {
  score: number
  /** O que casou, mostrado sob o item: a subpágina ("Listas › Comandos") e/ou a palavra-chave. */
  keyword?: string
  /** A busca casou numa subpágina (caminho dentro da aba). */
  sub?: { path: string[]; label: string }
}

export function navHit(
  shape: PageShape,
  query: string,
  rootKeywords: readonly string[] = shape.keywords ?? []
): NavHit | null {
  const [hit] = searchShapes(shape, query, rootKeywords)
  if (!hit) return null
  const sub = hit.path.length ? { path: hit.path, label: hit.trail.join(' › ') } : undefined
  const keyword = sub ? (hit.keyword ? `${sub.label} · ${hit.keyword}` : sub.label) : hit.keyword
  return { score: hit.score, ...(keyword ? { keyword } : {}), ...(sub ? { sub } : {}) }
}
