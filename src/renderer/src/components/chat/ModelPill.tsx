import { ChevronRight, Sparkles } from 'lucide-react'
import { useRef, useState } from 'react'
import { isEngineKind, providerKind } from '@shared/providerKinds'
import type { Chat, ChatConfig } from '@shared/types'
import { useChatRequirements } from '../../lib/chatCompat'
import { cn } from '../../lib/format'
import { barAttrs, useBarLevel } from '../../lib/useBarCollapse'
import { useStore } from '../../store'
import { ModelInfoLine, ReasoningField } from '../panel/editors'
import { ChatInheritProvider, InheritMark } from '../panel/inherit'
import { Popover } from '../ui/layers'
import { ModelPicker } from '../ui/ModelPicker'
import { Tip } from '../ui/Tooltip'

/**
 * Pílula "<Provedor> · <nome do modelo>" na barra do composer (antes no cabeçalho): clique →
 * popover com o seletor de modelo e o raciocínio (2026-12-04 — trocar sem abrir as configurações;
 * "Mais opções" leva a Configurações do chat › Modelo). Tooltip com o ID e o endpoint para onde vai
 * o `model`. Na subsessão mostra o par dela e o clique abre as configurações (a config é do chat
 * inteiro). Recolhe (BAR_ITEMS['model-pill']): completo → só o nome do modelo → ícone.
 */
export function ModelPill({
  providerId,
  model,
  chat,
  sub = false
}: {
  providerId: string
  model: string
  chat: Chat
  /** Subsessão aberta: mostra o par dela; o clique vai para as configurações do chat. */
  sub?: boolean
}): React.JSX.Element {
  const focusConfig = useStore((s) => s.focusConfig)
  const provider = useStore((s) => s.providers.find((p) => p.id === providerId))
  const level = useBarLevel('model-pill')
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const info = useStore((s) => s.models[providerId]?.list.find((m) => m.id === model))
  const [vendor, name] = pillLabel(model, info?.name)
  const label = info?.name && info.name !== model ? `${info.name} (${model})` : model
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
                  deste computador (assinatura)
                </>
              ) : (
                <>
                  Enviado como <code className="font-mono">model</code> para{' '}
                  {provider
                    ? `${provider.baseUrl}/${providerKind(provider) === 'anthropic' ? 'messages' : providerKind(provider) === 'chatgpt' ? 'responses (assinatura ChatGPT)' : 'chat/completions'}`
                    : 'o endpoint do provedor'}
                </>
              )}{' '}
              · {sub ? 'clique para trocar' : 'clique para trocar o modelo ou o raciocínio'}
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
          aria-haspopup={sub ? undefined : 'dialog'}
          aria-expanded={sub ? undefined : open}
          onClick={(e) => {
            e.stopPropagation()
            if (sub) focusConfig('modelo')
            else setOpen((v) => !v)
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
        open={open && !sub}
        onClose={() => setOpen(false)}
        anchor={anchor}
        width={340}
        align="end"
        maxHeight={480}
      >
        <ModelQuick chat={chat} onClose={() => setOpen(false)} />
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
        className="space-y-3 overflow-y-auto p-3"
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
