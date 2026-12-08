import { Bot, Check, ChevronDown, ChevronRight, MessageSquare, Square } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Session, SessionStatus } from '@shared/types'
import { cn, sessionLabel } from '../../lib/format'
import { isBusy, useStore } from '../../store'
import { api } from '../../lib/api'
import { Popover } from '../ui/layers'
import { ModelLabel } from '../ui/ModelLabel'
import { sessionProviderId } from '@shared/models'
import { Chip } from '../ui/Chip'
import { Tip } from '../ui/Tooltip'
import { barAttrs, useBarLevel } from '../../lib/useBarCollapse'
import { inSubtree, orderSessions } from '../../lib/sessionOrder'

const STATUS_LABEL: Record<SessionStatus, string> = {
  idle: 'ociosa',
  running: 'executando',
  awaiting_approval: 'aguardando aprovação',
  awaiting_input: 'aguardando sua resposta',
  awaiting_retry: 'aguardando sua decisão (falha de conexão)',
  done: 'concluída',
  error: 'erro',
  interrupted: 'interrompida',
  waiting: 'aguardando subagentes'
}

export function StatusDot({
  status,
  className
}: {
  status: SessionStatus
  className?: string
}): React.JSX.Element {
  return (
    <span
      title={STATUS_LABEL[status]}
      className={cn(
        'inline-block size-1.5 shrink-0 rounded-full',
        status === 'running' && 'animate-pulse-soft bg-accent-strong',
        status === 'waiting' && 'bg-accent-strong',
        (status === 'awaiting_approval' ||
          status === 'awaiting_input' ||
          status === 'awaiting_retry') &&
          'bg-warning',
        status === 'done' && 'bg-success',
        status === 'error' && 'bg-danger',
        status === 'interrupted' && 'bg-subtle',
        status === 'idle' && 'bg-faint',
        className
      )}
    />
  )
}

