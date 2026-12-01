// Cota da assinatura do motor do chat (Claude Code / Antigravity), ao lado do modelo no composer:
// a janela mais usada em destaque, todas no tooltip. Lida do CLI sem gastar cota e atualizada pelos
// turnos (evento `engine-quota`). Só aparece com um provedor-motor.
import { useEffect } from 'react'
import { isEngineKind, providerKind } from '@shared/providerKinds'
import type { EngineQuota } from '@shared/types'
import { api } from '../../lib/api'
import { cn } from '../../lib/format'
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

const levelClass = (pct: number): string =>
  pct >= 95 ? 'text-danger' : pct >= 80 ? 'text-warning' : 'text-subtle'

export function QuotaChip({ providerId }: { providerId: string | null }): React.JSX.Element | null {
  const provider = useStore((s) => s.providers.find((p) => p.id === providerId) ?? null)
  const kind = provider ? providerKind(provider) : null
  const engine = kind && isEngineKind(kind) ? kind : null
  const quota = useStore((s) => (engine ? s.engineQuota[engine] : undefined)) as
    EngineQuota | undefined
  useEffect(() => {
    if (!engine) return
    // o evento atualiza a store; aqui só pede a leitura (cache de 2 min no main)
    void api.engines.quota(engine).catch(() => null)
  }, [engine])
  if (!engine || !quota || !quota.windows.length) return null
  const top = [...quota.windows].sort((a, b) => b.usedPercent - a.usedPercent)[0]
  const name = engine === 'claude-code' ? 'Claude' : 'Antigravity'
  const tip = (
    <div className="max-w-[280px] space-y-1 py-0.5 text-[11.5px] leading-relaxed">
      <div className="font-medium text-fg">Cota da assinatura ({name})</div>
      {quota.windows.map((w) => (
        <div key={w.id} className={levelClass(w.usedPercent)}>
          {w.label}: {Math.round(w.usedPercent)}% usado
          {w.resetsAt ? ` — ${resetText(w.resetsAt)}` : ''}
        </div>
      ))}
      <div className="text-faint">
        lida às{' '}
        {new Date(quota.at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })} ·
        clique para atualizar
      </div>
    </div>
  )
  return (
    <Tip label={tip} side="top">
      <button
        type="button"
        data-testid="quota-chip"
        aria-label={`Cota da assinatura ${name}`}
        onClick={(e) => {
          e.stopPropagation()
          void api.engines.quota(engine, true).catch(() => null)
        }}
        className={cn(
          'no-drag flex h-7 shrink-0 items-center gap-1 rounded-lg px-1.5 text-[11px] whitespace-nowrap tabular-nums transition-colors hover:bg-hover',
          levelClass(top.usedPercent)
        )}
      >
        {top.label} {Math.round(top.usedPercent)}%
      </button>
    </Tip>
  )
}
