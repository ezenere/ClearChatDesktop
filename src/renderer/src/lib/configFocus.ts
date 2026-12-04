// "Leva à seção X" de dentro das configurações (aviso "sem modelo" → Smart-Approve, link Memória dos
// subagentes…): dentro da árvore do chat ou da persona, navega na própria árvore; fora dela (barra
// do chat, cards), abre as configurações do chat atual (store.focusConfig).
import { createContext, useContext } from 'react'
import { useStore } from '../store'

export const ConfigFocusCtx = createContext<((section: string) => void) | null>(null)

export function useConfigFocus(): (section: string) => void {
  const local = useContext(ConfigFocusCtx)
  const global = useStore((s) => s.focusConfig)
  return local ?? global
}

/**
 * Rola até a seção (`data-section`) dentro do contêiner `[data-page-scroll]` e a destaca. Usado
 * depois de navegar (a página nova precisa ter pintado): `focusConfig` no modal do chat e os links
 * "leva à seção X" dentro das árvores. Com mais de uma (modal sobre modal), vale a última — a de cima.
 */
export function revealSection(section: string, root: ParentNode = document): boolean {
  const all = root.querySelectorAll<HTMLElement>(`[data-section="${CSS.escape(section)}"]`)
  const el = all[all.length - 1]
  if (!el) return false
  const body = el.closest<HTMLElement>('[data-page-scroll]')
  if (body) {
    const top = el.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop
    body.scrollTo({ top: Math.max(0, top - 8), behavior: 'smooth' })
  } else el.scrollIntoView({ block: 'start', behavior: 'smooth' })
  el.classList.add('animate-flash')
  setTimeout(() => el.classList.remove('animate-flash'), 1200)
  return true
}
