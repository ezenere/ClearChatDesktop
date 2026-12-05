// Smart-Approve no chat: linha compacta da avaliação do juiz (cards de tool e de aprovação) e o (i)
// com a request exata enviada ao juiz.
import { ShieldAlert, ShieldCheck, ShieldQuestion, ShieldX } from 'lucide-react'
import { categoryLabel } from '@shared/smartApprove'
import type { SmartApproveRecord } from '@shared/types'
import { cn, formatCost, formatDuration, formatTokens } from '../../lib/format'
import { useStore } from '../../store'
import { api } from '../../lib/api'
import { Button } from '../ui/controls'
import { Chip } from '../ui/Chip'
import { ModelLabel } from '../ui/ModelLabel'
import { ApiInfo, C } from '../ui/Tooltip'

const FALLBACK_LABEL: Record<NonNullable<SmartApproveRecord['fallback']>, string> = {
  timeout: 'tempo esgotado',
  error: 'erro na chamada',
  ambiguous: 'resposta ambígua'
}

export function SmartApproveInfo({ rec }: { rec: SmartApproveRecord }): React.JSX.Element {
  return (
    <ApiInfo
      title="Chamada ao Smart-Approve"
      side="left"
      code={rec.request ? JSON.stringify(rec.request, null, 2) : undefined}
      codeLabel="Request exata (POST; key mascarada):"
      wide
    >
      <p>
        Uma request <strong className="text-fg">separada</strong>, só para julgar esta chamada: não
        entra no histórico do chat nem no contexto do agente. System = prompt do Smart-Approve; a
        mensagem <C>{'role: "user"'}</C> é o template com os placeholders preenchidos.
      </p>
      {rec.decision === 'reject' && (
        <p>
          Ao agente vai só o resultado <C>{'role: "tool"'}</C>:{' '}
          <C>Rejeitado pelo Smart-Approve (modelo): motivo</C>.
        </p>
      )}
      {rec.wouldReject && (
        <p>
          O juiz respondeu o rótulo de negar; com “O juiz pode negar” desligado, a decisão ficou com
          você (o motivo aparece como dica).
        </p>
      )}
      {rec.judged && rec.judged.length > 0 && (
        <p>
          Avaliou só o que as listas não decidiram: <C>{rec.judged.join(' · ')}</C>.
        </p>
      )}
      {!!(rec.usage?.cachedTokens || rec.usage?.cacheWriteTokens) && (
        <p data-testid="smart-cache-usage" className="text-[12px] text-subtle tabular-nums">
          cache: {formatTokens(rec.usage.cachedTokens ?? 0)} lidos ·{' '}
          {formatTokens(rec.usage.cacheWriteTokens ?? 0)} escritos
        </p>
      )}
      {rec.error && <p className="text-warning">{rec.error}</p>}
      {rec.response != null && (
        <div>
          <div className="mb-1 text-[12px] text-subtle">Resposta do juiz:</div>
          <pre className="step-block max-h-40">{rec.response || '(vazia)'}</pre>
        </div>
      )}
    </ApiInfo>
  )
}

/** Custo + duração do juiz ("$0.0001 · 820ms"). */
function costText(rec: SmartApproveRecord): string {
  return [formatCost(rec.usage?.cost), formatDuration(rec.durationMs)].filter(Boolean).join(' · ')
}

/**
 * Linha do card de tool. `messageId` (resultado) habilita "Executar mesmo assim" nas rejeições.
 * `pending` = card de aprovação aberto (o juiz pediu a decisão do usuário).
 */
export function SmartApproveLine({
  rec,
  messageId,
  pending,
  bare
}: {
  rec: SmartApproveRecord
  messageId?: string
  pending?: boolean
  /** Dentro de um passo/aprovação: sem padding nem fundo próprios (o contêiner já espaça). */
  bare?: boolean
}): React.JSX.Element {
  const run = useStore((s) => s.run)
  const head =
    rec.decision === 'approve'
      ? { icon: ShieldCheck, text: 'Liberado pelo Smart-Approve', cls: 'text-success' }
      : rec.decision === 'reject'
        ? { icon: ShieldX, text: 'Negado pelo Smart-Approve', cls: 'text-danger' }
        : rec.fallback
          ? {
              icon: ShieldAlert,
              text: `Smart-Approve não decidiu (${FALLBACK_LABEL[rec.fallback]})`,
              cls: 'text-warning'
            }
          : {
              icon: ShieldQuestion,
              text: 'Smart-Approve sugeriu perguntar',
              cls: 'text-warning'
            }
  const Icon = head.icon
  const reason = (rec.fallback ? rec.error : rec.reason) ?? ''
  const meta = costText(rec)
  const action =
    rec.decision === 'reject' && messageId ? (
      rec.overridden ? (
        <span data-testid="smart-overridden" className="shrink-0 pt-px text-[12px] text-subtle">
          Liberado · o agente pode repetir esta chamada uma vez
        </span>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          className="-mt-0.5"
          onClick={() => void run(() => api.agent.smartOverride(messageId), 'Falha ao liberar')}
        >
          Executar mesmo assim
        </Button>
      )
    ) : null
  return (
    <div
      data-testid="smart-approve-line"
      data-decision={rec.decision}
      className={cn(!bare && 'px-3.5 py-2', !pending && !bare && 'border-t border-border')}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px]">
        <Icon className={cn('size-3.5 shrink-0', head.cls)} />
        <span className={cn('shrink-0 font-medium', head.cls)}>{head.text}</span>
        <span className="shrink-0 text-faint">·</span>
        <ModelLabel
          providerId={rec.providerId}
          model={rec.model}
          short
          className="max-w-full shrink-0 text-[12px] text-muted"
        />
        {meta && (
          <span className="shrink-0 text-[12px] whitespace-nowrap text-faint tabular-nums">
            · {meta}
          </span>
        )}
        <SmartApproveInfo rec={rec} />
        {rec.category && (
          <Chip
            testId="smart-category"
            data={{ category: rec.category }}
            tip="Categoria dada pelo juiz"
          >
            {categoryLabel(rec.category)}
          </Chip>
        )}
        {rec.wouldReject && (
          <Chip
            tone="warning"
            testId="smart-would-reject"
            tip="O juiz respondeu negar, mas “O juiz pode negar” está desligado (configurações do chat → Tools → Smart-Approve → Avançado): a decisão fica com você."
          >
            teria negado
          </Chip>
        )}
      </div>
      {rec.judged && rec.judged.length > 0 && rec.decision !== 'approve' && (
        <p
          className="mt-0.5 truncate pl-5 font-mono text-[12px] text-subtle"
          title={rec.judged.join('\n')}
        >
          avaliou: {rec.judged.join(' · ')}
        </p>
      )}
      {(reason || action) && (
        <div className="mt-1 flex min-w-0 items-start gap-3 pl-5">
          <p
            data-testid="smart-approve-reason"
            className="line-clamp-3 min-w-0 flex-1 text-[12px] leading-relaxed text-muted"
          >
            {reason}
          </p>
          {action}
        </div>
      )}
    </div>
  )
}
