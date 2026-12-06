// Aparência (Configurações → Aparência): modo claro/escuro, cor do tema, fundo tingido e estilo dos
// balões. Puro (sem Electron/DOM): a paleta de cada combinação e os tokens CSS derivados dela (as
// variáveis `--color-*` que o `@theme` do renderer usa). Valor LOCAL do dispositivo — a chave
// `appearance` não entra no sync (fora de SETTING_IDS). Ver DESIGN.md e SPEC.md → "Aparência".

/** Chave em `settings` (local do dispositivo; não sincroniza). */
export const APPEARANCE_SETTING = 'appearance'

export type AppearanceMode = 'system' | 'light' | 'dark'
export type ColorScheme = 'light' | 'dark'
/** Balões das mensagens do usuário: cor do tema cheia, tom suave ou cinza neutro. */
export type BubbleStyle = 'solid' | 'soft' | 'classic'

export const APPEARANCE_MODES: readonly { id: AppearanceMode; label: string }[] = [
  { id: 'system', label: 'Sistema' },
  { id: 'light', label: 'Claro' },
  { id: 'dark', label: 'Escuro' }
]

export const BUBBLE_STYLES: readonly { id: BubbleStyle; label: string }[] = [
  { id: 'solid', label: 'Sólido' },
  { id: 'soft', label: 'Suave' },
  { id: 'classic', label: 'Clássico' }
]

/**
 * As cores do tema, na ordem do seletor: uma volta pela roda de cores e, no fim, o neutro. Os ids
 * são gravados como escritos — acrescente cores, nunca renomeie (um id renomeado volta ao padrão).
 * `mono` = sem matiz: o destaque é a própria cor do texto. 2026-12-05: todas no mesmo nível de
 * escuro do azul (texto branco ≥ 5:1) — as versões claras (L≈0,68) ficavam estouradas; o matiz é o mesmo.
 */
export const THEME_COLORS = [
  { id: 'red', label: 'Vermelho', hex: '#cd3437' },
  { id: 'orange', label: 'Laranja', hex: '#b25300' },
  { id: 'yellow', label: 'Amarelo', hex: '#916700' },
  { id: 'green', label: 'Verde', hex: '#017f39' },
  { id: 'cyan', label: 'Ciano', hex: '#097d73' },
  { id: 'sky', label: 'Céu', hex: '#047897' },
  { id: 'blue', label: 'Azul', hex: '#1968da' },
  { id: 'indigo', label: 'Índigo', hex: '#6361d4' },
  { id: 'violet', label: 'Violeta', hex: '#904fcc' },
  { id: 'magenta', label: 'Magenta', hex: '#b43da1' },
  { id: 'pink', label: 'Rosa', hex: '#c83472' },
  { id: 'mono', label: 'Grafite', hex: '#b4b4b4' }
] as const

export type ThemeColorId = (typeof THEME_COLORS)[number]['id']

export interface AppearanceSettings {
  mode: AppearanceMode
  color: ThemeColorId
  /** Fundo, barras e superfícies levemente tingidos com a cor do tema (desligado = cinzas neutros). */
  tinted: boolean
  bubbles: BubbleStyle
}

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  mode: 'dark',
  // padrão escuro + violeta (pedido do usuário, 2026-12-05)
  color: 'violet',
  tinted: false,
  bubbles: 'solid'
}

const isOneOf = <T extends string>(list: readonly { id: T }[], v: unknown): v is T =>
  typeof v === 'string' && list.some((x) => x.id === v)

/** Valor cru do banco → configuração completa (campos inválidos/ausentes = padrão). */
export function normalizeAppearance(raw: unknown): AppearanceSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  return {
    mode: isOneOf(APPEARANCE_MODES, r.mode) ? r.mode : DEFAULT_APPEARANCE.mode,
    color: isOneOf(THEME_COLORS, r.color) ? r.color : DEFAULT_APPEARANCE.color,
    tinted: typeof r.tinted === 'boolean' ? r.tinted : DEFAULT_APPEARANCE.tinted,
    bubbles: isOneOf(BUBBLE_STYLES, r.bubbles) ? r.bubbles : DEFAULT_APPEARANCE.bubbles
  }
}

