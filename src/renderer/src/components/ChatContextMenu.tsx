// Menu de um chat da lista à esquerda (clique direito, ou Shift+F10/tecla Menu com o item focado):
// Propriedades (as configurações do chat — components/config/ChatConfigModal), Renomear e Apagar
// (com confirmação no próprio menu).
import { Pencil, Settings2, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState, type RefObject } from 'react'
import type { Chat } from '@shared/types'
import { cn } from '../lib/format'
import { useStore } from '../store'
import { Popover } from './ui/layers'

export function ChatContextMenu({
  chat,
  anchor,
  open,
  onClose,
  onRename
}: {
  chat: Chat
  anchor: RefObject<HTMLElement | null>
  open: boolean
  onClose: () => void
  onRename: () => void
}): React.JSX.Element {
  return (
    <Popover open={open} onClose={onClose} anchor={anchor} width={210}>
      {open && <Menu chat={chat} onClose={onClose} onRename={onRename} />}
    </Popover>
  )
}

function Menu({
  chat,
  onClose,
  onRename
}: {
  chat: Chat
  onClose: () => void
  onRename: () => void
}): React.JSX.Element {
  const openChatConfig = useStore((s) => s.openChatConfig)
  const deleteChat = useStore((s) => s.deleteChat)
  const [confirm, setConfirm] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  // foco no primeiro item ao abrir (e ao trocar para a confirmação)
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus()
  }, [confirm])
  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return
    const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [])]
    if (!items.length) return
    e.preventDefault()
    const i = items.indexOf(document.activeElement as HTMLElement)
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? items.length - 1
          : e.key === 'ArrowDown'
            ? (i + 1) % items.length
            : (i - 1 + items.length) % items.length
    items[next]?.focus()
  }
  return (
    <div
      ref={ref}
      role="menu"
      aria-label={`Chat “${chat.title || 'Novo chat'}”`}
      data-testid="chat-menu"
      onKeyDown={onKeyDown}
      className="p-1"
    >
      {confirm ? (
        <>
          <p className="px-2.5 pt-1.5 pb-1 text-[11.5px] text-subtle">Apagar este chat?</p>
          <Item
            label="Apagar"
            danger
            icon={<Trash2 />}
            testId="chat-menu-delete-confirm"
            onClick={() => {
              onClose()
              void deleteChat(chat.id)
            }}
          />
          <Item label="Cancelar" onClick={() => setConfirm(false)} />
        </>
      ) : (
        <>
          <Item
            label="Propriedades"
            icon={<Settings2 />}
            testId="chat-menu-properties"
            onClick={() => {
              onClose()
              openChatConfig(chat.id)
            }}
          />
          <Item
            label="Renomear"
            icon={<Pencil />}
            testId="chat-menu-rename"
            onClick={() => {
              onClose()
              onRename()
            }}
          />
          <Item
            label="Apagar…"
            danger
            icon={<Trash2 />}
            testId="chat-menu-delete"
            onClick={() => setConfirm(true)}
          />
        </>
      )}
    </div>
  )
}

function Item({
  label,
  icon,
  danger,
  onClick,
  testId
}: {
  label: string
  icon?: React.ReactNode
  danger?: boolean
  onClick: () => void
  testId?: string
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="menuitem"
      data-testid={testId}
      onClick={onClick}
      className={cn(
        'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors focus-visible:outline-none [&_svg]:size-3.5 [&_svg]:shrink-0',
        danger
          ? 'text-danger hover:bg-danger/12 focus-visible:bg-danger/12'
          : 'text-fg/85 hover:bg-hover focus-visible:bg-hover'
      )}
    >
      {icon ?? <span className="size-3.5" />}
      {label}
    </button>
  )
}
