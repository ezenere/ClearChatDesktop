// Configurações do chat › Geral (2026-12-04): o título (renomear e "Gerar título"), as informações
// do chat (persona, modelo, pasta, onde roda, datas, id — cada uma leva à página onde muda) e
// "Apagar chat" com confirmação. Só no chat (a persona tem o próprio cabeçalho). É a página que
// "Propriedades" e o ⚙ abrem.
import { Check, ChevronRight, Copy, Trash2, WandSparkles } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { autoTitleEnabled, normalizeAutoTitleSettings } from '@shared/autoTitle'
import type { Chat } from '@shared/types'
import { formatFullDateTime } from '../../lib/dates'
import { useStore } from '../../store'
import { InheritInfo } from '../panel/inherit'
import { PresetIcon } from '../presets/PresetIcon'
import { cn, shortPath } from '../../lib/format'
import { useChatRoot, useRemoteModelName } from '../../lib/chatEnv'
import { useHostInfo } from '../sync/hooks'
import { Button, IconButton } from '../ui/controls'
import { ModelLabel } from '../ui/ModelLabel'
import { SettingsGroup, SettingsRow } from '../ui/settingsRows'

export function ChatGeneralSection({
  chat,
  go
}: {
  chat: Chat
  /** Vai a outra página das configurações do chat (`['model']`, `['chat']`). */
  go: (path: string[]) => void
}): React.JSX.Element {
  const preset = useStore((s) =>
    chat.config.presetId ? s.presets.find((p) => p.id === chat.config.presetId) : undefined
  )
  const host = useHostInfo(chat.id)
  // chat que roda em outro dispositivo (1.28.0): a pasta e o nome do modelo são os do host
  const root = useChatRoot(chat)
  const modelName = useRemoteModelName(chat.config.providerId, chat.config.model)
  const where = chat.liveViewer
    ? `${chat.liveViewer.hostName} (ao vivo)`
    : host && host.mode !== 'off'
      ? host.host && !host.host.self
        ? host.host.name
        : 'este computador'
      : null
  return (
    <div className="space-y-6" data-testid="chat-general">
      <TitleField chat={chat} remote={root.remote} />
      <SettingsGroup title="Informações">
        <dl>
          <InfoRow
            label="Persona"
            // acima do botão da linha inteira (o `after:` do chevron), para o hover abrir o (i)
            labelAside={<InheritInfo className="relative z-10" />}
            onOpen={() => go(['chat'])}
            openLabel="Trocar a persona"
          >
            {chat.config.presetId ? (
              <span className="flex min-w-0 items-center gap-1.5">
                <PresetIcon icon={preset?.icon} size="sm" />
                <span className="truncate">{preset?.name ?? '(persona apagada)'}</span>
              </span>
            ) : (
              <span className="text-subtle">Nenhuma</span>
            )}
          </InfoRow>
          <InfoRow label="Modelo" onOpen={() => go(['model'])} openLabel="Trocar o modelo">
            <ModelLabel
              providerId={chat.config.providerId}
              model={chat.config.model}
              modelName={modelName}
              className="min-w-0 truncate"
            />
          </InfoRow>
          <InfoRow label="Pasta raiz" onOpen={() => go(['chat'])} openLabel="Trocar a pasta">
            {root.cwd ? (
              <span
                className="truncate font-mono text-[12px]"
                title={root.cwd}
                data-testid="chat-general-root"
              >
                {root.remote ? shortPath(root.cwd, root.home) : root.cwd}
              </span>
            ) : (
              <span className="text-subtle">
                {root.phone ? 'nenhuma (o host é um celular)' : 'nenhuma'}
              </span>
            )}
          </InfoRow>
          {where && <InfoRow label="Executa em">{where}</InfoRow>}
          <InfoRow label="Criado em">{formatFullDateTime(chat.createdAt)}</InfoRow>
          <InfoRow label="Última atividade">{formatFullDateTime(chat.updatedAt)}</InfoRow>
          <InfoRow label="ID">
            <CopyId id={chat.id} />
          </InfoRow>
        </dl>
      </SettingsGroup>
      {/* chat só ao vivo de outro dispositivo: só o dispositivo que o guarda apaga */}
      {!chat.liveViewer && <DeleteChat chat={chat} />}
    </div>
  )
}

