import { CircleAlert, CircleCheck, Info, X } from 'lucide-react'
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { isChatProvider } from '@shared/providerKinds'
import { ChatHeader, ChatView } from './components/chat/ChatView'
import { NewChat } from './components/NewChat'
import { ForumView } from './components/forum/ForumView'
import { Onboarding } from './components/Onboarding'
import { RequestPreviewModal } from './components/panel/RequestPreview'
import { RightPanel } from './components/panel/RightPanel'
import { ChatEnvProvider } from './components/ChatEnvProvider'
import { FileViewerPane } from './components/viewer/FileViewerPane'
import { CHAT_MIN_WIDTH, useWidth, VIEWER_MIN_WIDTH } from './components/viewer/viewerLayout'
import { SettingsModal } from './components/SettingsModal'
import { ChatConfigModal } from './components/config/ChatConfigModal'
import { Sidebar } from './components/Sidebar'
import { TopBar } from './components/TopBar'
import { VoiceCallController } from './components/voice/VoiceCallDock'
import { SyncPrompts } from './components/sync/ChatHost'
import { McpElicitDock } from './components/mcp/McpElicitForm'
import { Button, IconButton, Spinner } from './components/ui/controls'
import { TooltipProvider } from './components/ui/Tooltip'
import { cn } from './lib/format'
import { applyAppearance } from './lib/theme'
import { clampPanelWidth, panelMaxWidth, SIDEBAR_WIDTH } from './lib/panelLayout'
import { currentChat, useStore } from './store'

function Toasts(): React.JSX.Element {
  const toasts = useStore((s) => s.toasts)
  const dismiss = useStore((s) => s.dismissToast)
  return (
    <div className="pointer-events-none fixed right-4 bottom-4 z-[90] flex w-[340px] flex-col gap-2">
      {toasts.map((t) => (
        <div
          key={t.id}
          role={t.kind === 'error' ? 'alert' : 'status'}
          data-testid="toast"
          data-kind={t.kind}
          data-key={t.key}
          className={cn(
            'pointer-events-auto flex animate-slide-up items-start gap-2.5 rounded-card bg-elevated py-3 pr-2 pl-4 text-[13px] leading-[18px] shadow-popover',
            // erro: o anel 1 px vira danger (a sombra da camada continua a do popover)
            t.kind === 'error' && 'ring-1 ring-danger'
          )}
        >
          {t.kind === 'error' ? (
            <CircleAlert className="mt-px size-4 shrink-0 text-danger" />
          ) : t.kind === 'success' ? (
            <CircleCheck className="mt-px size-4 shrink-0 text-success" />
          ) : (
            <Info className="mt-px size-4 shrink-0 text-accent-strong" />
          )}
          <span className="min-w-0 flex-1 break-words text-fg">{t.text}</span>
          {/* ação do aviso (ex.: "Abrir" o chat de uma pendência de outro aparelho), como o "Baixar"
            do aviso de versão: Button sm ghost na cor do tema */}
          {t.action && (
            <Button
              size="sm"
              variant="ghost"
              data-testid="toast-action"
              className="-mt-[4px] -mb-[6px] !px-2 !text-accent-strong"
              onClick={() => t.action!.run()}
            >
              {t.action.label}
            </Button>
          )}
          <IconButton
            label="Fechar notificação"
            size="xs"
            onClick={() => {
              t.onClose?.()
              dismiss(t.id)
            }}
            className="-my-[3px]"
          >
            <X />
          </IconButton>
        </div>
      ))}
    </div>
  )
}

/** Abaixo desta largura de janela o painel direito vira gaveta sobreposta (e começa fechado). */
const NARROW_QUERY = '(max-width: 1179px)'

function useNarrow(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = window.matchMedia(NARROW_QUERY)
      mq.addEventListener('change', cb)
      return () => mq.removeEventListener('change', cb)
    },
    () => window.matchMedia(NARROW_QUERY).matches
  )
}

