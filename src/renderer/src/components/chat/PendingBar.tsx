// Faixa acima do composer com as pendências do chat aberto cujo card na conversa está FORA da tela
// (ou não existe na sessão vista): fila de aprovações (uma de cada vez, a mais antiga primeiro,
// "1 de N", ‹ ›, "Abrir subsessão") e avisos vermelhos de subagentes que falharam. Questionário /
// falha de conexão ocupando o composer têm precedência: a fila espera (só uma linha de aviso).
// Ver SPEC.md → "Aprovações → UI → Fila acima do composer".
import { ChevronLeft, ChevronRight, CircleX, Hand, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { ApprovalRequest, Session } from '@shared/types'
import { anchorFor, isAnchorShown, queuedApprovals, shortFailure } from '../../lib/approvalAnchors'
import { cn, sessionLabel } from '../../lib/format'
import { useStore, type SubFailure } from '../../store'
import { C } from '../ui/Tooltip'
import { IconButton } from '../ui/controls'
import { ApprovalWithDetail, OpenSubButton } from './ToolCard'
import { toolDisplayName } from '../../lib/mcp'

export function PendingBar({
  session,
  blocked
}: {
  /** Sessão vista (a do composer). */
  session: Session
  /** Questionário / falha de conexão ocupando o composer: a fila de aprovações espera. */
  blocked: boolean
}): React.JSX.Element | null {
  const approvals = useStore((s) => s.approvals)
  const sessions = useStore((s) => s.sessions)
  const vis = useStore((s) => s.anchorVis)
  const failuresAll = useStore((s) => s.subFailures)
  const dismiss = useStore((s) => s.dismissSubFailure)
  const chatId = session.chatId

  const queue = useMemo(
    () => queuedApprovals(approvals, chatId, session.id, sessions, vis),
    [approvals, chatId, session.id, sessions, vis]
  )
  const failures = useMemo(
    () =>
      Object.values(failuresAll)
        .filter(
          (f) =>
            f.chatId === chatId &&
            !f.dismissed &&
            f.sessionId !== session.id &&
            !isAnchorShown(vis, failureAnchor(f, session.id, sessions))
        )
        .sort((a, b) => a.at - b.at),
    [failuresAll, chatId, session.id, sessions, vis]
  )
  // Falha vista no próprio card do delegate (rolou até ele) conta como vista: não volta na faixa.
  useEffect(() => {
    for (const f of Object.values(failuresAll)) {
      if (f.chatId !== chatId || f.dismissed) continue
      const key = failureAnchor(f, session.id, sessions)
      if (key && vis[key] === true) dismiss(f.sessionId)
    }
  }, [failuresAll, chatId, session.id, sessions, vis, dismiss])

  if (!queue.length && !failures.length) return null
  return (
    <div className="mb-2 space-y-1.5" data-stack-extra>
      {failures.slice(0, 3).map((f) => (
        <FailureNotice key={f.sessionId} failure={f} onDismiss={() => dismiss(f.sessionId)} />
      ))}
      {failures.length > 3 && (
        <p className="pl-1 text-[12px] text-danger">
          + {failures.length - 3} subagentes falharam — veja no seletor de sessões
        </p>
      )}
      {queue.length > 0 &&
        (blocked ? (
          <div
            data-testid="approval-queue-waiting"
            className="flex items-center gap-1.5 pl-1 text-[12px] text-warning"
          >
            <Hand className="size-3.5 shrink-0" />
            {queue.length === 1
              ? '1 aprovação aguardando'
              : `${queue.length} aprovações aguardando`}{' '}
            — aparecem aqui depois que você responder acima
          </div>
        ) : (
          <ApprovalQueue queue={queue} viewSession={session} sessions={sessions} />
        ))}
    </div>
  )
}

function failureAnchor(
  f: SubFailure,
  viewSessionId: string,
  sessions: Record<string, Session>
): string | null {
  return anchorFor(f.sessionId, null, viewSessionId, sessions)
}

function ApprovalQueue({
  queue,
  viewSession,
  sessions
}: {
  queue: ApprovalRequest[]
  viewSession: Session
  sessions: Record<string, Session>
}): React.JSX.Element {
  const openChat = useStore((s) => s.openChat)
  // segue o item pelo id; se ele sair (decidido), fica na mesma posição → o próximo
  const [sel, setSel] = useState<{ id: string; index: number }>({ id: '', index: 0 })
  const found = queue.findIndex((a) => a.id === sel.id)
  const index = found >= 0 ? found : Math.min(sel.index, queue.length - 1)
  const cur = queue[index]
  const go = (i: number): void => setSel({ id: queue[i].id, index: i })
  const sub = sessions[cur.sessionId]
  const isOther = cur.sessionId !== viewSession.id
  const fromSubagent = !!sub && sub.depth > 0
  const who = !sub
    ? 'Sessão'
    : sub.depth > 0
      ? `Subagente “${sessionLabel(sub)}”`
      : 'Agente principal'
  return (
    <div
      data-testid="approval-queue"
      className="stack-card stack-card-warning animate-pop-in overflow-hidden"
    >
      <div className="flex h-10 items-center gap-2 pr-1.5 pl-3">
        <Hand className="size-3.5 shrink-0 text-warning" />
        <span
          data-testid="approval-queue-who"
          className="min-w-0 truncate text-[13px] font-medium text-fg"
        >
          {who}
        </span>
        <span className="shrink-0 text-faint">·</span>
        <C>{toolDisplayName(cur.toolName)}</C>
        <span className="flex-1" />
        {queue.length > 1 && (
          <span className="flex shrink-0 items-center gap-0.5">
            <IconButton
              size="xs"
              label="Anterior"
              aria-label="Aprovação anterior"
              disabled={index === 0}
              onClick={() => go(index - 1)}
            >
              <ChevronLeft />
            </IconButton>
            <span
              data-testid="approval-queue-count"
              className="px-0.5 text-[12px] text-muted tabular-nums"
            >
              {index + 1} de {queue.length}
            </span>
            <IconButton
              size="xs"
              label="Próxima"
              aria-label="Próxima aprovação"
              disabled={index >= queue.length - 1}
              onClick={() => go(index + 1)}
            >
              <ChevronRight />
            </IconButton>
          </span>
        )}
        {isOther && sub && (
          <OpenSubButton
            onClick={() => void openChat(sub.chatId, sub.id)}
            label={sub.depth > 0 ? 'Abrir subsessão' : 'Abrir principal'}
          />
        )}
      </div>
      <div className="max-h-[42vh] overflow-y-auto px-0.5">
        <ApprovalWithDetail key={cur.id} request={cur} fromSubagent={fromSubagent} />
      </div>
    </div>
  )
}

function FailureNotice({
  failure,
  onDismiss
}: {
  failure: SubFailure
  onDismiss: () => void
}): React.JSX.Element {
  const openChat = useStore((s) => s.openChat)
  const error = useStore((s) => failure.error ?? s.errors[failure.sessionId])
  return (
    <div
      data-testid="sub-failure-notice"
      role="alert"
      className={cn(
        'stack-card stack-card-danger flex min-h-10 animate-pop-in items-center gap-2 py-1 pr-1.5 pl-3 text-[13px]'
      )}
    >
      <CircleX className="size-3.5 shrink-0 text-danger" />
      <span className="min-w-0 flex-1 truncate text-fg" title={error}>
        Subagente <span className="font-medium">“{failure.title}”</span> falhou
        <span className="text-muted">: {shortFailure(error)}</span>
      </span>
      <OpenSubButton onClick={() => void openChat(failure.chatId, failure.sessionId)} />
      <IconButton size="sm" label="Dispensar" aria-label="Dispensar aviso" onClick={onDismiss}>
        <X />
      </IconButton>
    </div>
  )
}
