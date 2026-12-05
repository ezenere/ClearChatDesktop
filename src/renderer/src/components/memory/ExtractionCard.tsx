// Card da extração de memórias (mensagem só de exibição `meta.kind: 'memory-extraction'`): contagem,
// lista de mudanças (links), modelo/custo, (i) com a request exata. Não é enviado à API.
import { BrainCircuit, ChevronRight, CircleAlert, Trash2 } from 'lucide-react'
import { useState } from 'react'
import type { StoredMessage } from '@shared/types'
import { api } from '../../lib/api'
import { formatTime, formatFullDateTime } from '../../lib/dates'
import { cn, formatCost, formatTokens } from '../../lib/format'
import { extractionCounts, extractionOf } from '../../lib/memory'
import { useStore } from '../../store'
import { ExtractionMessageInfo } from '../apiDocs'
import { ModelLabel } from '../ui/ModelLabel'
import { IconButton } from '../ui/controls'
import { ConfirmDelete } from '../chat/ConfirmDelete'
import { Tip } from '../ui/Tooltip'
import { MemoryChangeChips } from './MemoryToolCard'

export function ExtractionCard({
  msg,
  canEdit
}: {
  msg: StoredMessage
  canEdit: boolean
}): React.JSX.Element | null {
  const ex = extractionOf(msg.meta)
  const cols = useStore((s) => s.memoryCollections)
  const run = useStore((s) => s.run)
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState(false)
  if (!ex) return null
  const failed = !!ex.error
  const total = ex.created + ex.updated + ex.deleted
  const cost = formatCost(ex.usage?.cost)
  const tokens = ex.usage ? ex.usage.promptTokens + ex.usage.completionTokens : 0
  return (
    <div
      data-testid="memory-extraction-card"
      data-failed={failed || undefined}
      className="group/msg chat-step my-2 animate-slide-up"
      onMouseLeave={() => setConfirm(false)}
    >
      <div className="step-head pl-0">
        <button
          type="button"
          aria-expanded={open}
          disabled={total === 0}
          onClick={() => setOpen((o) => !o)}
          className="flex min-w-0 flex-1 items-center gap-2 self-stretch pl-2 text-left"
        >
          <ChevronRight
            className={cn('step-chevron', total === 0 && 'opacity-0')}
            data-open={open}
          />
          {failed ? (
            <CircleAlert className="step-icon text-danger" />
          ) : (
            <BrainCircuit className="step-icon" />
          )}
          <span className="step-name">Extração de memórias</span>
          <span
            data-testid="memory-extraction-summary"
            className={cn('min-w-0 flex-1 truncate', failed ? 'text-danger' : 'text-subtle')}
          >
            · {failed ? 'falhou' : total ? extractionCounts(ex) : 'nada novo para gravar'}
            <span className="text-faint">
              {' '}
              · {ex.trigger === 'compaction' ? 'após compactar' : 'manual'}
            </span>
          </span>
        </button>
        <span className="flex shrink-0 items-center gap-1.5">
          {ex.model && (
            <ModelLabel
              providerId={ex.providerId}
              model={ex.model}
              short
              className="step-meta max-w-[170px]"
            />
          )}
          {(cost || tokens > 0) && (
            <Tip
              label={
                ex.usage
                  ? `${formatTokens(ex.usage.promptTokens)} entrada · ${formatTokens(ex.usage.completionTokens)} saída${cost ? ` · ${cost}` : ''}`
                  : ''
              }
            >
              <span className="step-meta">{cost ?? `${formatTokens(tokens)} tok`}</span>
            </Tip>
          )}
          <ExtractionMessageInfo extraction={ex} side="left" />
          {canEdit &&
            (confirm ? (
              <ConfirmDelete
                question="Apagar card?"
                onCancel={() => setConfirm(false)}
                onConfirm={() =>
                  void run(() => api.messages.delete(msg.id), 'Erro ao apagar o card')
                }
              />
            ) : (
              <IconButton
                size="xs"
                label="Apagar card (as memórias continuam)"
                aria-label="Apagar card da extração"
                onClick={() => setConfirm(true)}
                tone="danger"
                className="opacity-0 group-hover/msg:opacity-100 focus-visible:opacity-100"
              >
                <Trash2 />
              </IconButton>
            ))}
          <Tip label={`${formatFullDateTime(msg.createdAt)} · só exibição — não é enviado à API`}>
            <span className="step-meta">{formatTime(msg.createdAt)}</span>
          </Tip>
        </span>
      </div>
      {(failed || (open && total > 0)) && (
        <div className="step-body">
          {failed && (
            <p className="max-h-40 overflow-auto rounded font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-danger">
              {ex.error}
            </p>
          )}
          {open && total > 0 && (
            <div className="animate-fade-in">
              <MemoryChangeChips changes={ex.changes} cols={cols} />
            </div>
          )}
        </div>
      )}
    </div>
  )
}
