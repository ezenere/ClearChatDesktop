// Peças da página Chat das configurações do chat (eram as seções da aba Chat do painel): persona de
// origem, uso do contexto, o diretório raiz e a janela/compactação com a janela conhecida.
import { AlertTriangle, BookmarkPlus, FolderOpen, Layers, RotateCcw } from 'lucide-react'
import { useState } from 'react'
import { snapshotPreset } from '@shared/presets'
import type { Chat, ChatConfig, Session } from '@shared/types'
import { api } from '../../lib/api'
import { compactPath, formatTokens } from '../../lib/format'
import { useContextInfo } from '../../lib/useContextInfo'
import { withInheritedVoice } from '../../lib/voice/voiceChoice'
import { isBusy, useStore } from '../../store'
import { ContextWindowInfo, RootInfo } from '../apiDocs'
import { ContextSettingsSection } from '../panel/editors'
import { CollapsibleSection } from '../panel/fields'
import { useInherit } from '../panel/inheritContext'
import { PresetIcon } from '../presets/PresetIcon'
import { SavePresetDialog } from '../presets/SavePresetDialog'
import { Chip } from '../ui/Chip'
import { Button } from '../ui/controls'
import { Select } from '../ui/Select'
import { useChatEnv, useChatRoot } from '../../lib/chatEnv'
import { isOutdatedHostEnv } from '@shared/hostEnv'
import { HostFolderPicker } from './HostFolderPicker'

const NO_PERSONA = '__none__'

/**
 * Persona do chat (herança ao vivo, protocolo 1.10.0): seletor — outra persona mantém os campos
 * próprios do chat e os outros passam a segui-la; "Nenhuma" congela (explica antes de aplicar) —,
 * quantos campos são deste chat (voltar a herdar todos) e "Salvar como persona".
 */
