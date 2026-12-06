#!/usr/bin/env python3
"""Gera os SVGs-mestre do ícone do ClearChat ("liquid glass").

Arte (2026-12-05): vidro fosco branco puxado para o verde-menta, com bastante desfoque, sobre um feixe
de luz diagonal dispersado como num prisma (núcleo branco, franja quente de um lado e fria do outro,
abrindo em leque de baixo para cima — sem roxo); brilho de borda e de topo como os ícones liquid glass;
a marca (balão de chat, mesmo desenho do Logo.tsx) em branco por cima, com sombra suave e o traço
recortado (deixa ver o vidro).

- build/icon.svg        mestre 1024x1024: squircle com margem de ~10% (grade de ícones do macOS,
                        também ótimo em docks Linux/Windows) e sombra suave.
- --small N OUT         variante para 16–32 px: margem de 1 px, sem sombra externa, marca maior.
- src/renderer/public/favicon.svg   mesma arte sem margem nem sombra.

Uso: python3 scripts/icons/make-svg.py   (depois: scripts/icons/render.sh)
"""
import math
import os

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))

# Marca (mesmo desenho do Logo.tsx, viewBox 24x24): balão de chat + uma linha de texto.
BUBBLE = (
    'M5 7.5A2.5 2.5 0 0 1 7.5 5h9A2.5 2.5 0 0 1 19 7.5v6a2.5 2.5 0 0 1-2.5 2.5H11'
    'l-3.6 2.7a.6.6 0 0 1-.96-.48V16A2.5 2.5 0 0 1 5 13.5v-6Z'
)
# Caixa do balão no viewBox 24: x 5..19, y 5..18.92
BUBBLE_BOX = (5.0, 5.0, 19.0, 18.92)

# Dispersão de prisma (de um lado ao outro da largura do feixe): fio de vermelho, laranja e âmbar, um
# núcleo de luz branca, ciano e um fio de azul. Sem roxo nem faixas iguais (não lê como bandeira).
SPECTRUM = [
    (0.00, '#ff5a4f'),
    (0.10, '#ff8c2e'),
    (0.24, '#ffc43d'),
    (0.38, '#fff1b8'),
    (0.50, '#ffffff'),
    (0.62, '#c8f3ff'),
    (0.78, '#2ec4ff'),
    (1.00, '#2f6bff'),
]


def squircle(cx: float, cy: float, half: float, n: float = 5.0, steps: int = 720) -> str:
    """Superelipse |x|^n + |y|^n = 1 (forma 'continuous corner' de docks modernos)."""
    pts = []
    for i in range(steps):
        t = 2 * math.pi * i / steps
        c, s = math.cos(t), math.sin(t)
        x = cx + half * math.copysign(abs(c) ** (2 / n), c)
        y = cy + half * math.copysign(abs(s) ** (2 / n), s)
        pts.append(f'{x:.2f} {y:.2f}')
    return 'M' + ' L'.join(pts) + ' Z'


