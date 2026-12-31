// Barra lateral › Ambientes MCP (protocolo 1.30.0, @shared/mcpEnvironment): as pastas deste computador
// que um assistente externo usa. Aparece com o acesso ligado (Configurações → Conta) ou se já há algum.
import { FolderOpen, MessagesSquare, Plus } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { DESCRIPTION_MAX } from '@shared/mcpEnvironment'
import type { Chat } from '@shared/types'
import { api } from '../../lib/api'
import { cn, compactPath } from '../../lib/format'
import { initialPresetId, newChatBase, resolvePreset } from '../../lib/presets'
import { useStore } from '../../store'
import { ToggleRow } from '../panel/fields'
import { Chip } from '../ui/Chip'
import { Button, IconButton, Label } from '../ui/controls'
import { Modal } from '../ui/layers'

export function EnvironmentList({
  environments,
  children
}: {
  environments: Chat[]
  /** As linhas (as mesmas dos chats). */
  children: ReactNode
}): React.JSX.Element | null {
  const enabled = useStore((s) => !!s.sync?.mcp?.enabled)
  const [open, setOpen] = useState(false)
  if (!enabled && !environments.length) return null
  return (
    <div data-testid="environments">
      <div className="flex items-center pt-2 pr-3 pb-1 pl-5 text-[13px] text-subtle">
        <span className="flex-1">Ambientes MCP</span>
        <IconButton
          label="Novo ambiente MCP"
          size="xs"
          data-testid="new-environment"
          onClick={() => setOpen(true)}
        >
          <Plus />
        </IconButton>
      </div>
      <div className="px-2">
        <ForumRow />
      </div>
      <div className="max-h-[30vh] space-y-0.5 overflow-y-auto px-2">
        {environments.length ? (
          children
        ) : (
          <p className="px-3 py-1 text-[13px] leading-relaxed text-subtle">
            Nenhum ainda. Crie um para o assistente trabalhar.
          </p>
        )}
      </div>
      {open && <NewEnvironment onClose={() => setOpen(false)} />}
    </div>
  )
}

function ForumRow(): React.JSX.Element {
  const openForum = useStore((s) => s.openForum)
  const active = useStore((s) => s.view.kind === 'forum')
  const unread = useStore((s) => s.forum.reduce((n, t) => n + t.unread, 0))
  return (
    <button
      type="button"
      data-testid="open-forum"
      onClick={() => openForum()}
      className={cn(
        'mb-0.5 flex h-9 w-full items-center gap-2 rounded-lg px-3 text-left text-[14px] text-fg',
        active ? 'bg-surface' : 'hover:bg-hover'
      )}
    >
      <MessagesSquare className="size-4 shrink-0 stroke-[1.75] text-subtle" />
      <span className="min-w-0 flex-1 truncate">Fórum dos agentes</span>
      {unread > 0 && (
        <Chip tone="accent" className="tabular-nums" testId="forum-unread">
          {unread}
        </Chip>
      )}
    </button>
  )
}

function NewEnvironment({ onClose }: { onClose: () => void }): React.JSX.Element {
  const settings = useStore((s) => s.settings)
  const providers = useStore((s) => s.providers)
  const presets = useStore((s) => s.presets)
  const homeDir = useStore((s) => s.homeDir)
  const createChat = useStore((s) => s.createChat)
  const run = useStore((s) => s.run)
  const [title, setTitle] = useState('')
  const [cwd, setCwd] = useState('')
  const [description, setDescription] = useState('')
  const [purpose, setPurpose] = useState('')
  const [ask, setAsk] = useState(true)
  const [busy, setBusy] = useState(false)
  const pick = async (): Promise<void> => {
    const dir = await run(() => api.fs.pickDirectory(), 'Erro ao escolher pasta')
    if (!dir) return
    setCwd(dir)
    if (!title.trim()) setTitle(dir.split(/[\\/]/).filter(Boolean).pop() ?? '')
  }
  const create = async (): Promise<void> => {
    setBusy(true)
    // começa com o Smart-Approve da persona padrão (sem ele, tudo perguntaria)
    const id = initialPresetId(presets, settings.defaultPresetId)
    const base = resolvePreset(
      newChatBase(settings, providers, homeDir),
      presets.find((p) => p.id === id) ?? null,
      providers
    )
    const chat = await createChat({
      title: title.trim(),
      config: {
        cwd,
        mcpEnvironment: { purpose: purpose.trim(), description },
        confineToRoot: ask,
        ...(base.smartApprove ? { smartApprove: base.smartApprove } : {})
      }
    })
    setBusy(false)
    if (chat) onClose()
  }
  return (
    <Modal
      open
      onClose={onClose}
      title="Novo ambiente MCP"
      width={520}
      testId="new-environment-dialog"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            variant="primary"
            disabled={!cwd || !title.trim()}
            loading={busy}
            onClick={() => void create()}
          >
            Criar
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <Label help="O terminal começa aqui.">Pasta</Label>
          <button
            type="button"
            data-testid="environment-root"
            onClick={() => void pick()}
            className="field group flex h-9 w-full min-w-0 items-center gap-2.5 text-left"
          >
            <FolderOpen className="size-4 shrink-0 text-subtle group-hover:text-fg" />
            <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" title={cwd}>
              {cwd ? (
                compactPath(cwd, homeDir, 60)
              ) : (
                <span className="font-sans text-subtle">Escolher pasta…</span>
              )}
            </span>
          </button>
        </div>
        <div>
          <Label>Nome</Label>
          <input
            className="field"
            aria-label="Nome do ambiente"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <DescriptionField value={description} onChange={setDescription} />
        <PurposeField value={purpose} onChange={setPurpose} />
        <AskOutside checked={ask} onChange={setAsk} />
      </div>
    </Modal>
  )
}

export function AskOutside(props: {
  checked: boolean
  onChange: (on: boolean) => void
}): React.JSX.Element {
  return (
    <ToggleRow
      label="Perguntar antes de sair da pasta"
      help="Vale para ler e gravar arquivos; no terminal, quem decide são as aprovações. Desligado, só segredos, chaves e arquivos de inicialização do terminal perguntam."
      {...props}
    />
  )
}

interface FieldProps {
  value: string
  onChange: (v: string) => void
  onBlur?: () => void
}

export function DescriptionField({ value, onChange, onBlur }: FieldProps): React.JSX.Element {
  return (
    <div>
      <Label help="Uma linha, que o assistente lê ao listar os ambientes.">Descrição</Label>
      <input
        className="field"
        aria-label="Descrição do ambiente"
        maxLength={DESCRIPTION_MAX}
        placeholder="Ex.: projeto do jogo, na branch de texturas"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
      />
    </div>
  )
}

export function PurposeField({ value, onChange, onBlur }: FieldProps): React.JSX.Element {
  return (
    <div>
      <Label help="Só o Smart-Approve lê isto, para decidir o que faz parte do trabalho. O assistente não vê. Pode ser do tamanho que você quiser.">
        Instruções para o Smart-Approve
      </Label>
      <textarea
        className="field text-[13px] leading-relaxed"
        aria-label="Instruções para o Smart-Approve"
        rows={4}
        placeholder="Ex.: pode atualizar o repositório e treinar na placa de vídeo; pergunte antes de enviar algo para fora"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
      />
    </div>
  )
}
