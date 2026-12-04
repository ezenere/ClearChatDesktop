// Liga o motor de páginas (ui/pages) ao caminho do store das Configurações (`settingsPath`): cada
// aba monta a própria árvore e renderiza `<SettingsPages root={…} />`.
import type { ReactNode } from 'react'
import { settingsNavItem } from '../lib/settingsNav'
import { useStore, type SettingsTab } from '../store'
import { PageHost, type PageCrumb } from './ui/pages'
import type { PageNode } from './ui/pageNodes'

/** Página da aba aberta no caminho do store (`settingsPath`). */
export function SettingsPages({
  root,
  before,
  footer
}: {
  root: PageNode
  before?: PageCrumb[]
  footer?: React.ReactNode
}): React.JSX.Element {
  const path = useStore((s) => s.settingsPath)
  const setPath = useStore((s) => s.setSettingsPath)
  return (
    <PageHost
      root={root}
      path={path}
      onNavigate={setPath}
      before={before}
      footer={footer}
      titleId="settings-panel-title"
    />
  )
}

/** Aba numa página só (sem subpáginas): título da aba, extras e o conteúdo. */
export function SinglePage({
  tab,
  help,
  aside,
  children
}: {
  tab: SettingsTab
  help?: ReactNode
  aside?: ReactNode
  children: ReactNode
}): React.JSX.Element {
  const item = settingsNavItem(tab)
  const root: PageNode = {
    id: tab,
    title: item.title ?? item.label,
    help,
    aside,
    render: () => children
  }
  return <SettingsPages root={root} />
}
