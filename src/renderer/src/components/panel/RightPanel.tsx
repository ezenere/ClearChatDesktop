// Painel direito (2026-12-04): só a árvore de pastas do chat. As configurações do chat foram para o
// modal (⚙ aqui, "Propriedades" no chat da lista — components/config/ChatConfigModal.tsx).
import { Braces, FolderTree, Settings2, X } from 'lucide-react'
import { isEnvironment } from '@shared/mcpEnvironment'
import type { Chat } from '@shared/types'
import { cn } from '../../lib/format'
import { PANEL_DEFAULT_WIDTH, PANEL_MIN_WIDTH } from '../../lib/panelLayout'
import { useStore } from '../../store'
import { useRemoteChat } from '../../lib/chatEnv'
import { IconButton } from '../ui/controls'
import { Splitter } from '../ui/Splitter'
import { FilesTab } from './FilesTab'

export function RightPanel({
  chat,
  overlay,
  width,
  maxWidth
}: {
  chat: Chat
  /** Janela estreita: gaveta sobreposta ao chat em vez de coluna. */
  overlay?: boolean
  /** Largura mostrada (a escolhida no divisor, já dentro de [mínimo, maxWidth]). */
  width: number
  /** Máximo do divisor nesta janela (o chat mantém um mínimo). */
  maxWidth: number
}): React.JSX.Element {
  const setPanel = useStore((s) => s.setPanel)
  const setPanelWidth = useStore((s) => s.setPanelWidth)
  const setPreview = useStore((s) => s.setPreview)
  const openChatConfig = useStore((s) => s.openChatConfig)
  const viewSessionId = useStore((s) => (s.view.kind === 'chat' ? s.view.sessionId : null))
  // chat que roda em outro dispositivo: a request seria montada AQUI (raiz, SO, shell, skills e
  // conectores daqui) — "Ver request" some (§8.6 "Ambiente do host")
  const remote = !!useRemoteChat(chat.id)

  return (
    <aside
      data-testid="right-panel"
      style={{ width }}
      className={cn(
        'panel-in flex max-w-[85%] shrink-0 flex-col border-l border-border',
        // coluna: sem fundo (a folha aparece); gaveta: opaca e com os cantos da folha
        overlay ? 'absolute inset-y-0 right-0 z-30 rounded-r-card bg-bg shadow-popover' : 'relative'
      )}
    >
      <Splitter
        width={width}
        min={PANEL_MIN_WIDTH}
        max={maxWidth}
        defaultWidth={PANEL_DEFAULT_WIDTH}
        label="Redimensionar painel lateral"
        testId="panel-splitter"
        onChange={setPanelWidth}
      />
      <div className="flex h-10 shrink-0 items-center gap-1 pr-2 pl-4">
        <h2
          data-testid="panel-title"
          className="flex min-w-0 flex-1 items-center gap-2 text-[14px] font-medium text-fg"
        >
          <FolderTree aria-hidden className="size-4 shrink-0 text-subtle" />
          Arquivos
        </h2>
        {!remote && !isEnvironment(chat) && (
          <IconButton
            label="Ver request"
            size="sm"
            side="bottom"
            onClick={() => setPreview(viewSessionId ?? chat.mainSessionId)}
          >
            <Braces />
          </IconButton>
        )}
        <IconButton
          label={isEnvironment(chat) ? 'Definições do ambiente' : 'Configurações do chat'}
          size="sm"
          side="bottom"
          data-testid="open-chat-config"
          onClick={() => openChatConfig(chat.id)}
        >
          <Settings2 />
        </IconButton>
        <IconButton label="Fechar painel" size="sm" side="bottom" onClick={() => setPanel(false)}>
          <X />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {/* key por chat: trocar de chat remonta a árvore */}
        <FilesTab key={chat.id} chat={chat} />
      </div>
    </aside>
  )
}
