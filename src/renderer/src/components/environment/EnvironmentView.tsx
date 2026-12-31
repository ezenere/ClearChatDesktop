// Ambiente MCP aberto (protocolo 1.30.0): cabeçalho com o estado e Pausar, as definições (no modal das
// configurações do chat) e o que aparece antes da primeira ação. A lista de ações é a do chat
// (chat/ChatView → ChatStage), sem composer nem modelo.
import { FolderOpen, PanelRight, Pause, Play, Plug, Settings2 } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { environmentDescription } from '@shared/mcpEnvironment'
import type { Chat, ChatConfig } from '@shared/types'
import { api } from '../../lib/api'
import { useConfigFocusScroll } from '../../lib/configFocus'
import { compactPath } from '../../lib/format'
import { useStore } from '../../store'
import { ChatApprovalSection } from '../approvals/ChatApprovalSection'
import { FlatSectionsCtx } from '../../lib/flatSections'
import { SmartApproveSection } from '../panel/SmartApproveSection'
import { ToggleRow } from '../panel/fields'
import { TopBar } from '../TopBar'
import { Chip } from '../ui/Chip'
import { Button, IconButton, Label } from '../ui/controls'
import { PageSection } from '../ui/pages'
import { AskOutside, DescriptionField, PurposeField } from './EnvironmentList'

type State = { text: string; tone: 'success' | 'warning' | 'neutral'; tip: string }

function useEnvironmentState(chat: Chat): State | null {
  const sync = useStore((s) => s.sync)
  // ambiente de outro computador: o estado é de lá
  if (chat.liveViewer) return null
  if (!sync?.mcp?.enabled)
    return {
      text: 'Acesso desligado',
      tone: 'warning',
      tip: 'Ligue em Configurações → Conta → Assistente externo (MCP).'
    }
  if (chat.config.mcpEnvironment?.paused)
    return { text: 'Pausado', tone: 'neutral', tip: 'O assistente não alcança este ambiente.' }
  if (!sync.mcp.available)
    return {
      text: sync.connection === 'online' ? 'Servidor sem o recurso' : 'Sem conexão',
      tone: 'warning',
      tip: 'O assistente chega aqui pelo servidor do ClearChat.'
    }
  return { text: 'Aberto', tone: 'success', tip: 'O assistente pode usar este ambiente agora.' }
}

