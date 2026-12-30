import {
  CircleX,
  Cloud,
  GitFork,
  Hand,
  MessageSquarePlus,
  MonitorSmartphone,
  Pencil,
  Settings,
  Trash2
} from 'lucide-react'
import { SyncIndicator } from './sync/ChatHost'
import { LiveChatsSection } from './sync/LiveChats'
import { useMemo, useRef, useState } from 'react'
import { isEnvironment } from '@shared/mcpEnvironment'
import type { Chat } from '@shared/types'
import { cn, isMac, relativeTime } from '../lib/format'
import { isBusy, useStore } from '../store'
import { ChatContextMenu } from './ChatContextMenu'
import { EnvironmentList } from './environment/EnvironmentList'
import { SIDEBAR_WIDTH } from '../lib/panelLayout'
import { Logo } from './Logo'
import { Chip } from './ui/Chip'
import { IconButton } from './ui/controls'
import { Tip } from './ui/Tooltip'
import { UpdateNotice } from './UpdateNotice'

export function Sidebar(): React.JSX.Element {
  const allChats = useStore((s) => s.chats)
  // chats ao vivo de outros dispositivos ficam na seção deles, por host (só memória, §23)
  const mine = useMemo(() => allChats.filter((c) => !c.liveViewer), [allChats])
  const chats = useMemo(() => mine.filter((c) => !isEnvironment(c)), [mine])
  const environments = useMemo(() => mine.filter(isEnvironment), [mine])
  const view = useStore((s) => s.view)
  const goNew = useStore((s) => s.goNew)
  const setSettingsOpen = useStore((s) => s.setSettingsOpen)
  const sessions = useStore((s) => s.sessions)
  const approvals = useStore((s) => s.approvals)
  const questions = useStore((s) => s.questions)
  const retries = useStore((s) => s.retries)
  const subFailures = useStore((s) => s.subFailures)

  const status = useMemo(() => {
    const out: Record<string, 'running' | 'approval' | 'input' | 'retry' | undefined> = {}
    for (const ss of Object.values(sessions)) if (isBusy(ss.status)) out[ss.chatId] = 'running'
    for (const r of retries) out[r.chatId] = 'retry'
    for (const q of questions) out[q.chatId] = 'input'
    for (const a of approvals) out[a.chatId] = 'approval'
    return out
  }, [sessions, approvals, questions, retries])

  /** Pendências para o destaque do item: aprovações (âmbar) e falhas de subagente não vistas (vermelho). */
  const marks = useMemo(() => {
    const out: Record<string, { approvals: number; failures: string[] }> = {}
    const get = (id: string): { approvals: number; failures: string[] } =>
      (out[id] ??= { approvals: 0, failures: [] })
    for (const a of approvals) get(a.chatId).approvals++
    for (const f of Object.values(subFailures)) if (!f.seen) get(f.chatId).failures.push(f.title)
    return out
  }, [approvals, subFailures])

  const item = (c: Chat): React.JSX.Element => (
    <ChatItem
      key={c.id}
      chat={c}
      active={view.kind === 'chat' && view.chatId === c.id}
      status={status[c.id]}
      approvals={marks[c.id]?.approvals ?? 0}
      failures={marks[c.id]?.failures}
    />
  )

  return (
    <aside style={{ width: SIDEBAR_WIDTH }} className="flex shrink-0 flex-col">
      <div className="drag flex h-titlebar shrink-0 items-center gap-2 px-4">
        {/* macOS: os botões de fechar/minimizar ocupam o canto esquerdo — só a nuvem, à direita */}
        {!isMac && (
          <>
            <Logo className="size-[18px]" />
            <span className="text-[13px] font-semibold tracking-tight text-fg">ClearChat</span>
          </>
        )}
        <SyncIndicator />
      </div>

      {/* a barra fica na moldura (cor do topo); a folha da conversa começa à direita, com a curva */}
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="px-2 pt-2 pb-2">
          {/* atalho no tooltip do botão (DESIGN §5), nunca tecla com caixa dentro do botão */}
          <Tip label="Novo chat" shortcut={isMac ? '⌘N' : 'Ctrl+N'} side="right">
            <button
              type="button"
              onClick={goNew}
              className={cn(
                'press group flex h-8 w-full items-center gap-2 rounded-full px-3 text-[13px] font-medium text-fg',
                view.kind === 'new' ? 'bg-active' : 'bg-surface hover:bg-active'
              )}
            >
              <MessageSquarePlus className="size-4 text-muted stroke-[1.75] group-hover:text-fg" />
              Novo chat
            </button>
          </Tip>
        </div>

        <EnvironmentList environments={environments}>{environments.map(item)}</EnvironmentList>

        <div className="px-5 pt-2 pb-1.5 text-[13px] text-subtle">Chats</div>
        <nav className="scroll-fade-top min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-3">
          {chats.length === 0 && (
            <p className="px-3 py-2 text-[13px] leading-relaxed text-subtle">
              Nenhum chat ainda. Suas conversas aparecem aqui.
            </p>
          )}
          {chats.map(item)}
          <LiveChatsSection />
        </nav>

        <div className="p-2">
          <UpdateNotice />
          <Tip label="Configurações" shortcut={isMac ? '⌘,' : 'Ctrl+,'} side="right">
            <button
              type="button"
              aria-label="Configurações"
              aria-keyshortcuts={isMac ? 'Meta+Comma' : 'Control+Comma'}
              data-testid="open-settings"
              onClick={() => setSettingsOpen(true)}
              className="flex h-9 w-full items-center gap-2 rounded-lg px-3 text-[14px] text-muted hover:bg-hover hover:text-fg"
            >
              <Settings className="size-4 stroke-[1.75]" />
              Configurações
            </button>
          </Tip>
        </div>
      </div>
    </aside>
  )
}

