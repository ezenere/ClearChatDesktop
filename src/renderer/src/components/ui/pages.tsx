// Páginas aninhadas (2026-12-04): Configurações, configurações do chat e editor de persona. Cada
// página mostra o principal e leva ao específico por linhas "Título · resumo ›"; o cabeçalho mostra o
// caminho ("Aprovações › Listas › Comandos", cada ancestral clicável) e "← Pai" para voltar — o
// desenho que já existia em Áudio › Modelos locais. O formato (ids/títulos/busca) vem de
// lib/pageTree.ts; o conteúdo vem de quem monta a árvore (`buildPages`).
import { ArrowLeft, ChevronRight } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { cn } from '../../lib/format'
import { pathKey } from '../../lib/pageTree'
import { InheritMark } from '../panel/inherit'
import { HelpTip } from './Tooltip'
import {
  PageCtx,
  PageHeaderSlot,
  resolvePage,
  usePageNav,
  type PageCtxValue,
  type PageNode
} from './pageNodes'

/** Ancestral acima da raiz do host (ex.: "Personas" acima de uma persona). */
export interface PageCrumb {
  title: string
  onClick: () => void
}

/**
 * Página do caminho com cabeçalho (caminho + (?) + extras) e "← Pai". Mudar de página rola o
 * contêiner `[data-page-scroll]` de volta ao topo.
 */
export function PageHost({
  root,
  path,
  onNavigate,
  before = [],
  titleId,
  footer
}: {
  root: PageNode
  path: readonly string[]
  onNavigate: (path: string[]) => void
  /** Páginas acima da raiz (entram no caminho e no "←" da raiz). */
  before?: PageCrumb[]
  /** id do título (aria-labelledby do contêiner). */
  titleId?: string
  /** Rodapé fixo depois do conteúdo (ex.: Salvar persona). */
  footer?: ReactNode
}): React.JSX.Element {
  const { node, trail, path: valid } = resolvePage(root, path)
  const ref = useRef<HTMLDivElement>(null)
  // ícones de uma seção sem título (lib/flatSections) vão para o cabeçalho da página
  const [slot, setSlot] = useState<HTMLDivElement | null>(null)
  const key = pathKey(valid)
  useEffect(() => {
    ref.current?.closest('[data-page-scroll]')?.scrollTo({ top: 0 })
  }, [key])

  const go = (p: string[]): void => onNavigate(p)
  const ctx: PageCtxValue = {
    node,
    path: valid,
    go,
    open: (id) => go([...valid, id])
  }
  const crumbs: PageCrumb[] = [
    ...before,
    ...trail.map((n, i) => ({ title: n.title, onClick: () => go(valid.slice(0, i)) }))
  ]
  const parent = crumbs.length > 1 ? crumbs[crumbs.length - 2] : null
  const links = <PageLinks />

  return (
    <PageCtx.Provider value={ctx}>
      <PageHeaderSlot.Provider value={slot}>
        <div
          ref={ref}
          data-testid={node.testId ?? 'settings-page'}
          data-page={key || undefined}
          className="flex min-h-full flex-col"
        >
          <div className="mb-4">
            <div className="flex min-h-[22px] items-center gap-2">
              <h3
                id={titleId}
                data-testid="page-title"
                className="flex min-w-0 items-center gap-1.5 text-[15px] font-semibold tracking-tight"
              >
                {crumbs.map((c, i) => {
                  const last = i === crumbs.length - 1
                  return (
                    <span key={i} className="flex min-w-0 items-center gap-1.5">
                      {i > 0 && (
                        <ChevronRight aria-hidden className="size-3.5 shrink-0 text-faint" />
                      )}
                      {last ? (
                        <span
                          aria-current="page"
                          className={cn('truncate', i === 0 ? 'text-fg' : 'text-muted')}
                        >
                          {c.title}
                        </span>
                      ) : (
                        <button
                          type="button"
                          data-testid="page-crumb"
                          onClick={c.onClick}
                          className={cn(
                            'max-w-[220px] truncate rounded transition-colors outline-none hover:text-fg focus-visible:ring-2 focus-visible:ring-accent/40',
                            i === 0 ? 'text-fg' : 'text-muted'
                          )}
                        >
                          {c.title}
                        </button>
                      )}
                    </span>
                  )
                })}
              </h3>
              {node.help && (
                <HelpTip label={node.title} wide={node.helpWide}>
                  {node.help}
                </HelpTip>
              )}
              <div
                ref={setSlot}
                data-testid="page-header-slot"
                className="flex min-w-0 items-center gap-1.5 empty:hidden"
              />
              {node.aside && (
                <div className="flex min-w-0 flex-1 items-center gap-2">{node.aside}</div>
              )}
            </div>
            {parent && (
              <button
                type="button"
                data-testid="page-back"
                onClick={parent.onClick}
                aria-label={`Voltar para ${parent.title}`}
                className="mt-2 inline-flex items-center gap-1.5 text-xs text-subtle hover:text-fg"
              >
                <ArrowLeft className="size-3.5" /> {parent.title}
              </button>
            )}
          </div>
          <div className="space-y-5">
            {node.links === 'start' && links}
            {node.render?.()}
            {(node.links ?? 'end') === 'end' && links}
          </div>
          {footer}
        </div>
      </PageHeaderSlot.Provider>
    </PageCtx.Provider>
  )
}