function Main(): React.JSX.Element {
  const view = useStore((s) => s.view)
  const chat = useStore(currentChat)
  const panelOpen = useStore((s) => s.panelOpen)
  const setPanel = useStore((s) => s.setPanel)
  const narrow = useNarrow()
  // trocar a persona padrão (Configurações) reinicia o Novo chat com ela
  const defaultPresetId = useStore((s) => s.settings.defaultPresetId)

  // Ao ficar estreita, recolhe o painel (o usuário pode reabrir como gaveta).
  useEffect(() => {
    if (narrow) useStore.getState().setPanel(false)
  }, [narrow])
  const session = useStore((s) =>
    s.view.kind === 'chat' ? s.sessions[s.view.sessionId] : undefined
  )
  // painel de arquivo do chat aberto: [LISTA | CHAT | ARQUIVO | CONFIGS]
  const activeFile = useStore((s) => (s.view.kind === 'chat' ? s.viewer[s.view.chatId] : undefined))
  const [rowRef, rowWidth] = useWidth<HTMLDivElement>()
  // painel lateral redimensionável: em coluna deixa o mínimo do chat (e do painel de arquivo)
  const panelWidth = useStore((s) => s.panelWidth)
  const panelMax = panelMaxWidth(rowWidth, {
    overlay: narrow,
    reserved: CHAT_MIN_WIDTH + (activeFile ? VIEWER_MIN_WIDTH : 0)
  })
  const panelShown = clampPanelWidth(panelWidth, panelMax)
  const viewerMax = rowWidth - (panelOpen && !narrow ? panelShown : 0) - CHAT_MIN_WIDTH

  if (view.kind === 'chat' && chat) {
    // chat que roda em outro dispositivo (1.28.0): o ambiente do host para tudo o que está dentro
    return (
      <ChatEnvProvider chatId={chat.id}>
        <div className="flex min-w-0 flex-1 flex-col">
          <ChatHeader chat={chat} session={session} />
          {/* recortada na curva da folha (styles/shell.css): nada aqui dentro — o degradê do composer, os
            painéis — pinta fora dos cantos arredondados */}
          <div ref={rowRef} className="relative flex min-h-0 flex-1 overflow-hidden rounded-card">
            <ChatView key={view.sessionId} chat={chat} sessionId={view.sessionId} />
            {activeFile && <FileViewerPane chat={chat} file={activeFile} maxWidth={viewerMax} />}
            {panelOpen && narrow && (
              <div
                className="absolute inset-0 z-20 animate-fade-in rounded-card bg-overlay"
                onClick={() => setPanel(false)}
              />
            )}
            {panelOpen && (
              <RightPanel chat={chat} overlay={narrow} width={panelShown} maxWidth={panelMax} />
            )}
          </div>
        </div>
      </ChatEnvProvider>
    )
  }
  if (view.kind === 'forum') return <ForumView topicId={view.topicId} />
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <TopBar />
      <NewChat key={`new:${defaultPresetId ?? ''}`} />
    </div>
  )
}

function App(): React.JSX.Element {
  const booted = useStore((s) => s.booted)
  // só provedores de chat contam (um provedor só de voz — ElevenLabs — não abre o app)
  const hasProviders = useStore((s) => s.providers.some(isChatProvider))
  const boot = useStore((s) => s.boot)

  useEffect(() => {
    void boot()
  }, [boot])

  // aparência gravada (Configurações → Aparência): a do boot entra na hora; trocas depois, com o sweep
  const appearance = useStore((s) => s.settings.appearance)
  const appearanceBooted = useRef(false)
  useEffect(() => {
    if (!booted) return
    applyAppearance(appearance, { animate: appearanceBooted.current })
    appearanceBooted.current = true
  }, [booted, appearance])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const mod = e.ctrlKey || e.metaKey
      if (!mod || e.altKey) return
      const s = useStore.getState()
      if (!s.providers.some(isChatProvider)) return
      if (e.key.toLowerCase() === 'n' && !e.shiftKey) {
        e.preventDefault()
        s.setSettingsOpen(false)
        s.setPreview(null)
        s.goNew()
      } else if (e.key === ',') {
        e.preventDefault()
        s.setSettingsOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <TooltipProvider delayDuration={350} skipDelayDuration={150}>
      {!booted ? (
        <div className="flex h-full flex-col">
          <div className="drag h-titlebar" />
          <div className="flex flex-1 items-center justify-center">
            <Spinner className="size-4" />
          </div>
        </div>
      ) : !hasProviders ? (
        <Onboarding />
      ) : (
        <div
          className="app-shell"
          data-testid="app-shell"
          // a folha começa logo depois da barra de chats (que fica na moldura, como o topo)
          style={{ '--sheet-left': `${SIDEBAR_WIDTH + 4}px` } as React.CSSProperties}
        >
          <Sidebar />
          <Main />
          <SettingsModal />
          <ChatConfigModal />
          <RequestPreviewModal />
          <SyncPrompts />
          <McpElicitDock />
        </div>
      )}
      <Toasts />
      <VoiceCallController />
    </TooltipProvider>
  )
}

export default App
