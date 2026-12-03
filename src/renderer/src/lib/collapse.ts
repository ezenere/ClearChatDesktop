// Seções recolhíveis (CollapsibleSection): TODAS começam recolhidas, sempre (pedido do usuário,
// 2026-12-03) — abrir vale só enquanto a aba está montada; trocar de aba ou de chat volta a recolher.
// Até então o aberto/fechado ficava lembrado em localStorage (`clearchat.collapse.<id>`); essas
// preferências antigas são apagadas uma vez na abertura do app. Sem React aqui (e2e/unit.test.ts).

export const COLLAPSE_KEY_PREFIX = 'clearchat.collapse.'

/** Apaga as preferências antigas de aberto/fechado. Devolve quantas havia (nunca lança). */
export function forgetSavedCollapse(): number {
  try {
    if (typeof localStorage === 'undefined') return 0
    const keys: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k?.startsWith(COLLAPSE_KEY_PREFIX)) keys.push(k)
    }
    for (const k of keys) localStorage.removeItem(k)
    return keys.length
  } catch {
    return 0
  }
}