/**
 * Linhas que abrem os filhos da página atual (todas, ou só `ids`, na ordem dada). Linhas seguidas
 * do mesmo `group` ficam num bloco com o título do grupo.
 */
export function PageLinks({
  ids,
  className
}: {
  ids?: readonly string[]
  className?: string
}): React.JSX.Element | null {
  const { node, open } = usePageNav()
  const list = ids
    ? ids.flatMap((id) => node.children?.find((c) => c.id === id) ?? [])
    : (node.children ?? [])
  if (!list.length) return null
  const blocks: { group?: string; items: PageNode[] }[] = []
  for (const c of list) {
    const last = blocks[blocks.length - 1]
    if (last && last.group === c.group) last.items.push(c)
    else blocks.push({ group: c.group, items: [c] })
  }
  return (
    <div className={cn('space-y-4', className)} data-testid="page-links">
      {blocks.map((b, i) => (
        <div key={i}>
          {b.group && (
            <div className="mb-1.5 px-0.5 text-[11.5px] font-medium text-subtle">{b.group}</div>
          )}
          <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-elevated/40">
            {b.items.map((c) => (
              <PageLinkRow key={c.id} node={c} onOpen={() => open(c.id)} />
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

/** Uma linha "ícone · título/descrição · ↺ · resumo ›" (o botão cobre a linha toda). */
export function PageLinkRow({
  node,
  onOpen
}: {
  node: Pick<PageNode, 'id' | 'title' | 'description' | 'icon' | 'summary' | 'inherit'>
  onOpen: () => void
}): React.JSX.Element {
  const Icon = node.icon
  const sum =
    typeof node.summary === 'string' ? { text: node.summary, changed: false } : node.summary
  return (
    <div className="group relative flex items-center gap-3 px-3.5 py-2.5 transition-colors hover:bg-hover">
      {Icon && (
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-bg/60">
          <Icon className="size-3.5 text-muted group-hover:text-fg" />
        </span>
      )}
      <button
        type="button"
        data-testid={`page-link-${node.id}`}
        data-page-link={node.id}
        onClick={onOpen}
        className="min-w-0 flex-1 text-left outline-none after:absolute after:inset-0 after:rounded-[inherit] focus-visible:after:ring-2 focus-visible:after:ring-accent/40 focus-visible:after:ring-inset"
      >
        <span className="block truncate text-[13px] text-fg">{node.title}</span>
        {node.description && (
          <span className="mt-0.5 block text-[11.5px] leading-snug text-subtle">
            {node.description}
          </span>
        )}
      </button>
      {node.inherit && (
        <span className="relative z-10 shrink-0">
          <InheritMark units={node.inherit} />
        </span>
      )}
      {sum?.text && (
        <span
          data-testid="page-link-summary"
          data-changed={sum.changed || undefined}
          title={sum.text}
          className={cn(
            'max-w-[45%] shrink-0 truncate text-[11.5px]',
            sum.changed ? 'text-accent-strong/90' : 'text-faint'
          )}
        >
          {sum.text}
        </span>
      )}
      <ChevronRight aria-hidden className="size-4 shrink-0 text-faint group-hover:text-muted" />
    </div>
  )
}

/** Seção de uma página: `h3` 13px + (?) + extras, separada da anterior por uma borda. */
export function PageSection({
  title,
  help,
  aside,
  info,
  testId,
  first,
  children,
  className
}: {
  title: ReactNode
  help?: ReactNode
  /** Ações/estado à direita do título. */
  aside?: ReactNode
  /** Ícones depois do (?) — ex.: `ApiInfo`. */
  info?: ReactNode
  testId?: string
  /** Primeira seção (sem a borda de cima). */
  first?: boolean
  children: ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <section
      data-testid={testId}
      className={cn('space-y-3', !first && 'settings-section settings-divided', className)}
    >
      <div className="flex items-center gap-1.5">
        <h3 className="text-[13px] font-medium text-fg">{title}</h3>
        {help && <HelpTip label={typeof title === 'string' ? title : undefined}>{help}</HelpTip>}
        {info}
        {aside && <div className="ml-auto flex items-center gap-2">{aside}</div>}
      </div>
      {children}
    </section>
  )
}
