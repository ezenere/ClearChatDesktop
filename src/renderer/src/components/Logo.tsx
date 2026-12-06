import { cn } from '../lib/format'

// Mesma arte do ícone do app ("liquid glass": vidro menta sobre uma faixa diagonal de arco-íris, marca
// branca por cima — build/icon.svg), sem margem. Fonte única: o favicon do renderer
// (src/renderer/public/favicon.svg), gerado por scripts/icons/make-svg.py — mudou a arte, rode
// `npm run icons`. A sombra leve separa o vidro claro da moldura no tema claro.
const SRC = './favicon.svg'

export function Logo({ className }: { className?: string }): React.JSX.Element {
  return (
    <img
      src={SRC}
      alt=""
      aria-hidden
      draggable={false}
      className={cn('shrink-0 drop-shadow-[0_1px_2px_rgb(0_0_0/0.22)] select-none', className)}
    />
  )
}