function ChatItem({
  chat,
  active,
  status,
  approvals = 0,
  failures
}: {
  chat: Chat
  active: boolean
  status: 'running' | 'approval' | 'input' | 'retry' | undefined
  /** Aprovações pendentes no chat (qualquer sessão) → mão âmbar + selo com a contagem. */
  approvals?: number
  /** Subagentes que falharam e o usuário ainda não viu → ✕ vermelho + selo. */
  failures?: string[]
}): React.JSX.Element {
  const failed = !!failures?.length
  const host = useStore((s) => s.chatHosts[chat.id])
  const openChat = useStore((s) => s.openChat)
  const renameChat = useStore((s) => s.renameChat)
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState(chat.title)
  /** Menu do chat: o completo (clique direito) ou direto na confirmação de apagar (lixeira). */
  const [menu, setMenu] = useState<false | 'menu' | 'delete'>(false)
  const rowRef = useRef<HTMLDivElement>(null)

  if (editing) {
    const save = (): void => {
      const t = title.trim()
      if (t && t !== chat.title) void renameChat(chat.id, t)
      setEditing(false)
    }
    // o campo É a linha (36 px, raio 8): uma caixa só, sem campo com borda dentro dela
    return (
      <div className="flex h-9 items-center rounded-lg bg-surface px-3 ring-1 ring-border-strong ring-inset focus-within:ring-subtle">
        <input
          autoFocus
          value={title}
          aria-label="Título do chat"
          onChange={(e) => setTitle(e.target.value)}
          onFocus={(e) => e.target.select()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') save()
            if (e.key === 'Escape') {
              e.stopPropagation()
              setEditing(false)
            }
          }}
          onBlur={save}
          className="h-full min-w-0 flex-1 bg-transparent text-[14px] text-fg outline-none"
        />
      </div>
    )
  }

  // à direita, no lugar da hora: o estado em selo pílula (a linha nunca é pintada pelo estado)
  const badge = failed ? (
    <Chip tone="danger" className="tabular-nums group-hover:hidden">
      {failures!.length}
    </Chip>
  ) : approvals > 0 ? (
    <Chip tone="warning" className="tabular-nums group-hover:hidden">
      {approvals}
    </Chip>
  ) : null

  return (
    <>
      <div
        ref={rowRef}
        role="button"
        tabIndex={0}
        aria-haspopup="menu"
        onClick={() => {
          setMenu(false)
          void openChat(chat.id)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') void openChat(chat.id)
          else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
            e.preventDefault()
            setMenu('menu')
          }
        }}
        // clique direito: Propriedades / Renomear / Apagar
        onContextMenu={(e) => {
          e.preventDefault()
          setMenu('menu')
        }}
        onDoubleClick={() => {
          setTitle(chat.title)
          setEditing(true)
        }}
        data-testid="chat-item"
        data-approval={approvals > 0 || undefined}
        data-failed={failed || undefined}
        data-selected={active || undefined}
        className={cn(
          // fundo só por seleção/hover (DESIGN §4); o estado vai no ícone e no selo
          'group relative flex h-9 items-center gap-2 rounded-lg px-3 text-[14px] text-fg outline-none focus-visible:ring-1 focus-visible:ring-subtle',
          active ? 'bg-surface' : menu ? 'bg-hover' : 'hover:bg-hover'
        )}
      >
        {failed ? (
          <Tip
            label={`${failures!.length === 1 ? `Subagente “${failures![0]}” falhou` : `${failures!.length} subagentes falharam`} — abra o chat para ver`}
          >
            <CircleX data-testid="chat-sub-failed" className="size-4 shrink-0 text-danger" />
          </Tip>
        ) : approvals > 0 ? (
          <Tip
            label={
              approvals === 1
                ? 'Aguardando sua aprovação'
                : `${approvals} aprovações aguardando você`
            }
          >
            <Hand data-testid="chat-awaiting-approval" className="size-4 shrink-0 text-warning" />
          </Tip>
        ) : null}
        <span className="min-w-0 flex-1 truncate">{chat.title || 'Novo chat'}</span>
        {host?.mode === 'diverged' && (
          <Tip label="Divergente: escolha qual versão manter">
            <GitFork data-testid="chat-diverged" className="size-3.5 shrink-0 text-danger" />
          </Tip>
        )}
        {host && host.mode !== 'off' && !host.live && !host.storage?.startsWith('live') && (
          <Tip label="Salvo online (sincroniza com seus dispositivos)">
            <Cloud data-testid="chat-cloud" className="size-3.5 shrink-0 text-faint" />
          </Tip>
        )}
        {!host?.live && (host?.mode === 'remote' || host?.mode === 'host-offline') && (
          <Tip
            label={`Executando em ${host.host?.name ?? 'outro dispositivo'}${host.mode === 'host-offline' ? ' (offline)' : ''}`}
          >
            <MonitorSmartphone
              className={cn(
                'size-3.5 shrink-0',
                host.mode === 'host-offline' ? 'text-faint' : 'text-accent-strong'
              )}
            />
          </Tip>
        )}
        {badge}
        {status === 'running' && (
          <Tip label="Executando">
            <span
              data-testid="chat-running"
              className="size-1.5 shrink-0 animate-pulse-soft rounded-full bg-accent-strong"
            />
          </Tip>
        )}
        {status === 'input' && (
          <Tip label="Aguardando sua resposta">
            <span
              data-testid="chat-awaiting-input"
              className="size-1.5 shrink-0 rounded-full bg-warning"
            />
          </Tip>
        )}
        {status === 'retry' && (
          <Tip label="Aguardando sua decisão (falha de conexão)">
            <span
              data-testid="chat-awaiting-retry"
              className="size-1.5 shrink-0 rounded-full bg-warning"
            />
          </Tip>
        )}
        {!status && !failed && (
          <span className="shrink-0 text-[12px] text-faint tabular-nums group-hover:hidden">
            {relativeTime(chat.updatedAt)}
          </span>
        )}
        <span className="-mr-1.5 hidden shrink-0 items-center gap-0.5 group-hover:flex">
          <IconButton
            label="Renomear"
            size="xs"
            onClick={(e) => {
              e.stopPropagation()
              setTitle(chat.title)
              setEditing(true)
            }}
          >
            <Pencil />
          </IconButton>
          {/* apagar: a mesma confirmação do menu do chat (uma forma só — DESIGN §5) */}
          <IconButton
            label="Apagar"
            size="xs"
            aria-haspopup="menu"
            tone="danger"
            onClick={(e) => {
              e.stopPropagation()
              setMenu('delete')
            }}
          >
            <Trash2 />
          </IconButton>
        </span>
      </div>
      <ChatContextMenu
        chat={chat}
        anchor={rowRef}
        open={!!menu}
        confirmDelete={menu === 'delete'}
        onClose={() => setMenu(false)}
        onRename={() => {
          setTitle(chat.title)
          setEditing(true)
        }}
      />
    </>
  )
}
