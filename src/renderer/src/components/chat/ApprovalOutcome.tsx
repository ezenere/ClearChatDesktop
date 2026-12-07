// Resultado da aprovação no card da tool (ver lib/approvalOutcome.ts):
// - APROVADA (por você, pela lista e/ou pelo Smart-Approve): nada abaixo do card — o selo de status
//   ("ok") vira o gatilho de um tooltip com os detalhes (quem aprovou, a entrada da whitelist ou o
//   motivo do juiz, os sub-comandos com o veredito de cada um). Abre com hover/foco; clique fixa
//   (Esc / clique fora desafixa).
// - NEGADA/BLOQUEADA: faixa compacta de uma linha, visível (por que não rodou), que expande ao clicar.
import * as RT from '@radix-ui/react-tooltip'
import { Ban, Check, ChevronRight, Lock, Plug, ShieldCheck, ShieldX } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { categoryLabel } from '@shared/smartApprove'
import type { MessageMeta } from '@shared/types'
import { cn } from '../../lib/format'
import { useStore } from '../../store'
import { api } from '../../lib/api'
import type { ApprovalOutcome, OutcomeItem } from '../../lib/approvalOutcome'
import { Button } from '../ui/controls'
import { Chip } from '../ui/Chip'
import { C } from '../ui/Tooltip'
import { SmartApproveLine } from './SmartApprove'

const ITEM_BY: Record<OutcomeItem['by'], { text: string; cls: string }> = {
  lists: { text: 'whitelist', cls: 'text-success' },
  smart: { text: 'Smart-Approve', cls: 'text-success' },
  user: { text: 'você', cls: 'text-success' },
  readonly: { text: 'leitura (sempre liberada)', cls: 'text-success' },
  edits: { text: 'aceitar edições na raiz', cls: 'text-success' },
  denied: { text: 'você negou', cls: 'text-danger' },
  blocked: { text: 'blacklist', cls: 'text-danger' }
}

/** Item do registro quando não é um item das Aprovações (tool de conector → "Conector"). */
function ItemTag({ meta }: { meta: MessageMeta }): React.JSX.Element | null {
  if (meta.approval?.item !== 'mcp') return null
  return (
    <Chip testId="approval-item-mcp" icon={<Plug className="size-2.5" />}>
      Conector
    </Chip>
  )
}

