import {
  AudioLines,
  BrainCircuit,
  CircleUserRound,
  CornerDownLeft,
  Drama,
  CloudSun,
  Globe,
  Lightbulb,
  MessageSquarePlus,
  Plug,
  Search,
  Server,
  ShieldCheck,
  X,
  Palette,
  type LucideIcon
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { filterSettingsNav } from '../lib/settingsNav'
import { cn } from '../lib/format'
import type { SettingsTab } from '../store'
import { IconButton } from './ui/controls'
import { useEscapeLayer } from './ui/escape'
import { Tip } from './ui/Tooltip'

const ICONS: Record<SettingsTab, LucideIcon> = {
  defaults: MessageSquarePlus,
  appearance: Palette,
  presets: Drama,
  audio: AudioLines,
  approvals: ShieldCheck,
  memory: BrainCircuit,
  skills: Lightbulb,
  mcp: Plug,
  web: Globe,
  maps: CloudSun,
  providers: Server,
  account: CircleUserRound
}

/** Abaixo desta largura de janela a barra lateral do modal vira só ícones (com tooltip). */
export const SETTINGS_COMPACT_QUERY = '(max-width: 959px)'

function useSettingsCompact(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = window.matchMedia(SETTINGS_COMPACT_QUERY)
      mq.addEventListener('change', cb)
      return () => mq.removeEventListener('change', cb)
    },
    () => window.matchMedia(SETTINGS_COMPACT_QUERY).matches
  )
}

/** O que a barra mostra (a busca de Configurações ou a das configurações do chat). */
export interface NavView {
  groups: {
    group: { id: string; label: string }
    matches: {
      item: { id: string; label: string }
      keyword?: string
      /** A busca casou numa subpágina: clicar abre ela. */
      sub?: { target: string; label: string }
    }[]
  }[]
  best: { id: string } | null
  bestSub: { target: string } | null
  total: number
}

/**
 * Barra lateral de Configurações: busca "Procurar" + grupos de abas (ícone + rótulo). Os itens são
 * `button` dentro de um `nav` com `aria-current="page"` no ativo e nome acessível = rótulo (os testes e
 * os atalhos "Configurações → X" dependem disso). Janela estreita: só ícones; a lupa abre a busca por
 * cima do conteúdo.
 */
