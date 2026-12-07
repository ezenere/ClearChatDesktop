// Anéis de progresso da barra do composer (2026-12-04): o do contexto e os da cota da assinatura
// (um dentro do outro — fora a sessão, dentro a semana). Só desenho: a cor vem de `currentColor`
// (classe de quem usa) e cada anel da cota tem a cor do próprio nível.
import { cn } from '../../lib/format'
import { quotaLevel, type QuotaRingsPlan } from '../../lib/quotaRings'

const LEVEL_CLASS = { ok: 'text-subtle', warn: 'text-warning', danger: 'text-danger' } as const

/**
 * Tamanho padrão só quando quem usa não passa um `size-*` (o `cn` não funde classes: com as duas, a
 * que vence é a que vem depois no CSS, não a de quem usa). Na barra do composer os anéis têm 20 px
 * (`size-5`, 2026-12-07 — do tamanho dos itens ao lado); o traço escala junto (viewBox).
 */
const sized = (className: string | undefined, fallback: string): string =>
  cn(/(^|\s)size-/.test(className ?? '') ? null : fallback, className)

function Arc({
  r,
  frac,
  width,
  center
}: {
  r: number
  /** 0–1; null = só o trilho. */
  frac: number | null
  width: number
  center: number
}): React.JSX.Element {
  const c = 2 * Math.PI * r
  const p = Math.max(0, Math.min(1, frac ?? 0))
  return (
    <>
      <circle
        cx={center}
        cy={center}
        r={r}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.2}
        strokeWidth={width}
      />
      {frac != null && (
        <circle
          cx={center}
          cy={center}
          r={r}
          fill="none"
          stroke="currentColor"
          strokeWidth={width}
          strokeLinecap="round"
          strokeDasharray={`${c * p} ${c}`}
          className="transition-[stroke-dasharray] duration-500"
        />
      )}
    </>
  )
}

/** Um anel (contexto; cota sem limite de sessão). `pct` 0–1; null = janela desconhecida. */
export function Ring({
  pct,
  className
}: {
  pct: number | null
  className?: string
}): React.JSX.Element {
  return (
    <svg
      aria-hidden
      viewBox="0 0 14 14"
      className={cn('shrink-0 -rotate-90', sized(className, 'size-3.5'))}
    >
      <Arc r={5.5} frac={pct} width={2} center={7} />
    </svg>
  )
}

/**
 * Cota da assinatura: anel de fora = sessão (ou a única janela), de dentro = semana. Cada um com a
 * cor do próprio nível (≥ 80% aviso, ≥ 95% perigo).
 */
export function QuotaRings({
  plan,
  className
}: {
  plan: QuotaRingsPlan
  className?: string
}): React.JSX.Element {
  const outer = plan.outer.usedPercent
  if (!plan.inner)
    return <Ring pct={outer / 100} className={cn(LEVEL_CLASS[quotaLevel(outer)], className)} />
  const inner = plan.inner.usedPercent
  return (
    <svg
      aria-hidden
      viewBox="0 0 16 16"
      data-testid="quota-rings"
      className={cn('shrink-0 -rotate-90', sized(className, 'size-4'))}
    >
      <g className={LEVEL_CLASS[quotaLevel(outer)]}>
        <Arc r={6.6} frac={outer / 100} width={1.8} center={8} />
      </g>
      <g className={LEVEL_CLASS[quotaLevel(inner)]}>
        <Arc r={3.3} frac={inner / 100} width={1.8} center={8} />
      </g>
    </svg>
  )
}
