// Configurações do chat (2026-12-04 — era o painel direito com 5 abas): modal com a mesma cara das
// Configurações — barra lateral Geral/Modelo/Chat/Tools/Memória/Voz com busca e, à direita, a página com o
// caminho no título e "← voltar". Abre pelo ⚙ do painel de arquivos, por "Propriedades" no chat da
// lista e pelos atalhos que levam a uma seção (pílula do modelo, medidor de contexto…: focusConfig).
// Salva sozinho, como o painel salvava.
import { useEffect, useRef } from 'react'
import { sessionProviderId } from '@shared/models'
import type { Chat, ChatConfig } from '@shared/types'
import { useChatRequirements } from '../../lib/chatCompat'
import { useChatEnv } from '../../lib/chatEnv'
import { ChatEnvProvider } from '../ChatEnvProvider'
import { hostNote } from '../../lib/hostEnv'
import { revealSection } from '../../lib/configFocus'
import { CONFIG_TABS, filterConfigNav, type ConfigTab } from '../../lib/configPages'
import { splitPath } from '../../lib/pageTree'
import { useStore } from '../../store'
import { Note } from '../panel/fields'
import { ChatInheritProvider } from '../panel/inherit'
import { SettingsNav } from '../SettingsNav'
import { Modal } from '../ui/layers'
import { ModelLabel } from '../ui/ModelLabel'
import { PageHost } from '../ui/pages'
import { CONFIG_ICONS, ConfigTree } from './ConfigTree'

export function ChatConfigModal(): React.JSX.Element {
  const state = useStore((s) => s.chatConfig)
  const close = useStore((s) => s.closeChatConfig)
  const chat = useStore((s) =>
    state ? (s.chats.find((c) => c.id === state.chatId) ?? null) : null
  )
  // o chat sumiu (apagado aqui ou em outro dispositivo): fecha
  useEffect(() => {
    if (state && !chat) close()
  }, [state, chat, close])
  return (
    <Modal
      open={!!state && !!chat}
      onClose={close}
      title="Configurações do chat"
      subtitle={chat?.title || undefined}
      width={1040}
      height="min(800px, 84vh)"
      bare
      testId="chat-config-modal"
    >
      {state && chat && (
        // chat que roda em outro dispositivo (1.28.0): abrir as configurações pede o ambiente ao host
        <ChatEnvProvider chatId={chat.id} refresh>
          <ChatConfigBody key={chat.id} chat={chat} path={state.path} />
        </ChatEnvProvider>
      )}
    </Modal>
  )
}

function ChatConfigBody({
  chat,
  path
}: {
  chat: Chat
  path: readonly string[]
}): React.JSX.Element {
  const setPath = useStore((s) => s.setChatConfigPath)
  const patchConfig = useStore((s) => s.patchConfig)
  const main = useStore((s) => s.sessions[chat.mainSessionId])
  const requires = useChatRequirements(main)
  // chat remoto: a página Voz some (a chamada só roda no host — §8.6 "Ambiente do host")
  const { remote } = useChatEnv()
  const hidden = remote ? REMOTE_HIDDEN_TABS : NO_TABS
  const tab: ConfigTab =
    CONFIG_TABS.includes(path[0] as ConfigTab) && !hidden.includes(path[0] as ConfigTab)
      ? (path[0] as ConfigTab)
      : 'general'
  const patch = (p: Partial<ChatConfig>): void => patchConfig(chat.id, p)
  const scrollRef = useRef<HTMLDivElement>(null)
  useConfigFocusScroll(scrollRef)

  return (
    <ChatInheritProvider chat={chat}>
      <SettingsNav
        tab={tab}
        onSelect={(t) => setPath(splitPath(t))}
        panelId="chat-config-panel"
        filter={(q) => filterConfigNav(q, hidden)}
        icons={CONFIG_ICONS}
        navLabel="Seções das configurações do chat"
        searchLabel="Procurar nas configurações do chat"
        clearLabel="Limpar busca das configurações do chat"
        testPrefix="config"
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          key={tab}
          id="chat-config-panel"
          role="region"
          aria-labelledby="chat-config-title"
          data-testid="chat-config-content"
          data-tab={tab}
          data-path={path.slice(1).join('/') || undefined}
          data-page-scroll
          className="min-h-0 flex-1 overflow-y-auto px-6 pt-5 pb-6"
        >
          <HostEnvNote />
          <SubsessionNote chat={chat} />
          <ConfigTree
            cfg={chat.config}
            patch={patch}
            chat={chat}
            paramsScope={chat.id}
            requires={requires}
            go={setPath}
          >
            {(root) => {
              const node = root.children?.find((c) => c.id === tab) ?? root
              return (
                <PageHost
                  root={node}
                  path={path.slice(1)}
                  onNavigate={(p) => setPath([tab, ...p])}
                  titleId="chat-config-title"
                />
              )
            }}
          </ConfigTree>
        </div>
      </div>
    </ChatInheritProvider>
  )
}

const NO_TABS: readonly ConfigTab[] = []
const REMOTE_HIDDEN_TABS: readonly ConfigTab[] = ['voice']

/**
 * Chat que roda em outro dispositivo (1.28.0): de onde vêm as opções do ambiente — "Este chat roda em
 * <host>…", com as variantes de host offline, app antigo no host e host celular.
 */
function HostEnvNote(): React.JSX.Element | null {
  const { remote, entry } = useChatEnv()
  if (!remote) return null
  const note = hostNote(remote, entry)
  return (
    <div className="mb-4" data-testid="host-env-note" data-tone={note.tone}>
      <Note tone={note.tone === 'warning' ? 'warning' : undefined}>{note.text}</Note>
    </div>
  )
}

/** Subagente aberto: a config é do chat inteiro (vale para todas as sessões dele). */
function SubsessionNote({ chat }: { chat: Chat }): React.JSX.Element | null {
  const viewSession = useStore((s) =>
    s.view.kind === 'chat' && s.view.chatId === chat.id ? s.sessions[s.view.sessionId] : undefined
  )
  const { remote } = useChatEnv()
  if (!viewSession || viewSession.depth === 0) return null
  return (
    <div className="mb-4">
      <Note>
        Configuração do chat (compartilhada por todas as sessões dele — editar aqui vale para o
        chat, não só para esta subsessão). Este subagente usa{' '}
        <ModelLabel
          providerId={sessionProviderId(chat.config, viewSession)}
          model={viewSession.model}
          className="text-fg"
          modelClassName="font-mono"
        />{' '}
        e o system prompt de subagentes (Tools › Subagentes)
        {remote ? '.' : '; “Ver request” mostra a request dela.'}
      </Note>
    </div>
  )
}

/**
 * focusConfig('contexto'): a página já foi aberta no store; rola até a seção (`data-section`) e
 * destaca. Depois limpa o foco.
 */
function useConfigFocusScroll(ref: React.RefObject<HTMLDivElement | null>): void {
  const configFocus = useStore((s) => s.configFocus)
  const focusConfig = useStore((s) => s.focusConfig)
  const path = useStore((s) => s.chatConfig?.path.join('/'))
  useEffect(() => {
    if (!configFocus) return
    // espera a página nova pintar (e o reset de rolagem da troca de página)
    const t = setTimeout(() => {
      if (ref.current) revealSection(configFocus, ref.current)
      focusConfig(null)
    }, 60)
    return () => clearTimeout(t)
  }, [configFocus, focusConfig, path, ref])
}