export function SettingsNav({
  tab,
  onSelect,
  panelId,
  filter = filterSettingsNav,
  icons = ICONS,
  navLabel = 'Seções das configurações',
  searchLabel = 'Procurar nas configurações',
  clearLabel = 'Limpar busca das configurações',
  testPrefix = 'settings',
  title,
  footer
}: {
  /** Título do modal no topo da barra (OpenBot "Suas configurações"; só com a barra larga). */
  title?: string
  /** Rodapé da barra (ex.: versão), com divisor; só com a barra larga. */
  footer?: ReactNode
  tab: string
  /** Aba ou subpágina achada pela busca (ex.: 'audio/local'). */
  onSelect: (target: string) => void
  /** id da área de conteúdo (`aria-controls`). */
  panelId: string
  /** Itens e busca (padrão: as abas de Configurações). */
  filter?: (query: string) => NavView
  icons?: Record<string, LucideIcon>
  navLabel?: string
  searchLabel?: string
  clearLabel?: string
  /** Prefixo dos data-testid (`settings-search`, `config-search`…). */
  testPrefix?: string
}): React.JSX.Element {
  const compact = useSettingsCompact()
  const [query, setQuery] = useState('')
  // só no modo compacto: a busca aberta expande a barra por cima do conteúdo
  const [expanded, setExpanded] = useState(false)
  const navRef = useRef<HTMLElement>(null)
  const asideRef = useRef<HTMLElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const full = !compact || expanded
  const { groups, best, bestSub, total } = useMemo(() => filter(query), [filter, query])

  // Esc: 1º limpa a busca; no compacto, 2º recolhe a barra; depois fecha o modal (camada do Modal)
  useEscapeLayer(compact && expanded, () => setExpanded(false))
  useEscapeLayer(query !== '', () => setQuery(''))

  // compacto com a busca aberta: clicar fora (no conteúdo) recolhe
  useEffect(() => {
    if (!compact || !expanded) return
    const onDown = (e: MouseEvent): void => {
      if (asideRef.current?.contains(e.target as Node)) return
      setExpanded(false)
      setQuery('')
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [compact, expanded])

  const select = (id: string, sub?: { target: string } | null): void => {
    onSelect(sub?.target ?? id)
    if (compact && expanded) {
      setExpanded(false)
      setQuery('')
    }
  }

  const items = (): HTMLButtonElement[] => [
    ...(navRef.current?.querySelectorAll<HTMLButtonElement>('button[data-nav-item]') ?? [])
  ]

  // ↑/↓ entre os itens (Home/End nas pontas); ↑ no primeiro volta para a busca
  const onNavKey = (e: React.KeyboardEvent): void => {
    const list = items()
    const i = list.indexOf(document.activeElement as HTMLButtonElement)
    if (i < 0) return
    let next: HTMLElement | undefined
    if (e.key === 'ArrowDown') next = list[Math.min(i + 1, list.length - 1)]
    else if (e.key === 'ArrowUp') next = i === 0 ? (inputRef.current ?? undefined) : list[i - 1]
    else if (e.key === 'Home') next = list[0]
    else if (e.key === 'End') next = list[list.length - 1]
    else return
    e.preventDefault()
    next?.focus()
  }

  return (
    <div className={cn('relative shrink-0', compact ? 'w-14' : 'w-[200px]')}>
      <aside
        ref={asideRef}
        data-testid={`${testPrefix}-sidebar`}
        data-compact={compact || undefined}
        data-expanded={(compact && expanded) || undefined}
        className={cn(
          'flex h-full flex-col border-r border-border',
          // busca aberta no compacto: a própria barra se alarga por cima do conteúdo (mesma folha)
          compact && expanded ? 'absolute inset-y-0 left-0 z-20 w-[220px] bg-bg' : 'w-full'
        )}
      >
        {title && !compact && (
          <div
            aria-hidden
            className="flex h-7 shrink-0 items-center px-2.5 mx-2 mt-4 text-[18px] leading-6 font-semibold text-fg"
          >
            {title}
          </div>
        )}
        <div className={cn('shrink-0 pt-3 pb-1', full ? 'px-2' : 'flex justify-center px-2')}>
          {full ? (
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-subtle" />
              <input
                ref={inputRef}
                autoFocus={compact}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && best) {
                    e.preventDefault()
                    select(best.id, bestSub)
                  } else if (e.key === 'ArrowDown') {
                    e.preventDefault()
                    items()[0]?.focus()
                  }
                }}
                placeholder="Procurar"
                aria-label={searchLabel}
                data-testid={`${testPrefix}-search`}
                className="h-8 w-full rounded-full bg-surface pr-8 pl-9 text-[13px] text-fg outline-none placeholder:text-subtle focus-visible:outline-none"
              />
              {query && (
                <IconButton
                  label={clearLabel}
                  size="xs"
                  onClick={() => {
                    setQuery('')
                    inputRef.current?.focus()
                  }}
                  className="absolute top-1/2 right-1 -translate-y-1/2 rounded-full"
                >
                  <X />
                </IconButton>
              )}
            </div>
          ) : (
            <Tip label="Procurar" side="right">
              <button
                type="button"
                aria-label="Procurar"
                data-testid={`${testPrefix}-search-toggle`}
                onClick={() => setExpanded(true)}
                className="flex size-9 items-center justify-center rounded-lg text-subtle hover:bg-hover hover:text-fg"
              >
                <Search className="size-4" />
              </button>
            </Tip>
          )}
        </div>

        <nav
          ref={navRef}
          aria-label={navLabel}
          data-testid={`${testPrefix}-nav`}
          onKeyDown={onNavKey}
          className={cn('min-h-0 flex-1 overflow-y-auto pb-3', full ? 'px-2' : 'px-2.5')}
        >
          {total === 0 && (
            <p
              data-testid={`${testPrefix}-search-empty`}
              className="px-2.5 py-3 text-[13px] leading-relaxed text-subtle"
            >
              Nenhuma configuração encontrada
            </p>
          )}
          {groups.map(({ group, matches }, gi) => (
            <div key={group.id} role="group" aria-label={group.label} data-group={group.id}>
              {full ? (
                <div className="px-2.5 pt-4 pb-1 text-[12.5px] leading-[18px] font-medium text-subtle">
                  {group.label}
                </div>
              ) : (
                gi > 0 && <div aria-hidden className="mx-auto my-2 h-px w-6 bg-border" />
              )}
              <div className={cn('space-y-px', !full && gi === 0 && 'pt-1')}>
                {matches.map(({ item, keyword, sub }) => {
                  const Icon = icons[item.id] ?? Search
                  const active = tab === item.id
                  const isBest = !!query && best?.id === item.id
                  const btn = (
                    <button
                      key={item.id}
                      type="button"
                      data-nav-item={item.id}
                      data-best={isBest || undefined}
                      aria-label={item.label}
                      aria-current={active ? 'page' : undefined}
                      aria-controls={panelId}
                      data-sub={(query && sub?.target) || undefined}
                      onClick={() => select(item.id, query ? sub : null)}
                      className={cn(
                        'group flex w-full items-center rounded-lg text-[14px]',
                        full ? 'min-h-8 gap-2.5 px-2.5 py-1' : 'size-9 justify-center',
                        active ? 'bg-active text-fg' : 'text-muted hover:bg-hover hover:text-fg'
                      )}
                    >
                      <Icon
                        className={cn(
                          'size-4 shrink-0 stroke-[1.75]',
                          active ? 'text-fg' : 'text-subtle group-hover:text-fg'
                        )}
                      />
                      {full && (
                        <span className="min-w-0 flex-1 text-left">
                          <span className="block truncate">{item.label}</span>
                          {query && keyword && (
                            <span className="block truncate text-[12px] text-subtle">
                              {keyword}
                            </span>
                          )}
                        </span>
                      )}
                      {full && isBest && (
                        <CornerDownLeft aria-hidden className="size-3 shrink-0 text-subtle" />
                      )}
                    </button>
                  )
                  return full ? (
                    btn
                  ) : (
                    <Tip key={item.id} label={item.label} side="right">
                      {btn}
                    </Tip>
                  )
                })}
              </div>
            </div>
          ))}
        </nav>
        {footer && !compact && (
          <div className="settings-nav-footer shrink-0 border-t border-border px-4 py-3">
            {footer}
          </div>
        )}
      </aside>
    </div>
  )
}
