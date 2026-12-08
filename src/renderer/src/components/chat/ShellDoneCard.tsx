// Card da mensagem `kind: 'shell-done'` (protocolo 1.24.0, SYNC §4.3.8 — role user sintética, criada
// pelo app quando um comando do `shell` em segundo plano termina sozinho, é parado pelo usuário ou
// some com o app fechado): o comando, como terminou (código/sinal), a duração e as últimas linhas da
// saída (recolhível), no padrão dos cards de agendamento. O texto exato que vai ao modelo fica no (i).
import { useState, type ReactNode } from 'react'
import { ChevronRight, Terminal, Trash2 } from 'lucide-react'
import { fmtJobDuration, shellDoneOutput, shellJobEndText } from '@shared/shellJobs'
import type { StoredMessage } from '@shared/types'
import { api } from '../../lib/api'
import { cn, messageText } from '../../lib/format'
import { useStore } from '../../store'
import { MessageInfo } from '../apiDocs'
import { IconButton } from '../ui/controls'

/** Fechado, o card mostra só o fim da saída (o que costuma dizer como terminou). */
const lastLines = (s: string, n: number): string => s.trim().split('\n').slice(-n).join('\n')

export function ShellDoneCard({
  msg,
  canEdit,
  time
}: {
  msg: StoredMessage
  canEdit: boolean
  /** Hora da mensagem (o MsgTime da lista). */
  time: ReactNode
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const j = msg.meta.shellJob
  const text = msg.message.role === 'user' ? messageText(msg.message.content) : ''
  const output = shellDoneOutput(text)
  // verde: código 0; neutro: parado pelo usuário; aviso: app fechou; vermelho: o resto
  const tone = !j
    ? 'text-subtle'
    : j.endedBy === 'user'
      ? 'text-subtle'
      : j.endedBy === 'app-closed'
        ? 'text-warning'
        : j.exitCode === 0
          ? 'text-success'
          : 'text-danger'
  return (
    <div data-testid="shell-done" className="group/msg chat-step my-2">
      <div
        role="button"
        tabIndex={0}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => e.key === 'Enter' && setOpen((o) => !o)}
        className="step-head"
      >
        <ChevronRight className="step-chevron" data-open={open} />
        <Terminal className={cn('step-icon', tone === 'text-danger' && 'text-danger')} />
        <span className="min-w-0 flex-1 truncate text-fg">
          <span className="font-medium">Comando em segundo plano terminou</span>
          {j?.name ? ` ${j.name}` : ''}
          {j && (
            <>
              <span data-testid="shell-done-status" className={tone}>
                {' '}
                · {shellJobEndText(j)}
              </span>
              <span className="text-subtle"> · {fmtJobDuration(j.durationMs)}</span>
            </>
          )}
        </span>
        <span onClick={(e) => e.stopPropagation()} className="flex items-center gap-1">
          <span className="step-meta font-mono">{j?.id ?? ''}</span>
          <MessageInfo msg={msg} side="left" />
          {canEdit && (
            <IconButton
              size="xs"
              label="Apagar mensagem"
              tone="danger"
              onClick={() => void useStore.getState().run(() => api.messages.delete(msg.id))}
            >
              <Trash2 className="size-3.5" />
            </IconButton>
          )}
          {time}
        </span>
      </div>
      <div className="step-body">
        {j && (
          <p
            data-testid="shell-done-command"
            className="min-w-0 truncate font-mono text-[12px] text-muted"
            title={j.command}
          >
            $ {j.command}
          </p>
        )}
        {output !== null && (
          <pre
            data-testid="shell-done-output"
            className={cn('step-block mt-1', open ? 'max-h-96' : 'max-h-[4.5rem]')}
          >
            {(open ? output.trim() : lastLines(output, 3)) || '(sem saída)'}
          </pre>
        )}
        {open && j?.logPath && (
          <p className="mt-1 truncate font-mono text-[11px] text-faint" title={j.logPath}>
            {j.logPath}
          </p>
        )}
      </div>
    </div>
  )
}
