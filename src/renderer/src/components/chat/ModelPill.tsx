import { ChevronRight, Sparkles } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { activePath } from '@shared/branches'
import { subagentEffort } from '@shared/delegate'
import { sessionProviderId } from '@shared/models'
import { isEngineKind, providerKind } from '@shared/providerKinds'
import { subagentModelBlock } from '@shared/subagentModel'
import type { Chat, ChatConfig, Session } from '@shared/types'
import { api } from '../../lib/api'
import { useChatRequirements } from '../../lib/chatCompat'
import { cn } from '../../lib/format'
import { barAttrs, useBarLevel } from '../../lib/useBarCollapse'
import { useStore } from '../../store'
import { useChatEnv, useModelInfo, useRemoteModelName } from '../../lib/chatEnv'
import { ModelInfoLine, ReasoningField } from '../panel/editors'
import { ChatInheritProvider, InheritMark } from '../panel/inherit'
import { useHostInfo } from '../sync/hooks'
import { Popover } from '../ui/layers'
import { ModelLabel } from '../ui/ModelLabel'
import { ModelPicker } from '../ui/ModelPicker'
import { Tip } from '../ui/Tooltip'

/**
 * Pílula "<Provedor> · <nome do modelo>" na barra do composer (antes no cabeçalho): clique →
 * popover com o seletor de modelo e o raciocínio (2026-12-04 — trocar sem abrir as configurações;
 * "Mais opções" leva a Configurações do chat › Modelo). Tooltip com o ID e o endpoint para onde vai
 * o `model`. Na subsessão mostra o par dela e o popover troca o modelo DELE (2026-12-07 — antes
 * abria as configurações do chat inteiro; ver SubModelQuick). Recolhe (BAR_ITEMS['model-pill']):
 * completo → só o nome do modelo → ícone.
 */