export function ChatInfoSection({ chat }: { chat: Chat }): React.JSX.Element {
  const presets = useStore((s) => s.presets)
  const flushConfig = useStore((s) => s.flushConfig)
  const setChatPersona = useStore((s) => s.setChatPersona)
  const inh = useInherit()
  const [saveOpen, setSaveOpen] = useState(false)
  const [confirmNone, setConfirmNone] = useState(false)
  const viewer = !!chat.liveViewer
  const presetId = chat.config.presetId ?? null
  const origin = presetId ? (presets.find((p) => p.id === presetId) ?? null) : null
  const legacy = !!origin && !inh && !chat.config.overrides
  const own = inh?.own ?? []
  const options = [
    ...presets.map((p) => ({
      value: p.id,
      label: p.name,
      description: p.description || undefined
    })),
    ...(presetId && !origin ? [{ value: presetId, label: '(persona apagada)' }] : []),
    {
      value: NO_PERSONA,
      label: 'Nenhuma',
      description: 'Congela os valores atuais; não acompanha nenhuma persona'
    }
  ]
  const inheritTip = inh
    ? `Segue “${inh.personaName}” ao vivo: o que você não mudou aqui acompanha a persona (e, onde ela não define, “Novos chats”). Os campos deste chat ficam marcados com “neste chat”.`
    : legacy
      ? `Cópia de “${origin?.name ?? ''}” feita na criação — passa a herdar ao vivo na próxima sincronização.`
      : presetId && !origin
        ? 'A persona deste chat não existe neste dispositivo: valem os valores do próprio chat.'
        : 'Sem persona: todos os valores são deste chat. Escolha uma para herdar dela ao vivo (os campos que você mudou continuam deste chat).'
  const pick = (v: string): void => {
    if (v === (presetId ?? NO_PERSONA)) return
    if (v === NO_PERSONA) {
      setConfirmNone(true)
      return
    }
    setConfirmNone(false)
    void setChatPersona(chat.id, v)
  }
  const name = origin ? origin.name : presetId ? '(persona apagada)' : 'Nenhuma'
  return (
    <CollapsibleSection
      id="chat-persona"
      title="Persona"
      summary={{
        text: own.length
          ? `${name} · ${own.length === 1 ? '1 campo deste chat' : `${own.length} campos deste chat`}`
          : name,
        changed: own.length > 0
      }}
      aside={
        <Button
          size="sm"
          variant="ghost"
          icon={<BookmarkPlus className="size-3.5" />}
          onClick={() => {
            void flushConfig(chat.id)
            setSaveOpen(true)
          }}
        >
          Salvar como persona
        </Button>
      }
    >
      <div className="group-card">
        <div className="settings-row flex-row! items-center gap-3">
          <PresetIcon icon={origin?.icon} size="sm" />
          <div className="min-w-0 flex-1 text-[14px] leading-5 text-fg">Persona de origem</div>
          <Select
            label="Persona de origem"
            value={confirmNone ? NO_PERSONA : (presetId ?? NO_PERSONA)}
            options={options}
            onChange={pick}
            menuMinWidth={240}
            className="w-[220px]"
          />
          <span data-testid="chat-preset" className="sr-only">
            {name}
          </span>
        </div>
      </div>
      {confirmNone ? (
        <div data-testid="persona-none-confirm" className="alert alert-warning text-muted">
          <AlertTriangle aria-hidden />
          <div className="min-w-0 flex-1 space-y-2.5">
            <p>
              Sem persona, este chat fica com os valores que usa agora
              {origin ? <> (os herdados de “{origin.name}” são copiados para ele)</> : null} e deixa
              de acompanhar mudanças da persona e de “Novos chats”. Os campos que você já mudou
              continuam marcados — valem de novo se escolher uma persona depois.
            </p>
            <div className="flex justify-end gap-1.5">
              <Button size="sm" variant="ghost" onClick={() => setConfirmNone(false)}>
                Cancelar
              </Button>
              <Button
                size="sm"
                variant="secondary"
                data-testid="persona-none-apply"
                onClick={() => {
                  setConfirmNone(false)
                  void setChatPersona(chat.id, null)
                }}
              >
                Ficar sem persona
              </Button>
            </div>
          </div>
        </div>
      ) : (
        // estado da herança como chip (explicação no tooltip); à vista só o que pede ação
        <div
          data-testid="persona-inherit-note"
          className="flex min-h-7 flex-wrap items-center gap-2 px-0.5"
        >
          <Chip
            tone={inh ? 'accent' : presetId && !origin ? 'warning' : 'neutral'}
            tip={inheritTip + (viewer ? ' A troca é feita no dispositivo que guarda o chat.' : '')}
          >
            {inh
              ? 'segue ao vivo'
              : legacy
                ? 'cópia da criação'
                : presetId && !origin
                  ? 'persona ausente'
                  : 'sem persona'}
            <span className="sr-only"> — {inheritTip}</span>
          </Chip>
          {inh && own.length > 0 && (
            <>
              <span className="text-[13px] text-accent-strong">
                {own.length === 1 ? '1 campo é' : `${own.length} campos são`} deste chat
              </span>
              <Button
                size="sm"
                variant="ghost"
                data-testid="inherit-revert-all"
                icon={<RotateCcw aria-hidden className="size-3.5" />}
                onClick={() => inh.revert(own)}
                className="ml-auto"
              >
                Voltar a herdar tudo
              </Button>
            </>
          )}
        </div>
      )}
      <SavePresetDialog
        open={saveOpen}
        onClose={() => setSaveOpen(false)}
        // chat só ao vivo de outro dispositivo: a pasta é do host — não vira a pasta local da persona
        cwd={viewer ? null : chat.config.cwd}
        base={origin}
        buildConfig={(mode, includeCwd) => {
          // a voz/transcrição herdada ao vivo da persona de origem vai junto (o chat não a guarda)
          const cfg = snapshotPreset(withInheritedVoice(chat.config, origin?.config.voice), {
            includeCwd: includeCwd && !viewer
          })
          // ao atualizar a persona a partir de um chat ao vivo, a pasta dela fica como estava
          return viewer && mode === 'update' && origin?.config.cwd
            ? { ...cfg, cwd: origin.config.cwd }
            : cfg
        }}
        // a persona salva é igual ao chat: o chat passa a segui-la por inteiro
        onSaved={(p) => void setChatPersona(chat.id, p.id, { inheritAll: true })}
      />
    </CollapsibleSection>
  )
}

/**
 * Diretório raiz do chat: o caminho e "Alterar…" (as opções da raiz ficam em Raiz e ambiente). Chat
 * que roda em outro dispositivo (1.28.0): a raiz e a home do HOST, e "Alterar…" abre as pastas do
 * host (`fs.dirs`) e grava lá (`chat.root`); host celular = sem raiz.
 */
