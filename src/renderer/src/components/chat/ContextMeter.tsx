import { Gauge, Layers, X } from 'lucide-react'
import { useState } from 'react'
import type { Chat, Session } from '@shared/types'
import { cn, formatTokens } from '../../lib/format'
import { useContextInfo } from '../../lib/useContextInfo'
import { isBusy, useStore } from '../../store'
import { Button, IconButton } from '../ui/controls'
import { Ring } from '../ui/ProgressRing'
import { Tip } from '../ui/Tooltip'

const fmtInt = (n: number): string => n.toLocaleString('pt-BR')

function levelClass(pct: number | null, threshold: number): string {
  if (pct == null) return 'text-subtle'
  if (pct >= threshold) return 'text-danger'
  if (pct >= 0.7) return 'text-warning'
  return 'text-subtle'
}

/**
 * Medidor compacto: só o anel, logo depois da pílula do modelo (2026-12-04 — os números ficam no
 * tooltip e no aria-label; antes "Contexto ◯"). Clique → seção Contexto das configurações do chat.
 */
export function ContextMeter({
  chat,
  session,
  className
}: {
  chat: Chat
  session: Session
  className?: string
}): React.JSX.Element | null {
  const info = useContextInfo(chat, session)
  const focusConfig = useStore((s) => s.focusConfig)
  const { usage, window, pct, threshold } = info
  if (!usage) return null
  const u = usage.usage
  const tip = (
    <div className="max-w-[300px] space-y-1 py-0.5 text-[12px] leading-relaxed">
      <div className="font-medium text-fg">
        Contexto {usage.estimated ? '(estimativa pós-compactação)' : 'em uso'}
        {window ? ` · ${Math.round((pct ?? 0) * 100)}% da janela` : ''}
      </div>
      <div className="text-muted">
        {fmtInt(usage.used)} tokens
        {u ? ` = ${fmtInt(u.promptTokens)} entrada + ${fmtInt(u.completionTokens)} resposta` : ''}
      </div>
      {u?.cachedTokens ? (
        <div className="text-muted">{fmtInt(u.cachedTokens)} lidos do cache</div>
      ) : null}
      <div className="text-muted">
        {window
          ? `Janela: ${fmtInt(window)} tokens (${info.source === 'override' ? 'definida no chat' : 'do modelo'})`
          : 'Janela desconhecida — clique para definir'}
      </div>
      {window && (
        <div className="text-subtle">
          Sugere compactar a partir de {Math.round(threshold * 100)}%
          {session.depth > 0 || chat.config.autoCompact
            ? ` (${session.depth > 0 ? 'subagente: ' : ''}automático${
                info.autoThreshold !== threshold
                  ? ` em ${Math.round(info.autoThreshold * 100)}%`
                  : ''
              })`
            : ''}
        </div>
      )}
    </div>
  )
  return (
    <Tip label={tip} side="top">
      <button
        type="button"
        data-testid="context-meter"
        aria-label={
          window
            ? `Contexto em uso: ${usage.estimated ? '~' : ''}${formatTokens(usage.used)} de ${formatTokens(window)} (${Math.round((pct ?? 0) * 100)}%)`
            : `Contexto em uso: ${formatTokens(usage.used)} tokens (janela desconhecida)`
        }
        data-used={usage.used}
        data-window={window ?? undefined}
        data-pct={pct != null ? Math.round(pct * 100) : undefined}
        data-estimated={usage.estimated || undefined}
        onClick={(e) => {
          e.stopPropagation()
          // janela desconhecida ("definir janela") → abre direto os ajustes de janela/compactação
          focusConfig(window ? 'contexto' : 'contexto-janela')
        }}
        className={cn(
          'no-drag flex size-7 shrink-0 items-center justify-center rounded-full hover:bg-hover',
          levelClass(pct, threshold),
          className
        )}
      >
        {/* anel de 20 px (2026-12-07 — "do tamanho dos itens ao lado"; era 14) no botão de 28 */}
        <Ring pct={pct} className="size-5" />
      </button>
    </Tip>
  )
}

/** Banner discreto acima do composer quando o contexto passa do limite. */
export function CompactBanner({
  chat,
  session
}: {
  chat: Chat
  session: Session
}): React.JSX.Element | null {
  const info = useContextInfo(chat, session)
  const compacting = useStore((s) => s.compactions[session.id])
  const compact = useStore((s) => s.compact)
  const [dismissed, setDismissed] = useState<number | null>(null)
  const busy = isBusy(session.status)
  const { pct, usage } = info
  if (compacting || pct == null || pct < info.threshold || !info.canCompact) return null
  if (usage && dismissed === usage.used) return null
  return (
    <div
      data-testid="compact-banner"
      data-stack-extra
      className="stack-card stack-card-warning mb-2 flex min-h-10 animate-slide-up items-center gap-2.5 py-1 pr-1.5 pl-3 text-[13px]"
    >
      <Gauge className="size-3.5 shrink-0 text-warning" />
      <span className="min-w-0 flex-1 truncate text-fg">
        Contexto em {Math.round(pct * 100)}%
        <span className="text-subtle">
          {' '}
          —{' '}
          {busy
            ? 'compacta no próximo passo do agente'
            : 'resuma a conversa para continuar com folga'}
        </span>
      </span>
      <Button
        size="sm"
        variant="secondary"
        icon={<Layers className="size-3.5 text-warning" />}
        onClick={() => void compact(session.id)}
      >
        Compactar conversa
      </Button>
      <IconButton size="sm" label="Dispensar" onClick={() => setDismissed(usage?.used ?? null)}>
        <X />
      </IconButton>
    </div>
  )
}
