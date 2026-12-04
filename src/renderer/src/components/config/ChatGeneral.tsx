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
import { PresetIcon } from '../presets/PresetIcon'
import { useHostInfo } from '../sync/hooks'
import { Button, Label } from '../ui/controls'
import { ModelLabel } from '../ui/ModelLabel'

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
  const where = chat.liveViewer
    ? `${chat.liveViewer.hostName} (ao vivo)`
    : host && host.mode !== 'off'
      ? host.host && !host.host.self
        ? host.host.name
        : 'este computador'
      : null
  return (
    <div className="space-y-6" data-testid="chat-general">
      <TitleField chat={chat} />
      <div>
        <Label>Informações</Label>
        <dl className="divide-y divide-border/70 overflow-hidden rounded-lg border border-border bg-bg/30 text-[12.5px]">
          <InfoRow label="Persona" onOpen={() => go(['chat'])} openLabel="Trocar a persona">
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
              className="min-w-0 truncate"
            />
          </InfoRow>
          <InfoRow label="Pasta raiz" onOpen={() => go(['chat'])} openLabel="Trocar a pasta">
            {chat.config.cwd ? (
              <span className="truncate font-mono text-[12px]" title={chat.config.cwd}>
                {chat.config.cwd}
              </span>
            ) : (
              <span className="text-subtle">nenhuma</span>
            )}
          </InfoRow>
          {where && <InfoRow label="Executa em">{where}</InfoRow>}
          <InfoRow label="Criado em">{formatFullDateTime(chat.createdAt)}</InfoRow>
          <InfoRow label="Última atividade">{formatFullDateTime(chat.updatedAt)}</InfoRow>
          <InfoRow label="ID">
            <CopyId id={chat.id} />
          </InfoRow>
        </dl>
      </div>
      <DeleteChat chat={chat} />
    </div>
  )
}

/** Título: salva no Enter, ao sair do campo e ao fechar (Esc fecha o modal). Vazio → volta ao atual. */
function TitleField({ chat }: { chat: Chat }): React.JSX.Element {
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
      <Label>Título</Label>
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
        {/* sem título ainda = sem 1ª mensagem (o modelo do título parte dela) */}
        {autoTitle && chat.title && (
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
  children,
  onOpen,
  openLabel
}: {
  label: string
  children: ReactNode
  onOpen?: () => void
  openLabel?: string
}): React.JSX.Element {
  return (
    <div className="flex min-h-9 items-center gap-3 px-3 py-1.5">
      <dt className="w-32 shrink-0 text-subtle">{label}</dt>
      <dd className="flex min-w-0 flex-1 items-center text-fg/90">{children}</dd>
      {onOpen && (
        <button
          type="button"
          aria-label={openLabel}
          onClick={onOpen}
          className="grid size-6 shrink-0 place-items-center rounded-md text-faint hover:bg-hover hover:text-fg"
        >
          <ChevronRight className="size-3.5" />
        </button>
      )}
    </div>
  )
}

function CopyId({ id }: { id: string }): React.JSX.Element {
  const [copied, setCopied] = useState(false)
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <code className="truncate font-mono text-[11.5px] text-muted">{id}</code>
      <button
        type="button"
        aria-label="Copiar ID do chat"
        onClick={() => {
          void navigator.clipboard.writeText(id).then(() => {
            setCopied(true)
            setTimeout(() => setCopied(false), 1200)
          })
        }}
        className="grid size-6 shrink-0 place-items-center rounded-md text-faint hover:bg-hover hover:text-fg"
      >
        {copied ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
      </button>
    </span>
  )
}

/** "Apagar chat…" → confirmação no lugar (o modal fecha sozinho quando o chat some). */
function DeleteChat({ chat }: { chat: Chat }): React.JSX.Element {
  const deleteChat = useStore((s) => s.deleteChat)
  const [confirm, setConfirm] = useState(false)
  return (
    <div className="rounded-lg border border-danger/25 bg-danger/[0.04] p-3">
      {confirm ? (
        <div className="space-y-2.5">
          <p className="text-[12.5px] text-fg/90">
            Apagar “{chat.title || 'Novo chat'}”? A conversa e os subagentes dela somem — não dá
            para desfazer.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirm(false)}>
              Cancelar
            </Button>
            <Button
              variant="danger"
              icon={<Trash2 className="size-3.5" />}
              data-testid="chat-general-delete-confirm"
              onClick={() => void deleteChat(chat.id)}
            >
              Apagar chat
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] text-fg/90">Apagar chat</div>
            <div className="text-[11.5px] text-subtle">A conversa e os subagentes dela</div>
          </div>
          <Button
            variant="danger"
            icon={<Trash2 className="size-3.5" />}
            data-testid="chat-general-delete"
            onClick={() => setConfirm(true)}
          >
            Apagar…
          </Button>
        </div>
      )}
    </div>
  )
}