export function SessionSwitcher({
  chatId,
  currentId
}: {
  chatId: string
  currentId: string
}): React.JSX.Element | null {
  const all = useStore((s) => s.sessions)
  const chat = useStore((s) => s.chats.find((c) => c.id === chatId))
  const approvals = useStore((s) => s.approvals)
  const openSession = useStore((s) => s.openSession)
  const run = useStore((s) => s.run)
  const [open, setOpen] = useState(false)
  const level = useBarLevel('session-switcher')
  /** Nós recolhidos (sessões com subagentes). */
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  /** "Mais antigos" aberto à mão (null = o padrão: aberto só se a sessão atual estiver lá). */
  const [oldOpen, setOldOpen] = useState<boolean | null>(null)
  /** Última atividade de cada sessão (do main, ao abrir): ordem e grupo "Mais antigos". */
  const [activity, setActivity] = useState<Record<string, number>>({})
  const anchor = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    let alive = true
    api.sessions
      .activity(chatId)
      .then((a) => alive && setActivity(a))
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [open, chatId])

  const list = useMemo(
    () =>
      Object.values(all)
        .filter((s) => s.chatId === chatId)
        .sort((a, b) => a.createdAt - b.createdAt),
    [all, chatId]
  )
  // mais recentes primeiro; parados há mais de 24 h num grupo recolhido (pedido 2026-12-08)
  const order = useMemo(
    () => orderSessions(list, activity, Date.now(), (s) => isBusy(s.status)),
    // `open`: a hora de agora é a da abertura
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [list, activity, open]
  )
  const children = order.children

  if (list.length <= 1) return null
  const current = all[currentId]
  const showOld = oldOpen ?? order.old.some((o) => inSubtree(order, o, currentId))
  const subs = list.filter((s) => s.depth > 0)
  const activeSubs = subs.filter((s) => isBusy(s.status)).length
  const counts = new Map<SessionStatus, number>()
  for (const s of subs) counts.set(s.status, (counts.get(s.status) ?? 0) + 1)
  const countText = (
    [
      ['running', 'executando'],
      ['awaiting_approval', 'aprovação'],
      ['awaiting_input', 'aguardando resposta'],
      ['awaiting_retry', 'falha de conexão'],
      ['waiting', 'aguardando'],
      ['done', 'concluídas'],
      ['error', 'erro'],
      ['interrupted', 'interrompidas']
    ] as [SessionStatus, string][]
  )
    .filter(([k]) => counts.get(k))
    .map(([k, l]) => `${counts.get(k)} ${l}`)
    .join(' · ')

  const toggle = (id: string): void =>
    setCollapsed((c) => {
      const n = new Set(c)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })

  const renderNode = (s: Session): React.JSX.Element => {
    // a principal mostra os subagentes de 1º nível à parte (recentes e "Mais antigos")
    const kids = s.depth === 0 ? [] : (children.get(s.id) ?? [])
    const isCollapsed = collapsed.has(s.id)
    const busyKids = kids.filter((k) => isBusy(k.status)).length
    return (
      <div key={s.id}>
        <button
          type="button"
          onClick={() => {
            setOpen(false)
            void openSession(s.id)
          }}
          className={cn(
            'flex min-h-8 w-full items-center gap-2 rounded-lg py-1 pr-2 text-left text-[13px] hover:bg-hover',
            s.id === currentId && 'bg-active'
          )}
          style={{ paddingLeft: 10 + s.depth * 18 }}
        >
          {kids.length > 0 && s.depth > 0 ? (
            <span
              role="button"
              tabIndex={-1}
              aria-label={isCollapsed ? 'Expandir' : 'Recolher'}
              onClick={(e) => {
                e.stopPropagation()
                toggle(s.id)
              }}
              className="-ml-7 grid size-5 shrink-0 place-items-center rounded-md text-faint hover:bg-hover hover:text-fg"
            >
              <ChevronRight
                className={cn('size-3 transition-transform', !isCollapsed && 'rotate-90')}
              />
            </span>
          ) : null}
          {s.depth === 0 ? (
            <MessageSquare className="size-4 shrink-0 text-subtle" />
          ) : (
            <Bot className="size-4 shrink-0 text-accent-strong" />
          )}
          <span className="min-w-0 flex-1 truncate">{sessionLabel(s)}</span>
          {approvals.some((a) => a.sessionId === s.id) && <Chip tone="warning">aprovação</Chip>}
          <ModelLabel
            providerId={chat ? sessionProviderId(chat.config, s) : null}
            model={s.model}
            short
            className="max-w-[45%] shrink-0 text-[12px] text-faint"
          />
          {kids.length > 0 && s.depth > 0 && (
            <Chip className="tabular-nums">
              {busyKids ? `${busyKids}/${kids.length}` : kids.length}
            </Chip>
          )}
          <StatusDot status={s.status} />
          {s.id === currentId && <Check className="size-3.5 shrink-0 text-accent-strong" />}
        </button>
        {!isCollapsed && kids.map(renderNode)}
      </div>
    )
  }

  const currentLabel = current ? sessionLabel(current) : 'Sessão'
  const button = (
    <button
      ref={anchor}
      type="button"
      data-testid="session-switcher"
      {...barAttrs('session-switcher', level)}
      aria-label={`Sessões: ${currentLabel} · ${subs.length} ${subs.length === 1 ? 'subagente' : 'subagentes'}`}
      onClick={() => setOpen((o) => !o)}
      className={cn(
        'no-drag flex h-7 shrink-0 items-center gap-1.5 rounded-full bg-hover px-2.5 text-xs font-medium whitespace-nowrap text-muted hover:bg-active hover:text-fg',
        open && 'bg-active text-fg'
      )}
    >
      {current?.depth ? (
        <Bot className="size-3.5 shrink-0 text-accent-strong" />
      ) : (
        <MessageSquare className="size-3.5 shrink-0" />
      )}
      {level === 0 && <span className="max-w-[160px] truncate">{currentLabel}</span>}
      {/* contagem como texto apagado na própria pílula (sem pílula dentro de pílula) */}
      <span className="font-normal whitespace-nowrap text-subtle tabular-nums">
        {subs.length} sub
      </span>
      {activeSubs > 0 && <StatusDot status="running" />}
      <ChevronDown className="size-3 shrink-0 text-subtle" />
    </button>
  )
  return (
    <>
      {level > 0 ? (
        <Tip side="bottom" label={`${currentLabel} · trocar de sessão`}>
          {button}
        </Tip>
      ) : (
        button
      )}
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchor={anchor}
        width={380}
        maxHeight={520}
      >
        <div className="shrink-0 px-3 pt-2.5 pb-1.5">
          <div className="text-[13px] font-medium text-subtle">
            Sessões deste chat · {subs.length} {subs.length === 1 ? 'subagente' : 'subagentes'}
          </div>
          {countText && (
            <div data-testid="session-counts" className="mt-0.5 text-[12px] text-faint">
              {countText}
            </div>
          )}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-1.5 pt-0">
          {order.roots.map(renderNode)}
          {order.recent.map(renderNode)}
          {order.old.length > 0 && (
            <>
              <button
                type="button"
                data-testid="sessions-old-toggle"
                aria-expanded={showOld}
                onClick={() => setOldOpen(!showOld)}
                className="mt-1 flex min-h-8 w-full items-center gap-2 rounded-lg py-1 pr-2 pl-2.5 text-left text-[13px] text-subtle hover:bg-hover hover:text-fg"
              >
                <ChevronRight
                  className={cn('size-3 shrink-0 transition-transform', showOld && 'rotate-90')}
                />
                <span className="font-medium">Mais antigos</span>
                <span className="text-faint tabular-nums">({order.old.length})</span>
                <span className="ml-auto text-[12px] text-faint">parados há mais de 24 h</span>
              </button>
              {showOld && order.old.map(renderNode)}
            </>
          )}
        </div>
        {activeSubs > 0 && (
          <div className="shrink-0 border-t border-border p-1.5">
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                void run(() => api.agent.stopSubagents(chatId), 'Falha ao parar subagentes')
              }}
              className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[13px] text-danger hover:bg-danger/15"
            >
              <Square className="size-3.5" fill="currentColor" />
              Parar todos os subagentes
              <span className="ml-auto text-[12px] text-faint tabular-nums">
                {activeSubs} ativos
              </span>
            </button>
          </div>
        )}
      </Popover>
    </>
  )
}
