// Aparência (Configurações → Aparência; DESIGN.md → "Temas"): normalização do setting, esquema do
// modo "Sistema", paletas (contraste do destaque e do texto sobre ele em TODAS as combinações),
// tinta, conversões de cor e os tokens/cores da janela. Puro (sem DOM/Electron).
// Rodar: npm run test:unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  APPEARANCE_MODES,
  BUBBLE_STYLES,
  contrast,
  DEFAULT_APPEARANCE,
  hexToOklch,
  mixHex,
  normalizeAppearance,
  oklchToHex,
  resolveScheme,
  THEME_COLORS,
  themePalette,
  themeTokens,
  windowColors,
  type AppearanceSettings
} from '../src/shared/appearance.ts'

const HEX = /^#[0-9a-f]{6}$/

test('normalizeAppearance: padrão para valor ausente/inválido; campos válidos preservados', () => {
  assert.deepEqual(normalizeAppearance(null), DEFAULT_APPEARANCE)
  assert.deepEqual(normalizeAppearance('x'), DEFAULT_APPEARANCE)
  assert.deepEqual(
    normalizeAppearance({ mode: 'light', color: 'nope', tinted: 'sim', bubbles: 'soft' }),
    { ...DEFAULT_APPEARANCE, mode: 'light', bubbles: 'soft' }
  )
  const full: AppearanceSettings = {
    mode: 'system',
    color: 'pink',
    tinted: true,
    bubbles: 'classic'
  }
  assert.deepEqual(normalizeAppearance(full), full)
  assert.equal(DEFAULT_APPEARANCE.color, 'violet')
  assert.equal(DEFAULT_APPEARANCE.mode, 'dark')
})

test('resolveScheme: "Sistema" segue o sistema; claro/escuro fixos', () => {
  assert.equal(resolveScheme('system', true), 'dark')
  assert.equal(resolveScheme('system', false), 'light')
  assert.equal(resolveScheme('light', true), 'light')
  assert.equal(resolveScheme('dark', false), 'dark')
})

test('ids únicos; 12 cores; opções do seletor', () => {
  assert.equal(THEME_COLORS.length, 12)
  assert.equal(new Set(THEME_COLORS.map((c) => c.id)).size, THEME_COLORS.length)
  assert.deepEqual(
    APPEARANCE_MODES.map((m) => m.label),
    ['Sistema', 'Claro', 'Escuro']
  )
  assert.deepEqual(
    BUBBLE_STYLES.map((b) => b.label),
    ['Sólido', 'Suave', 'Clássico']
  )
})

test('OKLCH: ida e volta preserva a cor; fora do gamut reduz o croma', () => {
  for (const hex of ['#1a1a1a', '#1968da', '#f5f5f6', '#e5a50a', '#ffffff', '#000000'])
    assert.equal(oklchToHex(hexToOklch(hex)), hex)
  assert.match(oklchToHex({ l: 0.7, c: 0.5, h: 145 }), HEX)
  assert.equal(mixHex('#000000', '#ffffff', 50), '#808080')
})

test('todas as combinações: destaque legível e texto sobre o destaque com contraste', () => {
  for (const scheme of ['dark', 'light'] as const)
    for (const color of THEME_COLORS)
      for (const tinted of [false, true]) {
        const p = themePalette({ mode: scheme, color: color.id, tinted, bubbles: 'solid' }, scheme)
        const label = `${scheme}/${color.id}/${tinted ? 'tingido' : 'neutro'}`
        for (const v of [p.frame, p.canvas, p.surface, p.accent, p.accentText, p.onAccent])
          assert.match(v, HEX, label)
        assert(contrast(p.accentText, p.canvas) >= 4.5, `${label}: destaque como texto`)
        assert(contrast(p.accent, p.onAccent) >= 3, `${label}: texto sobre o destaque`)
        // texto e bolinha do switch sempre brancos sobre a cor do tema (fora o Grafite)
        if (color.id !== 'mono') assert.equal(p.onAccent, '#ffffff', `${label}: texto branco`)
        assert(contrast(p.text, p.canvas) >= 12, `${label}: texto principal`)
        assert(contrast(p.textMuted, p.canvas) >= 3.5, `${label}: texto apagado`)
      }
})

test('neutro sem tinta = valores de referência; tinta mantém a luminosidade', () => {
  const dark = themePalette(DEFAULT_APPEARANCE, 'dark')
  assert.equal(dark.canvas, '#1a1a1a')
  assert.equal(dark.frame, '#0d0d0d')
  assert.equal(dark.surface, '#212121')
  assert.equal(dark.accent, '#904fcc')
  assert.equal(dark.onAccent, '#ffffff')
  const light = themePalette({ ...DEFAULT_APPEARANCE, mode: 'light' }, 'light')
  assert.equal(light.canvas, '#f5f5f6')
  assert.equal(light.surface, '#ffffff')
  const tinted = themePalette({ ...DEFAULT_APPEARANCE, tinted: true }, 'dark')
  assert.notEqual(tinted.canvas, dark.canvas)
  assert(Math.abs(hexToOklch(tinted.canvas).l - hexToOklch(dark.canvas).l) < 0.005)
  // Grafite: sem matiz (a tinta não se aplica) e o destaque é a cor do texto
  const mono = themePalette({ ...DEFAULT_APPEARANCE, color: 'mono', tinted: true }, 'dark')
  assert.equal(mono.canvas, dark.canvas)
  assert.equal(mono.accent, mono.text)
})

test('tokens: todas as variáveis do @theme; balão por estilo; cores da janela', () => {
  const p = themePalette(DEFAULT_APPEARANCE, 'dark')
  const solid = themeTokens(p, 'solid')
  for (const name of [
    '--color-frame',
    '--color-bg',
    '--color-surface',
    '--color-control',
    '--color-elevated',
    '--color-hover',
    '--color-active',
    '--color-border',
    '--color-border-strong',
    '--color-fg',
    '--color-muted',
    '--color-subtle',
    '--color-faint',
    '--color-accent',
    '--color-accent-strong',
    '--color-accent-soft',
    '--color-accent-hover',
    '--color-on-accent',
    '--color-action',
    '--color-on-action',
    '--color-bubble',
    '--color-on-bubble',
    '--color-success',
    '--color-warning',
    '--color-danger',
    '--color-overlay',
    '--shadow-popover',
    '--shadow-modal'
  ])
    assert(solid[name], `falta ${name}`)
  assert.equal(solid['--color-bubble'], p.accent)
  assert.equal(solid['--color-on-bubble'], p.onAccent)
  assert.equal(themeTokens(p, 'soft')['--color-on-bubble'], p.text)
  assert.notEqual(themeTokens(p, 'classic')['--color-bubble'], p.accent)
  assert.deepEqual(windowColors(p), { background: '#0d0d0d', symbol: '#a1a1a1' })
})
