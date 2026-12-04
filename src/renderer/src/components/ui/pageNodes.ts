// Nós das páginas aninhadas (sem JSX — o desenho mora em ./pages.tsx): o tipo, `buildPages` (formato
// de lib/pageTree + conteúdo), a resolução do caminho e o contexto de navegação.
import type { LucideIcon } from 'lucide-react'
import { createContext, useContext, type ReactNode } from 'react'
import type { SectionSummary } from '../../lib/configSummary'
import { pathKey, type PageShape } from '../../lib/pageTree'

export interface PageNode {
  id: string
  title: string
  /** Texto sob o título na linha que abre a página. */
  description?: ReactNode
  icon?: LucideIcon
  /** Ajuda da página → (?) ao lado do título no cabeçalho. */
  help?: ReactNode
  /** Ajuda larga (tooltip mais largo). */
  helpWide?: boolean
  /** Extras depois do título e do (?) (chips, `</>`, ações — `ml-auto` empurra para a direita). */
  aside?: ReactNode
  /** Resumo à direita da linha (o que difere do padrão fica em destaque). */
  summary?: SectionSummary | string | null
  /** Unidades da herança da persona (configurações do chat): marca "neste chat ↺" na linha. */
  inherit?: readonly string[]
  /** Título pequeno do bloco de linhas onde esta entra (linhas seguidas do mesmo grupo juntam). */
  group?: string
  /** Conteúdo da própria página. */
  render?: () => ReactNode
  children?: PageNode[]
  /** Filho dinâmico pelo segmento do caminho (uma persona, uma coleção, um provedor…). */
  child?: (seg: string) => PageNode | null
  /** Linhas dos filhos: depois do conteúdo (padrão), antes dele, ou a página as põe (`none`). */
  links?: 'end' | 'start' | 'none'
  testId?: string
}

/** Conteúdo de uma página por caminho relativo à raiz (`''` = a raiz; `lists/commands`…). */
export type PageSpec = Partial<Omit<PageNode, 'id' | 'children'>>

/**
 * Junta o formato (lib/pageTree) com o conteúdo: cada página do formato entra se tiver conteúdo em
 * `spec` (ou se for a raiz); `false`/ausente = não existe neste lugar (ex.: "Índice da sessão" só no
 * chat). Uma página sem conteúdo cujos filhos todos sumiram também some.
 */
export function buildPages(
  shape: PageShape,
  spec: Record<string, PageSpec | false | null | undefined>,
  path: string[] = []
): PageNode | null {
  const key = pathKey(path)
  const own = spec[key] || undefined
  if (path.length && !own) return null
  const children = (shape.children ?? [])
    .map((c) => buildPages(c, spec, [...path, c.id]))
    .filter((n): n is PageNode => !!n)
  if (path.length && shape.children?.length && !children.length && !own?.render && !own?.child)
    return null
  return {
    ...own,
    id: shape.id,
    title: own?.title || shape.title,
    children
  }
}

export interface PageCtxValue {
  node: PageNode
  path: readonly string[]
  /** Vai a um caminho absoluto (relativo à raiz do host). */
  go: (path: string[]) => void
  /** Abre um filho da página atual. */
  open: (id: string) => void
}

export const PageCtx = createContext<PageCtxValue | null>(null)

/** Lugar no cabeçalho da página para os ícones de uma seção sem título (portal). */
export const PageHeaderSlot = createContext<HTMLElement | null>(null)

/** Navegação de dentro de uma página (abrir filho, voltar, ir a outro caminho). */
export function usePageNav(): PageCtxValue {
  const v = useContext(PageCtx)
  if (!v) throw new Error('usePageNav fora de PageHost')
  return v
}

/** Nó e trilha do caminho; segmentos desconhecidos param no último válido. */
export function resolvePage(
  root: PageNode,
  path: readonly string[]
): { node: PageNode; trail: PageNode[]; path: string[] } {
  const trail: PageNode[] = [root]
  const ok: string[] = []
  let node = root
  for (const seg of path) {
    const next = node.children?.find((c) => c.id === seg) ?? node.child?.(seg) ?? null
    if (!next) break
    trail.push(next)
    ok.push(seg)
    node = next
  }
  return { node, trail, path: ok }
}
