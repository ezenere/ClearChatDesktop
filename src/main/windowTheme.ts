// Cores da moldura da janela no tema escolhido (Configurações → Aparência): o fundo da janela (o que
// aparece antes do primeiro paint) e a barra de título nativa (`titleBarOverlay`, Windows/Linux).
// A janela nasce com as cores calculadas da aparência gravada; o renderer manda as novas a cada troca.
import { BrowserWindow, nativeTheme } from 'electron'
import {
  APPEARANCE_SETTING,
  normalizeAppearance,
  resolveScheme,
  themePalette,
  windowColors
} from '@shared/appearance'
import { settingsRepo } from './repo'

export interface WindowColors {
  background: string
  symbol: string
}

/** Altura do `titleBarOverlay` (= `--spacing-titlebar` no renderer). */
export const TITLEBAR_HEIGHT = 40

const HEX = /^#[0-9a-fA-F]{6}$/

/** Cores da aparência gravada neste dispositivo (padrão: escuro neutro). */
export function initialWindowColors(): WindowColors {
  const read = (): unknown => {
    try {
      return settingsRepo.get(APPEARANCE_SETTING)
    } catch {
      return null
    }
  }
  const a = normalizeAppearance(read())
  const scheme = resolveScheme(a.mode, nativeTheme.shouldUseDarkColors)
  return windowColors(themePalette(a, scheme))
}

/** Aplica em todas as janelas do app; cores inválidas são ignoradas. */
export function applyWindowTheme(colors: unknown): void {
  const c = colors as Partial<WindowColors> | null
  if (!c || typeof c.background !== 'string' || typeof c.symbol !== 'string') return
  if (!HEX.test(c.background) || !HEX.test(c.symbol)) return
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    win.setBackgroundColor(c.background)
    if (process.platform !== 'darwin') {
      try {
        win.setTitleBarOverlay({
          color: c.background,
          symbolColor: c.symbol,
          height: TITLEBAR_HEIGHT
        })
      } catch {
        /* janela sem titleBarOverlay */
      }
    }
  }
}