export function ChatRootSection({ chat }: { chat: Chat }): React.JSX.Element {
  const patchConfig = useStore((s) => s.patchConfig)
  const run = useStore((s) => s.run)
  const showFolder = useStore((s) => s.showFolder)
  const closeChatConfig = useStore((s) => s.closeChatConfig)
  const openChat = useStore((s) => s.openChat)
  const isViewed = useStore((s) => s.view.kind === 'chat' && s.view.chatId === chat.id)
  const root = useChatRoot(chat)
  const { remote, env } = useChatEnv()
  const [picking, setPicking] = useState(false)
  const cwd = root.cwd ?? ''
  // host antigo (sem `fs.dirs`) ou offline: sem como escolher a pasta de lá agora
  const canPick = !remote || (!remote.offline && !isOutdatedHostEnv(env))
  const pick = async (): Promise<void> => {
    if (remote) {
      setPicking(true)
      return
    }
    const d = await run(() => api.fs.pickDirectory(), 'Erro ao escolher pasta')
    if (d) patchConfig(chat.id, { cwd: d })
  }
  return (
    <CollapsibleSection
      id="root"
      section="raiz"
      title="Diretório raiz"
      aside={<RootInfo side="left" />}
    >
      <div data-testid="chat-root" className="group-card">
        <div className="settings-row flex-row! items-center gap-3">
          <span className="icon-tile">
            <FolderOpen />
          </span>
          <span
            data-testid="chat-root-path"
            className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-muted"
            title={cwd || undefined}
          >
            {root.phone
              ? 'sem pasta raiz (o host é um celular)'
              : cwd
                ? compactPath(cwd, root.home, 48)
                : remote
                  ? 'desconhecida'
                  : compactPath(cwd, root.home, 48)}
          </span>
          {!root.phone && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                // o painel de arquivos é o do chat aberto (o modal pode ser de outro — "Propriedades")
                closeChatConfig()
                if (!isViewed) void openChat(chat.id)
                showFolder(chat.id, cwd)
              }}
            >
              Ver arquivos
            </Button>
          )}
          {!root.phone && (remote ? true : !chat.liveViewer) && (
            <Button
              size="sm"
              variant="ghost"
              disabled={!canPick}
              data-testid="chat-root-change"
              onClick={() => void pick()}
            >
              Alterar…
            </Button>
          )}
        </div>
      </div>
      {remote && (
        <HostFolderPicker
          chatId={chat.id}
          hostName={remote.hostName}
          current={root.cwd}
          open={picking}
          onClose={() => setPicking(false)}
        />
      )}
    </CollapsibleSection>
  )
}

/** Medidor e janela do contexto da sessão aberta (ou da principal). */
function useChatContext(chat: Chat): {
  info: ReturnType<typeof useContextInfo>
  session: Session | undefined
} {
  const viewSessionId = useStore((s) => (s.view.kind === 'chat' ? s.view.sessionId : null))
  const viewSession = useStore((s) => (viewSessionId ? s.sessions[viewSessionId] : undefined))
  const mainSession = useStore((s) => s.sessions[chat.mainSessionId])
  const session = viewSession ?? mainSession
  const c = chat.config
  const info = useContextInfo(
    chat,
    session ?? {
      id: chat.mainSessionId,
      chatId: chat.id,
      parentSessionId: null,
      parentToolCallId: null,
      depth: 0,
      model: c.model,
      title: '',
      task: null,
      status: 'idle',
      createdAt: 0
    }
  )
  return { info, session }
}

export function ContextSection({ chat }: { chat: Chat }): React.JSX.Element {
  const compact = useStore((s) => s.compact)
  const { info, session } = useChatContext(chat)
  const compacting = useStore((s) => (session ? s.compactions[session.id] : undefined))
  const isSub = !!session && session.depth > 0
  const used = info.usage
    ? `${info.usage.estimated ? '~' : ''}${formatTokens(info.usage.used)}${info.window ? ` / ${formatTokens(info.window)} · ${Math.round((info.pct ?? 0) * 100)}%` : ''}`
    : null
  return (
    <CollapsibleSection
      id="context"
      title="Contexto"
      section="contexto"
      summary={used ?? 'sem uso ainda'}
      aside={
        <>
          <ContextWindowInfo />
          <Button
            size="sm"
            variant="secondary"
            disabled={isSub || !info.canCompact || !!compacting}
            loading={compacting?.state === 'running'}
            icon={<Layers className="size-3.5" />}
            onClick={() => session && void compact(session.id)}
          >
            {isSub
              ? 'Subagentes compactam sozinhos'
              : compacting?.state === 'scheduled'
                ? 'Compactação agendada'
                : session && isBusy(session.status)
                  ? 'Compactar no próximo passo'
                  : 'Compactar agora'}
          </Button>
        </>
      }
    >
      {/* duas linhas de informação no card agrupado: rótulo 14 à esquerda, valor 13 à direita */}
      <div className="group-card">
        <div className="settings-row flex-row! items-center gap-4">
          <span className="text-[14px] leading-5 text-fg">Em uso</span>
          <span className="ml-auto text-[13px] text-muted tabular-nums">{used ?? '—'}</span>
        </div>
        <div className="settings-row flex-row! items-center gap-4">
          <span className="text-[14px] leading-5 text-fg">Janela</span>
          <span className="ml-auto text-[13px] text-muted">
            {info.window
              ? `${info.window.toLocaleString('pt-BR')} tokens · ${info.source === 'override' ? 'definida aqui' : 'do modelo'}`
              : 'não informada pelo provedor'}
          </span>
        </div>
      </div>
    </CollapsibleSection>
  )
}

/** Janela e compactação do chat (a janela conhecida do modelo semeia o "definir manualmente"). */
export function ChatCompactionSection({
  chat,
  patch
}: {
  chat: Chat
  patch: (p: Partial<ChatConfig>) => void
}): React.JSX.Element {
  const { info } = useChatContext(chat)
  return <ContextSettingsSection cfg={chat.config} patch={patch} knownWindow={info.window} />
}