/** Detalhes (tooltip do selo ou faixa expandida): título, itens com veredito, juiz. */
export function ApprovalDetails({
  outcome,
  meta,
  hideTitle
}: {
  outcome: ApprovalOutcome
  meta: MessageMeta
  /** Faixa expandida: o título já está na faixa. */
  hideTitle?: boolean
}): React.JSX.Element {
  const approved = outcome.kind === 'approved'
  return (
    <div data-testid="approval-details" className="space-y-2 text-[12px]">
      {!hideTitle && (
        <div
          data-testid="approval-details-title"
          className={cn(
            'flex items-center gap-1.5 font-medium',
            approved ? 'text-success' : 'text-danger'
          )}
        >
          {approved ? <ShieldCheck className="size-3.5" /> : <ShieldX className="size-3.5" />}
          {outcome.title}
          <ItemTag meta={meta} />
        </div>
      )}
      {outcome.items.length > 0 && (
        <ul className="space-y-1">
          {outcome.items.map((it, i) => (
            <li
              key={i}
              data-testid="approval-details-item"
              data-by={it.by}
              className="flex min-w-0 items-start gap-1.5"
            >
              {it.by === 'denied' || it.by === 'blocked' ? (
                <Ban className="mt-0.5 size-3 shrink-0 text-danger" />
              ) : (
                <Check className="mt-0.5 size-3 shrink-0 text-success" />
              )}
              <code className="min-w-0 flex-1 font-mono text-[12px] break-all text-fg">
                {it.text}
              </code>
              <span className={cn('shrink-0 text-[12px]', ITEM_BY[it.by].cls)}>
                {ITEM_BY[it.by].text}
                {it.detail && it.by !== 'user' && <> “{it.detail}”</>}
                {it.detail && it.by === 'user' && <> · {it.detail}</>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {outcome.protectedPath && (
        <p
          data-testid="approval-protected"
          className="flex items-start gap-1 text-[12px] text-warning"
        >
          <Lock className="mt-0.5 size-3 shrink-0" />
          <span>Perguntou porque toca um caminho protegido: {outcome.protectedPath}</span>
        </p>
      )}
      {meta.smartOverride && (
        <p data-testid="smart-override-run" className="text-[12px] text-subtle">
          Executada com a sua liberação (Executar mesmo assim), sem passar pelo Smart-Approve.
        </p>
      )}
      {meta.smartApprove && <SmartApproveLine rec={meta.smartApprove} pending bare />}
    </div>
  )
}

/**
 * Gatilho com os detalhes da aprovação de uma chamada aprovada num tooltip (hover/foco; clique
 * fixa). No card da tool é a bolinha do trilho (`children` = a bolinha).
 */
export function ApprovalBadge({
  outcome,
  meta,
  children,
  triggerClassName,
  status,
  align = 'end'
}: {
  outcome: ApprovalOutcome
  meta: MessageMeta
  children: ReactNode
  /** Troca o visual do gatilho (ex.: a bolinha do trilho — `.step-dot`). */
  triggerClassName?: string
  /** Estado do passo no gatilho (`data-status` — e2e). */
  status?: string
  /** Alinhamento do cartão com o gatilho (a bolinha fica à esquerda: `start`). */
  align?: 'start' | 'end'
}): React.JSX.Element {
  const [hover, setHover] = useState(false)
  const [pinned, setPinned] = useState(false)
  return (
    <RT.Root open={hover || pinned} onOpenChange={setHover} delayDuration={150}>
      <RT.Trigger asChild>
        <button
          type="button"
          data-testid="approval-badge"
          data-approved-by={outcome.by.join(' ')}
          data-status={status}
          aria-label={`${outcome.title} — detalhes da aprovação`}
          aria-expanded={pinned}
          onClick={(e) => {
            e.stopPropagation() // não abre/fecha o card
            setPinned((p) => !p)
          }}
          onKeyDown={(e) => e.stopPropagation()}
          className={
            triggerClassName ??
            '-mx-1 inline-flex shrink-0 cursor-help items-center rounded px-1 py-0.5 hover:bg-hover focus-visible:outline-1 focus-visible:outline-accent'
          }
        >
          {children}
        </button>
      </RT.Trigger>
      <RT.Portal>
        <RT.Content
          side="bottom"
          align={align}
          sideOffset={6}
          collisionPadding={12}
          onEscapeKeyDown={() => setPinned(false)}
          onPointerDownOutside={() => setPinned(false)}
          className="z-[100] max-h-[min(70vh,480px)] w-[min(420px,90vw)] animate-pop-in overflow-y-auto rounded-xl bg-elevated/90 px-3 py-2.5 text-muted shadow-popover backdrop-blur-2xl"
        >
          <ApprovalDetails outcome={outcome} meta={meta} />
        </RT.Content>
      </RT.Portal>
    </RT.Root>
  )
}

/**
 * Faixa compacta (uma linha) de uma chamada negada/bloqueada: o que negou + o motivo cortado;
 * clique expande os detalhes. Rejeição do Smart-Approve: "Executar mesmo assim" à direita.
 */
export function DeniedStrip({
  outcome,
  meta,
  messageId
}: {
  outcome: ApprovalOutcome
  meta: MessageMeta
  messageId: string
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const run = useStore((s) => s.run)
  const sa = meta.smartApprove
  const action =
    outcome.deniedBy === 'smart' && sa ? (
      sa.overridden ? (
        <span data-testid="smart-overridden" className="shrink-0 text-[12px] text-subtle">
          Liberado · o agente pode repetir esta chamada uma vez
        </span>
      ) : (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => void run(() => api.agent.smartOverride(messageId), 'Falha ao liberar')}
        >
          Executar mesmo assim
        </Button>
      )
    ) : null
  return (
    <div data-testid="approval-denied-strip" data-kind={outcome.deniedBy} className="min-w-0">
      <div className="flex min-h-7 items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[13px]"
        >
          <ChevronRight className="step-chevron" data-open={open} />
          {outcome.deniedBy === 'user' ? (
            <Ban className="size-3.5 shrink-0 text-danger" />
          ) : (
            <ShieldX className="size-3.5 shrink-0 text-danger" />
          )}
          <span className="shrink-0 font-medium text-danger">{outcome.title}</span>
          <ItemTag meta={meta} />
          {outcome.deniedBy === 'smart' && sa?.category && (
            <Chip testId="strip-category">{categoryLabel(sa.category)}</Chip>
          )}
          {outcome.reason && (
            <span
              data-testid="approval-denied-reason"
              title={outcome.reason}
              className="min-w-0 truncate text-muted"
            >
              {outcome.deniedBy === 'smart' ? outcome.reason : <C>{outcome.reason}</C>}
            </span>
          )}
        </button>
        {action}
      </div>
      {open && (
        <div className="mt-1 pb-1 pl-[18px]">
          <ApprovalDetails outcome={outcome} meta={meta} hideTitle />
        </div>
      )}
    </div>
  )
}
