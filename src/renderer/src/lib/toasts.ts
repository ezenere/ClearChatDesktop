// Toasts (avisos no canto da tela) — regras puras usadas pelo store: o teto da pilha e a conciliação
// dos avisos de pendências de outros aparelhos (presença, sync §24.5) com o que está na tela.
import type { AttentionNoticeView } from '@shared/sync'

export interface Toast {
  id: number
  kind: 'error' | 'info' | 'success'
  text: string
  /** Chave para remover pelo código (`removeToast`); um toast por chave. */
  key?: string
  /** Botão de ação (ex.: "Abrir") ao lado do texto. */
  action?: { label: string; run: () => void }
  /** Fica até ser removido (pela chave ou pelo X) — sem sumir sozinho. */
  sticky?: boolean
  /** O usuário fechou pelo X. */
  onClose?: () => void
}

export type ToastOptions = Pick<Toast, 'key' | 'action' | 'sticky' | 'onClose'>

export const MAX_TOASTS = 4

/** No máximo MAX_TOASTS na tela: saem primeiro os mais velhos que somem sozinhos (os fixos ficam). */
export function capToasts<T extends Pick<Toast, 'sticky'>>(list: T[]): T[] {
  const out = [...list]
  while (out.length > MAX_TOASTS) {
    const i = out.findIndex((t) => !t.sticky)
    out.splice(i >= 0 ? i : 0, 1)
  }
  return out
}

export const ATTENTION_PREFIX = 'attention:'

/**
 * Lista inteira dos avisos de pendências (main → `sync-attention`) × toasts na tela: os que saíram da
 * lista somem (`remove`, chaves); os novos entram (`add`), menos os que o usuário fechou pelo X
 * (`closed`, chaves — esquecidas quando o aviso sai da lista, no `keepClosed`).
 */
export function attentionPlan(
  shown: readonly Pick<Toast, 'key'>[],
  notices: readonly AttentionNoticeView[],
  closed: ReadonlySet<string>
): { remove: string[]; add: { key: string; notice: AttentionNoticeView }[]; keepClosed: string[] } {
  const keys = new Set(notices.map((n) => ATTENTION_PREFIX + n.key))
  const onScreen = new Set(shown.map((t) => t.key).filter((k): k is string => !!k))
  return {
    remove: [...onScreen].filter((k) => k.startsWith(ATTENTION_PREFIX) && !keys.has(k)),
    add: notices
      .map((notice) => ({ key: ATTENTION_PREFIX + notice.key, notice }))
      .filter((x) => !onScreen.has(x.key) && !closed.has(x.key)),
    keepClosed: [...closed].filter((k) => keys.has(k))
  }
}