/** Modo → esquema efetivo (`system` segue o sistema). */
export function resolveScheme(mode: AppearanceMode, systemDark: boolean): ColorScheme {
  return mode === 'system' ? (systemDark ? 'dark' : 'light') : mode
}

// ---------------------------------------------------------------------------------------------
// Cor: sRGB ⇄ OKLCH (para tingir os neutros e ajustar o contraste do destaque) e contraste WCAG.

type Rgb = [number, number, number]

const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const toGamma = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)

export function hexToRgb(hex: string): Rgb {
  const h = hex.replace('#', '')
  const n = h.length === 3 ? h.replace(/./g, (c) => c + c) : h.slice(0, 6)
  return [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16) / 255) as Rgb
}

export function rgbToHex([r, g, b]: Rgb): string {
  const byte = (c: number): string =>
    Math.round(Math.min(1, Math.max(0, c)) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${byte(r)}${byte(g)}${byte(b)}`
}

export interface Oklch {
  l: number
  c: number
  /** Graus. */
  h: number
}

export function hexToOklch(hex: string): Oklch {
  const [r, g, b] = hexToRgb(hex).map(toLinear)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  const h = (Math.atan2(B, A) * 180) / Math.PI
  return { l: L, c: Math.hypot(A, B), h: h < 0 ? h + 360 : h }
}

function oklchToRgb({ l: L, c, h }: Oklch): Rgb {
  const A = c * Math.cos((h * Math.PI) / 180)
  const B = c * Math.sin((h * Math.PI) / 180)
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  ].map((v) => toGamma(Math.min(1, Math.max(0, v)))) as Rgb
}

const inGamut = (o: Oklch): boolean => {
  const A = o.c * Math.cos((o.h * Math.PI) / 180)
  const B = o.c * Math.sin((o.h * Math.PI) / 180)
  const l = (o.l + 0.3963377774 * A + 0.2158037573 * B) ** 3
  const m = (o.l - 0.1055613458 * A - 0.0638541728 * B) ** 3
  const s = (o.l - 0.0894841775 * A - 1.291485548 * B) ** 3
  const lin = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
  ]
  return lin.every((v) => v >= -1e-4 && v <= 1 + 1e-4)
}

/** OKLCH → hex, reduzindo o croma até caber no sRGB (mantém luminosidade e matiz). */
export function oklchToHex(o: Oklch): string {
  let c = o.c
  while (c > 0 && !inGamut({ ...o, c })) c = Math.max(0, c - 0.002)
  return rgbToHex(oklchToRgb({ ...o, c }))
}

/** Luminância relativa (WCAG 2). */
export function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map(toLinear)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

/** Razão de contraste WCAG 2 (1–21). */
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

/** `color-mix` em CSS: `color` com `pct`% de opacidade. */
const alpha = (color: string, pct: number): string =>
  `color-mix(in srgb, ${color} ${pct}%, transparent)`

// ---------------------------------------------------------------------------------------------
// Paleta → tokens.

/** As cores-base de uma combinação; os tokens (estados, translúcidos) derivam delas. */
export interface ThemePalette {
  scheme: ColorScheme
  /** Moldura da janela (atrás das folhas; barra de título nativa). */
  frame: string
  /** Fundo da folha principal (conversa, conteúdo). */
  canvas: string
  /** Cards, campos, controles e item ativo da lista. */
  surface: string
  /** Popovers, menus, modais e toasts. */
  elevated: string
  text: string
  textMuted: string
  accent: string
  /** Destaque legível como texto/ícone sobre o canvas. */
  accentText: string
  /** Texto sobre o destaque cheio. */
  onAccent: string
  /** Ação primária neutra (botão enviar, "novo"). */
  action: string
  onAction: string
  success: string
  warning: string
  danger: string
}

/**
 * Neutros de referência (OpenBot) — esquema escuro e claro, sem tinta. 2026-12-05: o usuário
 * escolheu na própria tela (Wayland) a folha do OpenBot (`#1a1a1a`); a versão mais escura (`#111111`)
 * tinha sido escolhida olhando capturas que o Wayland mostrava mais claras do que eram.
 */
const NEUTRAL = {
  dark: {
    frame: '#0d0d0d',
    canvas: '#1a1a1a',
    surface: '#212121',
    elevated: '#242424',
    text: '#ffffff',
    textMuted: '#979797',
    action: '#f0f0f0',
    onAction: '#141414',
    success: '#31cf76',
    warning: '#ff9412',
    danger: '#ff6069'
  },
  light: {
    frame: '#e8e8eb',
    canvas: '#f5f5f6',
    surface: '#ffffff',
    elevated: '#ffffff',
    text: '#141414',
    textMuted: '#6b6b70',
    action: '#1c1c1e',
    onAction: '#ffffff',
    success: '#187a41',
    warning: '#9c5200',
    danger: '#c0141d'
  }
} as const

/** Mesma luminosidade do neutro, com um pouco do matiz do tema. */
function tint(hex: string, hue: number, chroma: number): string {
  const o = hexToOklch(hex)
  return oklchToHex({ l: o.l, c: chroma, h: hue })
}

/**
 * Preenchimento do destaque com texto BRANCO legível (≥ 3:1 — botões, balão Sólido, switch): cores
 * claras demais (amarelo, verde, ciano, céu) fecham um pouco o tom, mantendo o matiz. Pedido do
 * usuário (2026-12-05): texto e bolinha do switch sempre brancos sobre a cor do tema.
 */
function fillForWhite(hex: string): string {
  let o = hexToOklch(hex)
  let out = hex
  while (contrast(out, '#ffffff') < 3 && o.l > 0.2) {
    o = { ...o, l: o.l - 0.005 }
    out = oklchToHex(o)
  }
  return out
}

/** Leva a luminosidade do destaque até um limite (texto legível sobre o canvas). */
function clampLightness(hex: string, scheme: ColorScheme): string {
  const o = hexToOklch(hex)
  if (scheme === 'dark' && o.l < 0.68) return oklchToHex({ ...o, l: 0.68 })
  if (scheme === 'light' && o.l > 0.5) return oklchToHex({ ...o, l: 0.5 })
  return hex
}

export function themeColor(id: ThemeColorId): (typeof THEME_COLORS)[number] {
  return THEME_COLORS.find((c) => c.id === id) ?? THEME_COLORS.find((c) => c.id === 'blue')!
}

/** A paleta de uma combinação (cor, esquema, tingido). */
export function themePalette(a: AppearanceSettings, scheme: ColorScheme): ThemePalette {
  const n = NEUTRAL[scheme]
  const color = themeColor(a.color)
  const mono = color.id === 'mono'
  const hue = hexToOklch(color.hex).h
  // tinta: croma baixo (o fundo continua neutro de longe, mas "puxa" para a cor)
  const tinted = a.tinted && !mono
  const tc = scheme === 'dark' ? 0.014 : 0.008
  const t = (hex: string, k = 1): string => (tinted ? tint(hex, hue, tc * k) : hex)
  const accent = mono ? n.text : fillForWhite(color.hex)
  const accentText = mono ? n.text : clampLightness(color.hex, scheme)
  // texto sobre o destaque: sempre branco (o preenchimento já garante o contraste); no Grafite o
  // destaque é a cor do texto, então o que vai por cima é a cor da folha
  const onAccent = mono ? n.canvas : '#ffffff'
  return {
    scheme,
    frame: t(n.frame, 0.8),
    canvas: t(n.canvas),
    surface: scheme === 'light' ? n.surface : t(n.surface),
    elevated: scheme === 'light' ? n.elevated : t(n.elevated),
    text: n.text,
    textMuted: t(n.textMuted, 0.6),
    accent,
    accentText,
    onAccent,
    action: n.action,
    onAction: n.onAction,
    success: n.success,
    warning: n.warning,
    danger: n.danger
  }
}

/** Mistura `a` com `pct`% de `b` (equivale a `color-mix(in srgb, a, b pct%)`). */
export function mixHex(a: string, b: string, pct: number): string {
  const x = hexToRgb(a)
  const y = hexToRgb(b)
  const k = pct / 100
  return rgbToHex([0, 1, 2].map((i) => x[i] * (1 - k) + y[i] * k) as Rgb)
}

/**
 * Tokens CSS de uma paleta (`--color-*` do `@theme`, mais sombras e o balão do usuário). Os
 * estados translúcidos (hover, bordas) são `color-mix` sobre o texto — funcionam em qualquer
 * superfície, como no OpenBot.
 */
export function themeTokens(p: ThemePalette, bubbles: BubbleStyle): Record<string, string> {
  const dark = p.scheme === 'dark'
  const bubble =
    bubbles === 'solid'
      ? { bg: p.accent, fg: p.onAccent }
      : bubbles === 'soft'
        ? { bg: mixHex(p.surface, p.accent, dark ? 22 : 14), fg: p.text }
        : { bg: dark ? mixHex(p.surface, p.text, 6) : mixHex(p.canvas, p.text, 7), fg: p.text }
  return {
    '--color-frame': p.frame,
    '--color-bg': p.canvas,
    '--color-surface': p.surface,
    '--color-elevated': p.elevated,
    '--color-control': dark ? mixHex(p.surface, p.text, 1) : p.surface,
    '--color-hover': alpha(p.text, dark ? 6 : 5),
    '--color-active': alpha(p.text, dark ? 10 : 8),
    '--color-border': alpha(p.text, dark ? 8 : 9),
    '--color-border-strong': alpha(p.text, dark ? 13 : 14),
    '--color-fg': p.text,
    '--color-muted': mixHex(p.text, p.textMuted, 55),
    '--color-subtle': p.textMuted,
    '--color-faint': mixHex(p.textMuted, p.canvas, 30),
    '--color-accent': p.accent,
    '--color-accent-strong': p.accentText,
    '--color-accent-soft': alpha(p.accent, dark ? 16 : 12),
    '--color-accent-hover': mixHex(p.accent, p.text, 15),
    '--color-on-accent': p.onAccent,
    '--color-action': p.action,
    '--color-on-action': p.onAction,
    '--color-bubble': bubble.bg,
    '--color-on-bubble': bubble.fg,
    '--color-success': p.success,
    '--color-warning': p.warning,
    '--color-danger': p.danger,
    '--color-overlay': dark ? 'rgb(0 0 0 / 0.5)' : 'rgb(20 20 20 / 0.18)',
    '--color-scrollbar': alpha(p.text, dark ? 14 : 18),
    '--color-scrollbar-hover': alpha(p.text, dark ? 24 : 30),
    '--shadow-popover': dark
      ? `0 0 0 1px ${alpha(p.text, 8)}, 0 12px 32px rgb(0 0 0 / 0.45)`
      : `0 0 0 1px ${alpha(p.text, 9)}, 0 12px 32px rgb(20 20 20 / 0.08)`,
    '--shadow-modal': dark
      ? `0 0 0 1px ${alpha(p.text, 10)}, 0 24px 64px rgb(0 0 0 / 0.55)`
      : `0 0 0 1px ${alpha(p.text, 10)}, 0 24px 64px rgb(20 20 20 / 0.12)`
  }
}

/** Cores da barra de título nativa (`titleBarOverlay`) e do fundo da janela. */
export function windowColors(p: ThemePalette): { background: string; symbol: string } {
  return { background: p.frame, symbol: p.scheme === 'dark' ? '#a1a1a1' : '#3a3a3c' }
}