/** Título: salva no Enter, ao sair do campo e ao fechar (Esc fecha o modal). Vazio → volta ao atual. */
function TitleField({ chat, remote }: { chat: Chat; remote: boolean }): React.JSX.Element {
  const renameChat = useStore((s) => s.renameChat)
  const generateTitle = useStore((s) => s.generateTitle)
  const autoTitle = useStore((s) =>
    autoTitleEnabled(normalizeAutoTitleSettings(s.settings.autoTitle))
  )
  // rascunho só enquanto edita: sem ele, o campo mostra o título atual (renomeado por fora —
  // título automático, outro dispositivo — acompanha)
  const [draft, setDraft] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const latest = useRef({ draft, saved: chat.title })
  useLayoutEffect(() => {
    latest.current = { draft, saved: chat.title }
  })
  const commit = (): void => {
    const { draft: d, saved } = latest.current
    if (d === null) return
    const t = d.trim()
    if (t && t !== saved) void renameChat(chat.id, t)
    setDraft(null)
  }
  // fechar o modal (Esc, ×) com o campo editado também salva
  useEffect(() => () => commit(), []) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div>
      <h3 className="mb-2 px-0.5 text-[15px] leading-[22px] font-semibold text-fg">Título</h3>
      <div className="flex items-center gap-2">
        <input
          className="field min-w-0 flex-1"
          aria-label="Título do chat"
          data-testid="chat-general-title"
          placeholder="Novo chat"
          value={draft ?? chat.title}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              e.currentTarget.blur()
            }
          }}
        />
        {/* sem título ainda = sem 1ª mensagem (o modelo do título parte dela); chat remoto: o
            título rodaria NESTE aparelho (provedor daqui) — escondido */}
        {autoTitle && chat.title && !remote && (
          <Button
            icon={<WandSparkles className="size-3.5" />}
            loading={busy}
            data-testid="chat-general-generate-title"
            onClick={() => {
              setBusy(true)
              void generateTitle(chat.id).finally(() => setBusy(false))
            }}
          >
            Gerar título
          </Button>
        )}
      </div>
    </div>
  )
}

function InfoRow({
  label,
  labelAside,
  children,
  onOpen,
  openLabel
}: {
  label: string
  /** Logo depois do rótulo (ex.: o (i) da herança da persona). */
  labelAside?: ReactNode
  children: ReactNode
  onOpen?: () => void
  openLabel?: string
}): React.JSX.Element {
  // linha do card agrupado: rótulo 14 à esquerda, valor 13 à direita; com destino, a linha inteira é
  // o botão (como as PageLinks) e o chevron fica no fim
  return (
    <div
      className={cn('settings-row group flex-row! items-center gap-4', onOpen && 'hover:bg-hover')}
    >
      <dt className="flex shrink-0 items-center gap-1.5 text-[14px] leading-5 text-fg">
        {label}
        {labelAside}
      </dt>
      <dd className="flex min-w-0 flex-1 items-center justify-end text-[13px] leading-[18px] text-muted">
        {children}
      </dd>
      {onOpen && (
        <button
          type="button"
          aria-label={openLabel}
          onClick={onOpen}
          className="shrink-0 text-faint outline-none group-hover:text-muted after:absolute after:inset-0 after:rounded-[inherit] focus-visible:after:ring-[1.5px] focus-visible:after:ring-subtle focus-visible:after:ring-inset"
        >
          <ChevronRight aria-hidden className="size-4" />
        </button>
      )}
    </div>
  )
}

function CopyId({ id }: { id: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <code className="truncate font-mono text-[12px] text-muted">{id}</code>
      <IconButton
        size="xs"
        label="Copiar ID do chat"
        className="-my-1"
        onClick={() => {
          void navigator.clipboard.writeText(id).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1200)
          })
        }}
      >
        {copied ? <Check className="text-success" /> : <Copy />}
      </IconButton>
    </span>
  )
}

/**
 * "Apagar chat…" → confirmação na própria linha (forma única: texto + Cancelar ghost + Apagar
 * danger, à direita). O modal fecha sozinho quando o chat some.
 */
function DeleteChat({ chat }: { chat: Chat }): React.JSX.Element {
  const deleteChat = useStore((s) => s.deleteChat)
  const [confirm, setConfirm] = useState(false)
  return (
    <SettingsGroup>
      <SettingsRow
        title="Apagar chat"
        description={
          confirm ? (
            <span className="text-muted">
              Apagar “{chat.title || 'Novo chat'}”? A conversa e os subagentes dela somem — não dá
              para desfazer.
            </span>
          ) : (
            'A conversa e os subagentes dela'
          )
        }
        control={
          confirm ? (
            <>
              <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
                Cancelar
              </Button>
              <Button
                size="sm"
                variant="danger"
                icon={<Trash2 className="size-3.5" />}
                data-testid="chat-general-delete-confirm"
                onClick={() => void deleteChat(chat.id)}
              >
                Apagar chat
              </Button>
            </>
          ) : (
            <Button
              size="sm"
              variant="danger"
              icon={<Trash2 className="size-3.5" />}
              data-testid="chat-general-delete"
              onClick={() => setConfirm(true)}
            >
              Apagar…
            </Button>
          )
        }
      />
    </SettingsGroup>
  )
}
