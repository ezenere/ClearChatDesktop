// Aplica a aparência (Configurações → Aparência) no documento: os tokens `--color-*` inline no
// <html> (sobrescrevem os padrões do `@theme` em styles.css), `data-scheme` / `color-scheme`, a
// barra de título nativa (IPC) e a troca animada ("theme sweep", View Transitions). A paleta e os
// tokens vêm de `@shared/appearance` (puro). Ver DESIGN.md → "Temas".
import {
  normalizeAppearance,
  resolveScheme,
  themePalette,
  themeTokens,
  windowColors,
  type AppearanceSettings,
  type ColorScheme
} from '@shared/appearance'
import { api } from './api'

/** Espelho local da escolha: aplicada no primeiro paint, antes do boot ler o banco. */
const CACHE_KEY = 'clearchat.appearance'
const DARK_QUERY = '(prefers-color-scheme: dark)'

let current: AppearanceSettings | null = null
let appliedVars: string[] = []
let unwatchSystem: (() => void) | null = null
let sweeping: { cancel: () => void } | null = null

const systemDark = (): boolean => window.matchMedia(DARK_QUERY).matches

/** O esquema efetivo agora (para quem precisa decidir algo pelo claro/escuro). */
export function currentScheme(): ColorScheme {
  return document.documentElement.dataset.scheme === 'light' ? 'light' : 'dark'
}

function paint(a: AppearanceSettings): ColorScheme {
  const scheme = resolveScheme(a.mode, systemDark())
  const palette = themePalette(a, scheme)
  const tokens = themeTokens(palette, a.bubbles)
  const root = document.documentElement
  for (const name of appliedVars) if (!(name in tokens)) root.style.removeProperty(name)
  for (const [name, value] of Object.entries(tokens)) root.style.setProperty(name, value)
  appliedVars = Object.keys(tokens)
  root.dataset.scheme = scheme
  root.dataset.themeColor = a.color
  root.style.colorScheme = scheme
  root.classList.toggle('dark', scheme === 'dark')
  // barra de título nativa; no 1º paint o preload pode ainda não ter a API (ou o mock nem tê-la)
  const win = windowColors(palette)
  try {
    void (api as typeof api | undefined)?.app?.setWindowTheme?.(win)?.catch(() => {})
  } catch {
    /* sem API: a janela já nasceu com as cores da aparência gravada (main/windowTheme.ts) */
  }
  return scheme
}

function watchSystem(a: AppearanceSettings): void {
  unwatchSystem?.()
  unwatchSystem = null
  if (a.mode !== 'system') return
  const mq = window.matchMedia(DARK_QUERY)
  const onChange = (): void => {
    if (current) sweepTheme(() => paint(current!))
  }
  mq.addEventListener('change', onChange)
  unwatchSystem = () => mq.removeEventListener('change', onChange)
}

/**
 * Aplica a aparência. `animate` = troca com o sweep (escolha do usuário); sem ele, na hora (boot,
 * primeiro paint). Repetir o mesmo valor não faz nada.
 */
export function applyAppearance(raw: unknown, opts: { animate?: boolean } = {}): void {
  const a = normalizeAppearance(raw)
  if (current && JSON.stringify(current) === JSON.stringify(a)) return
  const first = current === null
  current = a
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(a))
  } catch {
    /* armazenamento indisponível: só não acelera o próximo primeiro paint */
  }
  watchSystem(a)
  if (opts.animate && !first) sweepTheme(() => paint(a))
  else paint(a)
}

/** Primeiro paint: a última aparência usada neste dispositivo (o boot confirma pelo banco). */
export function applyCachedAppearance(): void {
  const read = (): unknown => {
    try {
      return JSON.parse(localStorage.getItem(CACHE_KEY) ?? 'null')
    } catch {
      return null
    }
  }
  applyAppearance(read())
}

// ---------------------------------------------------------------------------------------------
// Theme sweep: a imagem nova (tema novo) é revelada por uma frente curva que atravessa a janela em
// 1,2 s (cosseno), com uma faixa iridescente na frente — de cima para baixo indo ao claro, de baixo
// para cima indo ao escuro. Sem suporte a View Transitions, aba oculta ou movimento reduzido: na hora.

const SWEEP_MS = 1200
const END_RADIUS = 1.45

type ViewTransitionLike = { ready: Promise<void>; finished: Promise<void>; skipTransition(): void }
type StartViewTransition = (
  arg: { update: () => void; types?: string[] } | (() => void)
) => ViewTransitionLike

export function sweepTheme(update: () => ColorScheme | void): void {
  sweeping?.cancel()
  const doc = document as Document & { startViewTransition?: StartViewTransition }
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (!doc.startViewTransition || document.visibilityState !== 'visible' || reduced) {
    update()
    return
  }
  const root = document.documentElement
  const before = currentScheme()
  let band: HTMLDivElement | null = null
  let frame = 0
  let done = false
  const cleanup = (): void => {
    if (done) return
    done = true
    cancelAnimationFrame(frame)
    band?.remove()
    root.style.removeProperty('--theme-sweep-radius')
    root.style.removeProperty('--theme-sweep-origin')
    root.style.removeProperty('--theme-sweep-band-opacity')
    if (sweeping === handle) sweeping = null
  }
  root.style.setProperty('--theme-sweep-radius', '0')
  let transition: ViewTransitionLike
  try {
    transition = doc.startViewTransition({
      types: ['theme-sweep'],
      update: () => {
        const after = update() ?? currentScheme()
        // indo ao claro a frente desce (nasce no topo); indo ao escuro, sobe
        const down = before === 'dark' && after === 'light'
        root.style.setProperty('--theme-sweep-origin', down ? '0%' : '100%')
        band = document.createElement('div')
        band.className = 'theme-sweep-band'
        band.setAttribute('aria-hidden', 'true')
        document.body.appendChild(band)
      }
    })
  } catch {
    update()
    cleanup()
    return
  }
  const handle = { cancel: () => transition.skipTransition() }
  sweeping = handle
  transition.ready
    .then(() => {
      const start = performance.now()
      const tick = (now: number): void => {
        const t = Math.min(1, (now - start) / SWEEP_MS)
        const eased = 0.5 - 0.5 * Math.cos(Math.PI * t)
        root.style.setProperty('--theme-sweep-radius', String(END_RADIUS * eased))
        // a faixa acende nos primeiros 12% e apaga no fim
        root.style.setProperty(
          '--theme-sweep-band-opacity',
          String(Math.min(1, t / 0.12) * Math.min(1, (1 - t) / 0.2))
        )
        if (t < 1) frame = requestAnimationFrame(tick)
        else transition.skipTransition()
      }
      frame = requestAnimationFrame(tick)
    })
    .catch(cleanup)
  transition.finished.then(cleanup, cleanup)
}
