// Cota da assinatura do motor do chat (Claude Code / Antigravity) no composer, logo depois do gasto
// do chat (2026-12-04): só os anéis — fora a sessão (5 h / dia), dentro a semana; só semanal/
// mensal → um anel. Todas as janelas no tooltip e no aria-label. Lida do CLI sem gastar cota e atualizada pelos
// turnos (evento `engine-quota`). Só aparece com um provedor-motor que respondeu. Assinatura
// ChatGPT (2026-12-07): os mesmos anéis, com o que as respostas trazem (cabeçalhos de cota, limite
// atingido) — aparece depois do 1º turno que trouxer algo.
// `ProviderQuota`: os mesmos anéis no cabeçalho do provedor no seletor de modelo.
import { cn } from '../../lib/format'
import { quotaLevel, quotaRings } from '../../lib/quotaRings'
import { refreshEngineQuota, useEngineQuota, type EngineQuotaInfo } from '../../lib/useEngineQuota'
import { QuotaRings } from '../ui/ProgressRing'
import { Tip } from '../ui/Tooltip'

const resetText = (t?: number): string => {
  if (!t) return ''
  const d = new Date(t)
  const sameDay = d.toDateString() === new Date().toDateString()
  return sameDay
    ? `renova às ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
    : `renova ${d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' })} ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
}

const TEXT_CLASS = { ok: 'text-subtle', warn: 'text-warning', danger: 'text-danger' } as const

/** Texto do tooltip: cada janela, qual anel ela é e quando renova. */
function QuotaDetails({ info, hint }: { info: EngineQuotaInfo; hint?: string }): React.JSX.Element {
  const plan = quotaRings(info.quota.windows)
  const ring = (id: string): string =>
    plan?.inner
      ? id === plan.outer.id
        ? ' (anel de fora)'
        : id === plan.inner.id
          ? ' (anel de dentro)'
          : ''
      : ''
  return (
    <div className="max-w-[300px] space-y-1 py-0.5 text-[12px] leading-relaxed">
      <div className="font-medium text-fg">Cota da assinatura ({info.name})</div>
      {info.quota.windows.map((w) => (
        <div key={w.id} className={TEXT_CLASS[quotaLevel(w.usedPercent)]}>
          {w.label}: {Math.round(w.usedPercent)}% usado
          {w.resetsAt ? ` — ${resetText(w.resetsAt)}` : ''}
          <span className="text-faint">{ring(w.id)}</span>
        </div>
      ))}
      <div className="text-faint">
        lida às{' '}
        {new Date(info.quota.at).toLocaleTimeString('pt-BR', {
          hour: '2-digit',
          minute: '2-digit'
        })}
        {hint ? ` · ${hint}` : ''}
      </div>
    </div>
  )
}

const ariaText = (info: EngineQuotaInfo): string =>
  `Cota da assinatura ${info.name}: ${info.quota.windows
    .map((w) => `${w.label} ${Math.round(w.usedPercent)}%`)
    .join(' · ')}`

export function QuotaChip({ providerId }: { providerId: string | null }): React.JSX.Element | null {
  const info = useEngineQuota(providerId)
  const plan = info ? quotaRings(info.quota.windows) : null
  if (!info || !plan) return null
  const worst = Math.max(plan.outer.usedPercent, plan.inner?.usedPercent ?? 0)
  return (
    <Tip
      label={
        <QuotaDetails
          info={info}
          // ChatGPT: sem leitura grátis — a cota vem das respostas (o clique só relê o que há)
          hint={info.engine === 'chatgpt' ? 'atualizada a cada resposta' : 'clique para atualizar'}
        />
      }
      side="top"
    >
      <button
        type="button"
        data-testid="quota-chip"
        data-outer={Math.round(plan.outer.usedPercent)}
        data-inner={plan.inner ? Math.round(plan.inner.usedPercent) : undefined}
        aria-label={ariaText(info)}
        onClick={(e) => {
          e.stopPropagation()
          refreshEngineQuota(info.engine, info.providerId)
        }}
        className={cn(
          'no-drag flex h-7 min-w-7 shrink-0 items-center justify-center rounded-full px-1 hover:bg-hover',
          TEXT_CLASS[quotaLevel(worst)]
        )}
      >
        <QuotaRings plan={plan} className="size-5" />
      </button>
    </Tip>
  )
}

/** Anéis da cota no cabeçalho do provedor (seletor de modelo) — só com o motor respondendo. */
export function ProviderQuota({ providerId }: { providerId: string }): React.JSX.Element | null {
  const info = useEngineQuota(providerId)
  const plan = info ? quotaRings(info.quota.windows) : null
  if (!info || !plan) return null
  return (
    <Tip label={<QuotaDetails info={info} />} side="right">
      <span
        data-testid="provider-quota"
        role="img"
        aria-label={ariaText(info)}
        className="ml-1 inline-flex shrink-0 items-center"
      >
        <QuotaRings plan={plan} className="size-3.5" />
      </span>
    </Tip>
  )
}
