// Cota da assinatura do motor do chat (Claude Code / Antigravity) no composer, logo depois do gasto
// do chat (2026-12-04): só os anéis — fora a sessão (5 h / dia), dentro a semana; só semanal/
// mensal → um anel. Todas as janelas no tooltip e no aria-label. Lida sem gastar cota e atualizada
// pelos turnos (evento `engine-quota`). Assinatura ChatGPT (2026-12-07): os mesmos anéis, pela
// leitura de uso do plano e pelo que as respostas trazem; a última leitura fica guardada (main) e
// aparece ao reabrir o app como "lida há …".
// 2026-12-07 ("o uso só aparece depois de mandar mensagem"): a leitura é pedida ao abrir o chat, ao
// voltar para a janela, ao abrir o seletor de modelo e a lista de provedores (cache de 2 min no main).
// `ProviderQuota`: os mesmos anéis no cabeçalho do provedor no seletor de modelo.
// `ProviderUsageLine`: anéis + texto curto na linha do provedor (Configurações → Provedores).
import type { Provider } from '@shared/types'
import { cn } from '../../lib/format'
import { quotaAge, quotaLevel, quotaRings, quotaSummary } from '../../lib/quotaRings'
import { refreshEngineQuota, useEngineQuota, type EngineQuotaInfo } from '../../lib/useEngineQuota'
import { QuotaRings } from '../ui/ProgressRing'
import { useChatEnv } from '../../lib/chatEnv'
import { useStore } from '../../store'
import { Tip } from '../ui/Tooltip'

const resetText = (t?: number): string => {
  if (!t) return ''
  const d = new Date(t)
  const sameDay = d.toDateString() === new Date().toDateString()
  return sameDay
    ? `renova às ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
    : `renova ${d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit' })} ${d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}`
}

/** "lida às 21:10" (há menos de 2 min) ou "lida há 3 h (às 18:02)". */
function readText(at: number): string {
  const hm = new Date(at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
  return Date.now() - at < 2 * 60_000 ? `lida às ${hm}` : `lida ${quotaAge(at)} (às ${hm})`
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
        {readText(info.quota.at)}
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
  const { remote } = useChatEnv()
  const loadHostEnv = useStore((s) => s.loadHostEnv)
  const plan = info ? quotaRings(info.quota.windows) : null
  if (!info || !plan) return null
  const worst = Math.max(plan.outer.usedPercent, plan.inner?.usedPercent ?? 0)
  // chat remoto: a cota é a do host (a última leitura dele); o clique pede o ambiente de novo
  const hint = remote ? `no ${remote.hostName} · clique para atualizar` : 'clique para atualizar'
  return (
    <Tip label={<QuotaDetails info={info} hint={hint} />} side="top">
      <button
        type="button"
        data-testid="quota-chip"
        data-outer={Math.round(plan.outer.usedPercent)}
        data-inner={plan.inner ? Math.round(plan.inner.usedPercent) : undefined}
        aria-label={ariaText(info)}
        onClick={(e) => {
          e.stopPropagation()
          if (remote) void loadHostEnv(remote.chatId, true)
          else refreshEngineQuota(info.engine, info.providerId)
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

/**
 * Uso da assinatura na linha do provedor (Configurações → Provedores): anéis 14 px + texto curto
 * ("5 h: 100% · volta às 21:50 · semana: 9%"), 12 px `subtle` (a cor do nível fica nos anéis).
 * Provedor por API, sem leitura ou sem janelas → nada.
 */
export function ProviderUsageLine({ provider }: { provider: Provider }): React.JSX.Element | null {
  const info = useEngineQuota(provider.id)
  const plan = info ? quotaRings(info.quota.windows) : null
  if (!info || !plan) return null
  return (
    <span
      data-testid="provider-usage"
      data-provider={provider.name}
      data-outer={Math.round(plan.outer.usedPercent)}
      aria-label={ariaText(info)}
      title={readText(info.quota.at)}
      className="mt-1 flex min-w-0 items-center gap-1.5 text-[12px] leading-[18px] text-subtle"
    >
      <QuotaRings plan={plan} className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate tabular-nums">{quotaSummary(info.quota)}</span>
    </span>
  )
}