export function ModelPill({
  providerId,
  model,
  chat,
  session
}: {
  providerId: string
  model: string
  chat: Chat
  /** Sessão do composer: numa subsessão (depth > 0) o popover troca o modelo dela. */
  session?: Session
}): React.JSX.Element {
  const sub = !!session && session.depth > 0
  const provider = useStore((s) => s.providers.find((p) => p.id === providerId))
  const level = useBarLevel('model-pill')
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const info = useModelInfo(providerId || null, model, { load: false })
  // chat que roda em outro dispositivo (1.28.0): o nome pela lista do host (ou o do anúncio ao
  // vivo); o motor roda lá; abrir a pílula pede de novo o ambiente e a lista ao host
  const { remote } = useChatEnv()
  const remoteName = useRemoteModelName(providerId, model)
  const loadHostEnv = useStore((s) => s.loadHostEnv)
  const loadHostModels = useStore((s) => s.loadHostModels)
  const shownName = info?.name ?? remoteName
  const [vendor, name] = pillLabel(model, shownName)
  const label = shownName && shownName !== model ? `${shownName} (${model})` : model
  return (
    <>
      <Tip
        label={
          <span className="max-w-[360px]">
            <span className="text-muted">{provider?.name ?? 'Provedor removido'}</span>
            <span className="text-faint"> · </span>
            <span className="font-mono">{model || 'sem modelo'}</span>
            <span className="block text-[12px] text-subtle">
              {provider && isEngineKind(providerKind(provider)) ? (
                <>
                  Roda pelo{' '}
                  <code className="font-mono">
                    {providerKind(provider) === 'claude-code' ? 'claude' : 'agy'}
                  </code>{' '}
                  {remote ? `no ${remote.hostName}` : 'deste computador'} (assinatura)
                </>
              ) : (
                <>
                  Enviado como <code className="font-mono">model</code> para{' '}
                  {provider
                    ? `${provider.baseUrl}/${providerKind(provider) === 'anthropic' ? 'messages' : providerKind(provider) === 'chatgpt' ? 'responses (assinatura ChatGPT)' : 'chat/completions'}`
                    : 'o endpoint do provedor'}
                </>
              )}
              {remote && !(provider && isEngineKind(providerKind(provider)))
                ? ` · roda no ${remote.hostName}`
                : ''}{' '}
              ·{' '}
              {sub
                ? 'clique para trocar o modelo deste subagente'
                : 'clique para trocar o modelo ou o raciocínio'}
            </span>
          </span>
        }
        side="top"
      >
        <button
          ref={anchor}
          type="button"
          data-testid="model-pill"
          {...barAttrs('model-pill', level)}
          aria-label={`Modelo: ${provider?.name ?? 'provedor removido'} · ${label || 'sem modelo'}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={(e) => {
            e.stopPropagation()
            if (!open && remote && !remote.offline) {
              void loadHostEnv(remote.chatId, true)
              if (providerId) void loadHostModels(remote.chatId, providerId, true)
            }
            setOpen((v) => !v)
          }}
          className={cn(
            'no-drag flex h-7 min-w-0 shrink-0 items-center gap-1.5 rounded-full bg-hover text-[12px] whitespace-nowrap text-subtle hover:bg-active hover:text-fg',
            level === 2 ? 'w-7 justify-center' : 'px-2.5',
            level === 0 && 'max-w-[300px]',
            open && 'bg-active text-fg'
          )}
        >
          <Sparkles className="size-3.5 shrink-0 text-accent-strong" />
          {level === 0 && (
            <>
              <span
                data-testid="model-pill-provider"
                className={cn(
                  'max-w-[110px] shrink-0 truncate',
                  provider ? 'text-subtle' : 'text-warning'
                )}
              >
                {provider?.name ?? 'provedor removido'}
              </span>
              <span className="shrink-0 text-faint">·</span>
              {vendor && <span className="shrink-0 text-faint">{vendor}</span>}
            </>
          )}
          {level < 2 && (
            <span className={cn('truncate font-medium text-fg', level === 1 && 'max-w-[150px]')}>
              {name || 'sem modelo'}
            </span>
          )}
        </button>
      </Tip>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchor={anchor}
        width={340}
        align="end"
        maxHeight={480}
      >
        {sub && session ? (
          <SubModelQuick chat={chat} session={session} onClose={() => setOpen(false)} />
        ) : (
          <ModelQuick chat={chat} onClose={() => setOpen(false)} />
        )}
      </Popover>
    </>
  )
}

/**
 * Rótulo da pílula (2026-12-04): o nome do modelo (lista do /models) quando conhecido — "Vendor:
 * Nome" vira prefixo apagado + nome —, senão o ID ("vendor/" apagado + resto). O ID fica na tooltip.
 */
function pillLabel(model: string, name?: string): [string, string] {
  const n = name?.trim()
  if (n && n !== model) {
    const i = n.indexOf(': ')
    return i > 0 ? [`${n.slice(0, i)}:`, n.slice(i + 2)] : ['', n]
  }
  const slash = model.indexOf('/')
  return slash > 0 ? [model.slice(0, slash + 1), model.slice(slash + 1)] : ['', model]
}

/** Popover da pílula: modelo + raciocínio do chat (salva na hora, como as configurações). */
function ModelQuick({ chat, onClose }: { chat: Chat; onClose: () => void }): React.JSX.Element {
  const patchConfig = useStore((s) => s.patchConfig)
  const openChatConfig = useStore((s) => s.openChatConfig)
  const main = useStore((s) => s.sessions[chat.mainSessionId])
  const requires = useChatRequirements(main)
  const cfg = chat.config
  const patch = (p: Partial<ChatConfig>): void => patchConfig(chat.id, p)
  return (
    <ChatInheritProvider chat={chat}>
      <div
        role="dialog"
        aria-label="Modelo e raciocínio do chat"
        data-testid="model-quick"
        className="space-y-3 overflow-x-hidden overflow-y-auto p-3"
      >
        <div>
          <div className="mb-1.5 flex items-center gap-1.5">
            <span className="text-[13px] text-subtle">Modelo</span>
            <InheritMark units={['model']} className="ml-auto" />
          </div>
          <ModelPicker
            value={{ providerId: cfg.providerId, model: cfg.model }}
            onChange={(ref) => patch({ providerId: ref.providerId, model: ref.model })}
            requires={requires}
          />
          <div className="mt-1.5 empty:hidden">
            <ModelInfoLine providerId={cfg.providerId} model={cfg.model} />
          </div>
        </div>
        <ReasoningField cfg={cfg} patch={patch} scope={chat.id} />
        <button
          type="button"
          data-testid="model-quick-more"
          onClick={() => {
            onClose()
            openChatConfig(chat.id, 'model')
          }}
          className="-mx-1.5 -mb-1.5 flex h-8 w-[calc(100%+12px)] items-center gap-2 rounded-lg px-2.5 text-left text-[13px] text-muted hover:bg-hover hover:text-fg"
        >
          <span className="min-w-0 flex-1 truncate">
            Mais opções do modelo (system prompt, parâmetros…)
          </span>
          <ChevronRight className="size-4 shrink-0 text-faint" />
        </button>
      </div>
    </ChatInheritProvider>
  )
}

/**
 * Popover da pílula numa SUBSESSÃO (2026-12-07): o modelo DESTE subagente — grava o par na sessão
 * (`api.sessions.setModel`; sincroniza como conteúdo) e vale a partir da próxima chamada dele,
 * inclusive rodando ou dormindo; o agente principal e os outros subagentes não mudam. O raciocínio
 * fica só como informação: o do subagente foi escolhido pelo agente ao delegar (`meta.delegate` da
 * mensagem de tarefa, 1.18.0) e trocá-lo seria reescrever essa mensagem; sem ele, vale o do chat.
 * Chat executado em outro dispositivo (controle remoto, host offline, divergente, ao vivo de outro):
 * sem seletor, com o motivo (`subagentModelBlock`). "Mais opções" = configurações do chat inteiro.
 */
function SubModelQuick({
  chat,
  session,
  onClose
}: {
  chat: Chat
  session: Session
  onClose: () => void
}): React.JSX.Element {
  const run = useStore((s) => s.run)
  const openChatConfig = useStore((s) => s.openChatConfig)
  const block = subagentModelBlock(useHostInfo(chat.id))
  const requires = useChatRequirements(session)
  const providerId = sessionProviderId(chat.config, session)
  const msgs = useStore((s) => s.messages[session.id])
  const own = useMemo(
    () => (msgs ? subagentEffort(activePath(msgs, session.branchSel)) : null),
    [msgs, session.branchSel]
  )
  const chatEffort = chat.config.params?.reasoning_effort ?? null
  return (
    <div
      role="dialog"
      aria-label="Modelo do subagente"
      data-testid="model-quick"
      data-scope="subagent"
      className="space-y-3 overflow-x-hidden overflow-y-auto p-3"
    >
      <div>
        <div className="mb-1.5 text-[13px] text-subtle">Modelo deste subagente</div>
        {block ? (
          <div
            data-testid="sub-model-blocked"
            className="rounded-lg bg-hover px-2.5 py-2 text-[13px] leading-[18px]"
          >
            <ModelLabel providerId={providerId} model={session.model} className="text-fg" />
            <p className="mt-1 text-[12px] text-subtle">{block}</p>
          </div>
        ) : (
          <ModelPicker
            value={{ providerId, model: session.model }}
            onChange={(ref) =>
              void run(
                () => api.sessions.setModel(session.id, ref),
                'Não foi possível trocar o modelo do subagente'
              )
            }
            requires={requires}
            testId="sub-model-picker"
            label="Modelo deste subagente"
          />
        )}
        <div className="mt-1.5 empty:hidden">
          <ModelInfoLine providerId={providerId} model={session.model} />
        </div>
        {!block && (
          <p className="mt-1.5 text-[12px] leading-[17px] text-subtle">
            Vale a partir da próxima chamada dele — também se estiver rodando ou esperando. O agente
            principal e os outros subagentes continuam como estão.
          </p>
        )}
      </div>
      <p data-testid="sub-model-effort" className="text-[12px] leading-[17px] text-subtle">
        Raciocínio:{' '}
        {own ? (
          <>
            <span className="font-mono text-muted">{own}</span> — escolhido pelo agente ao delegar
            (só este subagente)
          </>
        ) : (
          <>
            o do chat
            {chatEffort ? (
              <>
                {' '}
                (<span className="font-mono text-muted">{chatEffort}</span>)
              </>
            ) : (
              ' (padrão do modelo)'
            )}
          </>
        )}
      </p>
      <button
        type="button"
        data-testid="model-quick-more"
        onClick={() => {
          onClose()
          openChatConfig(chat.id, 'model')
        }}
        className="-mx-1.5 -mb-1.5 flex h-8 w-[calc(100%+12px)] items-center gap-2 rounded-lg px-2.5 text-left text-[13px] text-muted hover:bg-hover hover:text-fg"
      >
        <span className="min-w-0 flex-1 truncate">
          Configurações do chat (valem para todas as sessões)
        </span>
        <ChevronRight className="size-4 shrink-0 text-faint" />
      </button>
    </div>
  )
}