def make(
    size: int,
    margin: float,
    bubble_frac: float,
    line_w: float,
    shadow: bool,
    n: float,
    band_frac: float = 0.40,
    blur_frac: float = 0.040,
    logo_shadow: float = 0.30,
    spread: float = 0.25,
) -> str:
    half = size * (1 - 2 * margin) / 2
    cx = cy = size / 2
    body = squircle(cx, cy, half, n)
    body_w = 2 * half
    top, bottom, left = cy - half, cy + half, cx - half
    x0, y0, x1, y1 = BUBBLE_BOX
    scale = body_w * bubble_frac / (x1 - x0)
    # centro óptico: caixa do balão centrada, levemente acima (o rabinho pesa embaixo)
    bx = cx - scale * (x0 + x1) / 2
    by = cy - scale * (y0 + y1) / 2 + body_w * 0.01

    # feixe: leque comprido no centro, girado na diagonal (de baixo à esquerda para cima à direita).
    # `spread` = largura na entrada (embaixo) em fração da largura na saída (em cima): a luz entra
    # quase branca e as cores se separam conforme o feixe abre. O espectro corre na largura.
    band_w = body_w * band_frac
    band_l = body_w * 2.0
    w_in = band_w * spread
    hl, hw, hi = band_l / 2, band_w / 2, w_in / 2
    wedge = f'M{-hl:.1f} {-hi:.1f} L{hl:.1f} {-hw:.1f} L{hl:.1f} {hw:.1f} L{-hl:.1f} {hi:.1f} Z'
    stops = ''.join(f'<stop offset="{o}" stop-color="{c}"/>' for o, c in SPECTRUM)
    blur = body_w * blur_frac
    rim = max(1.0, body_w * 0.011)

    outer = ''
    if shadow:
        outer = f'''
    <filter id="shadow" x="-20%" y="-20%" width="140%" height="150%">
      <feGaussianBlur in="SourceAlpha" stdDeviation="{size * 0.016:.1f}"/>
      <feOffset dy="{size * 0.014:.1f}"/>
      <feComponentTransfer><feFuncA type="linear" slope="0.30"/></feComponentTransfer>
      <feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>'''
    body_filter = ' filter="url(#shadow)"' if shadow else ''
    return f'''<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" viewBox="0 0 {size} {size}">
  <title>ClearChat</title>
  <defs>
    <clipPath id="clip"><path d="{body}"/></clipPath>
    <linearGradient id="glass" x1="{left:.1f}" y1="{top:.1f}" x2="{left + body_w:.1f}" y2="{bottom:.1f}" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#fbfffd"/>
      <stop offset="0.55" stop-color="#eef8f3"/>
      <stop offset="1" stop-color="#dcefe6"/>
    </linearGradient>
    <linearGradient id="spectrum" x1="0" y1="{-band_w / 2:.1f}" x2="0" y2="{band_w / 2:.1f}" gradientUnits="userSpaceOnUse">{stops}</linearGradient>
    <filter id="frost" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur stdDeviation="{blur:.1f}"/>
    </filter>
    <radialGradient id="sheen" cx="{cx - half * 0.25:.1f}" cy="{top + half * 0.05:.1f}" r="{half * 1.15:.1f}" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.75"/>
      <stop offset="0.45" stop-color="#ffffff" stop-opacity="0.22"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="rim" x1="{left:.1f}" y1="{top:.1f}" x2="{left + body_w:.1f}" y2="{bottom:.1f}" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#ffffff" stop-opacity="1"/>
      <stop offset="0.35" stop-color="#ffffff" stop-opacity="0.35"/>
      <stop offset="0.65" stop-color="#ffffff" stop-opacity="0.15"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0.85"/>
    </linearGradient>
    <linearGradient id="depth" x1="0" y1="{top:.1f}" x2="0" y2="{bottom:.1f}" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#1d6b52" stop-opacity="0"/>
      <stop offset="1" stop-color="#1d6b52" stop-opacity="0.22"/>
    </linearGradient>
    <filter id="edge" x="-10%" y="-10%" width="120%" height="120%">
      <feGaussianBlur stdDeviation="{body_w * 0.018:.1f}"/>
    </filter>
    <filter id="logoShadow" x="-30%" y="-30%" width="160%" height="170%">
      <feDropShadow dx="0" dy="{0.45:.2f}" stdDeviation="{0.55:.2f}" flood-color="#0c3b2c" flood-opacity="{logo_shadow}"/>
    </filter>
    <mask id="mark" maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24">
      <path d="{BUBBLE}" fill="#ffffff"/>
      <path d="M9 10.5h6" stroke="#000000" stroke-width="{line_w}" stroke-linecap="round"/>
    </mask>{outer}
  </defs>
  <g{body_filter}>
    <path d="{body}" fill="url(#glass)"/>
  </g>
  <g clip-path="url(#clip)">
    <g filter="url(#frost)">
      <g transform="translate({cx:.1f} {cy:.1f}) rotate(-40)">
        <path d="{wedge}" fill="url(#spectrum)"/>
      </g>
    </g>
    <rect width="{size}" height="{size}" fill="#f1fbf6" opacity="0.16"/>
    <rect width="{size}" height="{size}" fill="url(#depth)"/>
    <rect width="{size}" height="{size}" fill="url(#sheen)"/>
    <path d="{body}" fill="none" stroke="#ffffff" stroke-opacity="0.55" stroke-width="{body_w * 0.05:.1f}" filter="url(#edge)"/>
    <path d="{body}" fill="none" stroke="url(#rim)" stroke-width="{rim * 2:.2f}"/>
  </g>
  <g transform="translate({bx:.2f} {by:.2f}) scale({scale:.4f})" filter="url(#logoShadow)">
    <rect width="24" height="24" fill="#ffffff" mask="url(#mark)"/>
  </g>
</svg>
'''


def small(px: int) -> str:
    """Variante p/ tamanhos pequenos: margem de exatamente 1 px (bordas alinhadas à grade), marca
    maior, feixe um pouco mais largo e menos desfoque (as cores precisam aparecer em 16 px)."""
    return make(
        1024,
        margin=1 / px,
        bubble_frac=0.64,
        line_w=2.1,
        shadow=False,
        n=4.2,
        band_frac=0.50,
        blur_frac=0.03,
        logo_shadow=0.45,
    )


def main() -> None:
    import sys

    if len(sys.argv) == 4 and sys.argv[1] == '--small':
        with open(sys.argv[3], 'w') as f:
            f.write(small(int(sys.argv[2])))
        return
    out = os.path.join(ROOT, 'build')
    with open(os.path.join(out, 'icon.svg'), 'w') as f:
        f.write(make(1024, margin=0.098, bubble_frac=0.56, line_w=1.6, shadow=True, n=5.0))
    # Favicon + <Logo> do renderer (Logo.tsx usa este arquivo): mesma arte sem margem nem sombra, com a
    # marca e a faixa um pouco maiores (no app aparece com 18–44 px).
    pub = os.path.join(ROOT, 'src', 'renderer', 'public')
    os.makedirs(pub, exist_ok=True)
    with open(os.path.join(pub, 'favicon.svg'), 'w') as f:
        f.write(
            make(
                256,
                margin=0.0,
                bubble_frac=0.62,
                line_w=1.9,
                shadow=False,
                n=4.6,
                band_frac=0.44,
                blur_frac=0.035,
                logo_shadow=0.40,
            )
        )


if __name__ == '__main__':
    main()
