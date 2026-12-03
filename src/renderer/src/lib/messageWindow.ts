// Janela de mensagens da conversa (estilo Discord): só uma parte do caminho ativo fica montada —
// as últimas ao abrir; rolar até perto do topo monta mais acima e, passando do máximo, desmonta as
// de baixo (e vice-versa). Os dados continuam todos no store; isto só limita o que vira DOM (Markdown,
// cards de tool…), que é o que trava em conversas longas. Puro (testes em e2e/messageWindow.test.ts).

/** Mensagens montadas ao abrir e a cada passo de rolagem (inclui os resultados de tool). */
export const WINDOW_PAGE = 40
/** No máximo isto montado de uma vez. */
export const WINDOW_MAX = 120

/**
 * Janela sobre a lista de linhas mostradas. `end: null` = presa ao fim (as novas entram sozinhas).
 * `hidden` = quantas mensagens do caminho NÃO estavam na lista quando a janela foi feita (as
 * compactadas ocultas): se isso muda, os índices são deslocados para continuar nas mesmas mensagens.
 */
export interface MsgWindow {
  start: number
  end: number | null
  hidden: number
}

export interface ResolvedWindow {
  start: number
  end: number
  /** Inclui a última linha (as novas aparecem; "ir para o fim" não precisa remontar). */
  attached: boolean
}

export const initialWindow = (total: number, hidden: number): MsgWindow => ({
  start: Math.max(0, total - WINDOW_PAGE),
  end: null,
  hidden
})

/** Janela efetiva para `total` linhas (com `hidden` ocultas agora antes delas). */
export function resolveWindow(w: MsgWindow, total: number, hidden: number): ResolvedWindow {
  const shift = w.hidden - hidden
  const end = w.end === null ? total : Math.min(total, Math.max(0, w.end + shift))
  const start = Math.min(Math.max(0, w.start + shift), Math.max(0, end - 1))
  return { start: Math.min(start, end), end, attached: end >= total }
}

/** Monta mais acima; passando do máximo, desmonta as de baixo (a janela solta do fim). */
export function olderWindow(w: MsgWindow, total: number, hidden: number): MsgWindow {
  const r = resolveWindow(w, total, hidden)
  const start = Math.max(0, r.start - WINDOW_PAGE)
  const end = Math.min(r.end, start + WINDOW_MAX)
  return { start, end: end >= total ? null : end, hidden }
}

/** Monta mais abaixo; passando do máximo, desmonta as de cima. Chegando ao fim, prende nele. */
export function newerWindow(w: MsgWindow, total: number, hidden: number): MsgWindow {
  const r = resolveWindow(w, total, hidden)
  const end = Math.min(total, r.end + WINDOW_PAGE)
  const start = Math.max(r.start, end - WINDOW_MAX)
  return { start, end: end >= total ? null : end, hidden }
}

/**
 * Preso ao fim e lá embaixo: volta a ter só a última página montada (o resto acima é desmontado sem
 * mexer na tela). Igual (mesma referência) quando não há o que tirar.
 */
export function trimToEnd(w: MsgWindow, total: number, hidden: number): MsgWindow {
  const r = resolveWindow(w, total, hidden)
  if (!r.attached || r.end - r.start <= WINDOW_PAGE + WINDOW_PAGE / 2) return w
  return initialWindow(total, hidden)
}