export function EnvironmentHeader({
  chat,
  title,
  badges
}: {
  chat: Chat
  title: React.ReactNode
  badges: React.ReactNode
}): React.JSX.Element {
  const panelOpen = useStore((s) => s.panelOpen)
  const setPanel = useStore((s) => s.setPanel)
  const openChatConfig = useStore((s) => s.openChatConfig)
  const patchConfig = useStore((s) => s.patchConfig)
  const flushConfig = useStore((s) => s.flushConfig)
  const state = useEnvironmentState(chat)
  const env = chat.config.mcpEnvironment!
  const paused = !!env.paused
  return (
    <TopBar
      right={
        <>
          {/* com o painel aberto, o mesmo botão fica nele (como nos chats) */}
          {!panelOpen && (
            <IconButton
              label="Definições do ambiente"
              side="bottom"
              size="sm"
              data-testid="environment-config"
              onClick={() => openChatConfig(chat.id)}
            >
              <Settings2 />
            </IconButton>
          )}
          <IconButton
            label={panelOpen ? 'Fechar arquivos' : 'Abrir arquivos'}
            side="bottom"
            size="sm"
            active={panelOpen}
            onClick={() => setPanel(!panelOpen)}
          >
            <PanelRight />
          </IconButton>
        </>
      }
    >
      {title}
      {state && (
        <Chip testId="environment-state" tone={state.tone} tip={state.tip}>
          {state.text}
        </Chip>
      )}
      <Button
        size="sm"
        variant="ghost"
        className="no-drag"
        data-testid="environment-pause"
        icon={paused ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
        title={
          paused
            ? 'Abrir de novo ao assistente'
            : 'Fechar ao assistente e parar o que ele está fazendo (os comandos em segundo plano seguem)'
        }
        onClick={() => {
          patchConfig(chat.id, { mcpEnvironment: { ...env, paused: !paused } })
          void flushConfig(chat.id)
        }}
      >
        {paused ? 'Retomar' : 'Pausar'}
      </Button>
      {badges}
    </TopBar>
  )
}

export function EmptyEnvironment({ chat }: { chat: Chat }): React.JSX.Element {
  const homeDir = useStore((s) => s.homeDir)
  const description = chat.config.mcpEnvironment?.description
  return (
    <div className="flex animate-fade-in flex-col items-center pt-[16vh] text-center">
      <span className="flex size-11 items-center justify-center rounded-card bg-accent-soft text-accent-strong">
        <Plug className="size-5" />
      </span>
      <p className="mt-4 text-[15px] font-medium text-fg">Nenhuma ação ainda</p>
      <p className="mt-1 max-w-[440px] text-[13px] leading-relaxed text-subtle">
        O que o assistente fizer aqui aparece nesta tela, com os pedidos de aprovação.
      </p>
      <code className="mt-4 font-mono text-[12.5px] text-muted">
        {compactPath(chat.config.cwd, homeDir, 60)}
      </code>
      {description && (
        <p className="mt-2 max-w-[440px] text-[13px] leading-relaxed text-muted">{description}</p>
      )}
    </div>
  )
}

/** Definições do ambiente (no lugar das configurações do chat): o que vale nele, numa página só. */
export function EnvironmentConfig({ chat }: { chat: Chat }): React.JSX.Element {
  const patchConfig = useStore((s) => s.patchConfig)
  const renameChat = useStore((s) => s.renameChat)
  const deleteChat = useStore((s) => s.deleteChat)
  const run = useStore((s) => s.run)
  const homeDir = useStore((s) => s.homeDir)
  const bwrap = useStore((s) => s.capabilities.bwrap)
  const env = chat.config.mcpEnvironment!
  const patch = (p: Partial<ChatConfig>): void => patchConfig(chat.id, p)
  const [title, setTitle] = useState(chat.title)
  const [description, setDescription] = useState(env.description ?? '')
  const [purpose, setPurpose] = useState(env.purpose)
  const [confirm, setConfirm] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useConfigFocusScroll(ref)
  const commit = (): void => {
    // apagado enquanto as definições estavam abertas: nada a gravar
    const cur = useStore.getState().chats.find((c) => c.id === chat.id)
    if (!cur?.config.mcpEnvironment) return
    const t = title.trim()
    if (t && t !== cur.title) void renameChat(chat.id, t)
    const was = cur.config.mcpEnvironment
    const next = { purpose: purpose.trim(), description: environmentDescription(description) }
    if (next.purpose !== was.purpose.trim() || next.description !== (was.description ?? ''))
      patch({ mcpEnvironment: { ...was, ...next } })
  }
  // fechar (Esc, ×) com um campo editado também salva
  const latest = useRef(commit)
  useLayoutEffect(() => {
    latest.current = commit
  })
  useEffect(() => () => latest.current(), [])
  const pick = async (): Promise<void> => {
    const cwd = await run(() => api.fs.pickDirectory(), 'Erro ao escolher pasta')
    if (cwd) patch({ cwd })
  }
  return (
    <div
      ref={ref}
      data-testid="environment-settings"
      data-page-scroll
      className="min-h-0 flex-1 overflow-y-auto px-6 pt-5 pb-6"
    >
      <PageSection first title="Ambiente">
        <div className="space-y-4">
          <div>
            <Label>Nome</Label>
            <input
              className="field"
              aria-label="Nome do ambiente"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onBlur={() => {
                if (!title.trim()) setTitle(chat.title)
                commit()
              }}
            />
          </div>
          <DescriptionField value={description} onChange={setDescription} onBlur={commit} />
          <PurposeField value={purpose} onChange={setPurpose} onBlur={commit} />
          {!chat.liveViewer && (
            <div>
              <Label help="O terminal começa aqui.">Pasta</Label>
              <button
                type="button"
                onClick={() => void pick()}
                className="field group flex h-9 w-full min-w-0 items-center gap-2.5 text-left"
              >
                <FolderOpen className="size-4 shrink-0 text-subtle group-hover:text-fg" />
                <span
                  className="min-w-0 flex-1 truncate font-mono text-[12.5px]"
                  title={chat.config.cwd}
                >
                  {compactPath(chat.config.cwd, homeDir, 70)}
                </span>
                <span className="text-[12px] text-subtle group-hover:text-fg">Alterar</span>
              </button>
            </div>
          )}
          <AskOutside
            checked={chat.config.confineToRoot !== false}
            onChange={(confineToRoot) => patch({ confineToRoot })}
          />
          {bwrap && (
            <ToggleRow
              label="Terminal isolado"
              help="Só a pasta fica gravável; a rede continua liberada. A placa de vídeo não funciona com isto ligado."
              checked={!!chat.config.sandboxBash}
              onChange={(sandboxBash) => patch({ sandboxBash })}
            />
          )}
        </div>
      </PageSection>
      <FlatSectionsCtx.Provider value={{ titles: true }}>
        <div className="page-section space-y-6">
          <ChatApprovalSection cfg={chat.config} patch={patch} chatScope />
          <SmartApproveSection cfg={chat.config} patch={patch} chatId={chat.id} part="main" />
        </div>
      </FlatSectionsCtx.Provider>
      {!chat.liveViewer && (
        <PageSection title="Apagar">
          <div className="flex items-center gap-3">
            <p className="min-w-0 flex-1 text-[13px] text-subtle">
              O histórico das ações some. Os arquivos da pasta ficam.
            </p>
            {confirm && (
              <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
                Cancelar
              </Button>
            )}
            <Button
              size="sm"
              variant="danger"
              onClick={() => (confirm ? void deleteChat(chat.id) : setConfirm(true))}
            >
              {confirm ? 'Apagar ambiente' : 'Apagar…'}
            </Button>
          </div>
        </PageSection>
      )}
    </div>
  )
}
