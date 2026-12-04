// Configurações → Personas: lista, criar, editar (mesmos editores do painel), duplicar, apagar e
// definir a padrão do Novo chat.
import { ChevronRight, Copy, FolderOpen, Plus, Star, Trash2 } from 'lucide-react'
import { useMemo, useState } from 'react'
import {
  patchPresetConfig,
  presetEdited,
  type PresetConfig,
  type PresetFields
} from '@shared/presets'
import type { ChatConfig, Preset } from '@shared/types'
import { api } from '../../lib/api'
import { baseName, rootSummary } from '../../lib/configSummary'
import { cn, compactPath } from '../../lib/format'
import { newChatBase, presetProviderMissing, presetSummary, resolvePreset } from '../../lib/presets'
import { useStore } from '../../store'
import { RootInfo } from '../apiDocs'
import { ConfigTree } from '../config/ConfigTree'
import { CollapsibleSection, ToggleRow } from '../panel/fields'
import { SettingsPages } from '../SettingsPages'
import { Chip } from '../ui/Chip'
import { Button, IconButton, Label } from '../ui/controls'
import { ModelLabel } from '../ui/ModelLabel'
import { HelpTip, Tip } from '../ui/Tooltip'
import { IconPicker, PresetIcon } from './PresetIcon'

function useResolver(): (p: Pick<Preset, 'config'> | null) => ChatConfig {
  const providers = useStore((s) => s.providers)
  const settings = useStore((s) => s.settings)
  const homeDir = useStore((s) => s.homeDir)
  const base = useMemo(
    () => newChatBase(settings, providers, homeDir),
    [settings, providers, homeDir]
  )
  return (p) => resolvePreset(base, p, providers)
}

// ---------------- lista ----------------

function PresetRow({ preset, onEdit }: { preset: Preset; onEdit: () => void }): React.JSX.Element {
  const [confirm, setConfirm] = useState(false)
  const isDefault = useStore((s) => s.settings.defaultPresetId === preset.id)
  const setSetting = useStore((s) => s.setSetting)
  const deletePreset = useStore((s) => s.deletePreset)
  const duplicatePreset = useStore((s) => s.duplicatePreset)
  const resolve = useResolver()
  const cfg = resolve(preset)
  const following = useStore((s) => s.chats.filter((c) => c.config.presetId === preset.id).length)
  return (
    <div
      data-testid="preset-row"
      className="group relative flex items-center gap-3 rounded-xl border border-border bg-bg/30 px-3.5 py-2.5 transition-colors hover:bg-hover/60"
      onMouseLeave={() => setConfirm(false)}
    >
      <PresetIcon icon={preset.icon} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-[13px] font-medium">
          {/* o botão cobre a linha toda (as ações ficam por cima) */}
          <button
            type="button"
            data-testid="preset-open"
            onClick={onEdit}
            aria-label={`Editar persona ${preset.name}`}
            className="truncate text-left outline-none after:absolute after:inset-0 after:rounded-[inherit] focus-visible:after:ring-2 focus-visible:after:ring-accent/40"
          >
            {preset.name}
          </button>
          {isDefault && (
            <span className="shrink-0 rounded bg-accent-soft px-1.5 py-px text-[10px] font-medium text-accent-strong">
              padrão
            </span>
          )}
        </div>
        <div className="truncate text-[11.5px] text-subtle">
          {cfg.model ? (
            <ModelLabel
              providerId={cfg.providerId}
              model={cfg.model}
              modelClassName="font-mono text-[11px]"
            />
          ) : (
            <span className="font-mono text-[11px]">sem modelo</span>
          )}
          <span className="text-faint"> · {preset.description || presetSummary(preset)}</span>
          {following > 0 && (
            <span data-testid="preset-following" className="text-faint">
              {' '}
              · {following === 1 ? '1 chat segue' : `${following} chats seguem`}
            </span>
          )}
        </div>
      </div>
      <div className="relative z-10 flex items-center gap-0.5 opacity-60 transition-opacity group-hover:opacity-100">
        <IconButton label="Duplicar" size="sm" onClick={() => void duplicatePreset(preset.id)}>
          <Copy />
        </IconButton>
        <IconButton
          label={isDefault ? 'Persona padrão' : 'Definir como padrão'}
          size="sm"
          active={isDefault}
          onClick={() => !isDefault && void setSetting('defaultPresetId', preset.id)}
        >
          <Star className={cn(isDefault && 'fill-accent-strong text-accent-strong')} />
        </IconButton>
        {confirm ? (
          <Tip
            label={
              following
                ? `${following === 1 ? 'O chat que segue' : `Os ${following} chats que seguem`} esta persona ficam com os valores atuais, sem persona.`
                : 'Apagar esta persona'
            }
          >
            <Button size="sm" variant="danger" onClick={() => void deletePreset(preset.id)}>
              Apagar?
            </Button>
          </Tip>
        ) : (
          <IconButton
            label="Apagar"
            size="sm"
            className="hover:text-danger"
            onClick={() => setConfirm(true)}
          >
            <Trash2 />
          </IconButton>
        )}
      </div>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-faint group-hover:text-muted" />
    </div>
  )
}

/** (?) ao lado do título "Personas" (era a linha de introdução da lista). */
export function PresetsHelp(): React.JSX.Element {
  return (
    <HelpTip label="Personas">
      Presets de chat: modelo, system prompt, parâmetros, tools e ajustes. Escolha uma no Novo chat;
      a estrela define a que vem selecionada.
    </HelpTip>
  )
}

export function PresetsList({
  onEdit
}: {
  onEdit: (id: string | 'new') => void
}): React.JSX.Element {
  const presets = useStore((s) => s.presets)
  return (
    <div className="space-y-2.5">
      {presets.map((p) => (
        <PresetRow key={p.id} preset={p} onEdit={() => onEdit(p.id)} />
      ))}
      {presets.length === 0 && (
        <p className="rounded-xl border border-border bg-bg/30 px-3.5 py-3 text-xs text-subtle">
          Nenhuma persona. Chats novos usam os padrões de “Novos chats”.
        </p>
      )}
      <button
        type="button"
        onClick={() => onEdit('new')}
        className="flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-dashed border-border-strong text-[13px] text-subtle transition-colors hover:border-accent/50 hover:bg-accent-soft/30 hover:text-fg"
      >
        <Plus className="size-4" /> Nova persona
      </button>
    </div>
  )
}

// ---------------- editor (Configurações › Personas › ‹nome›) ----------------

/** Os campos do editor a partir da persona gravada (nova: os padrões do formulário). */
const fieldsOf = (p: Preset | null): PresetFields => ({
  name: p?.name ?? '',
  icon: p?.icon ?? 'sparkles',
  description: p?.description ?? '',
  config: p?.config ?? {}
})

/**
 * Aba Personas: a lista e, com uma persona no caminho (`['<id>', …]` ou `['new', …]`), o editor —
 * a mesma árvore das configurações do chat (components/config/ConfigTree) no escopo persona, com um
 * rascunho só para a persona inteira e o rodapé Salvar/Descartar em qualquer subpágina.
 */
export function PresetsPages(): React.JSX.Element {
  const path = useStore((s) => s.settingsPath)
  const presets = useStore((s) => s.presets)
  const setPath = useStore((s) => s.setSettingsPath)
  const id = path[0]
  const preset = id && id !== 'new' ? presets.find((p) => p.id === id) : null
  if (!id || preset === undefined)
    return (
      <SettingsPages
        root={{
          id: 'presets',
          title: 'Personas',
          aside: <PresetsHelp />,
          links: 'none',
          render: () => <PresetsList onEdit={(next) => setPath([next])} />
        }}
      />
    )
  return <PersonaEditor key={id} preset={preset} />
}

function PersonaEditor({ preset }: { preset: Preset | null }): React.JSX.Element {
  const savePreset = useStore((s) => s.savePreset)
  const toast = useStore((s) => s.toast)
  const path = useStore((s) => s.settingsPath)
  const setPath = useStore((s) => s.setSettingsPath)
  const id = preset?.id ?? 'new'
  // a persona gravada, ao vivo (salvar não sai do editor)
  const stored = useStore((s) =>
    preset ? (s.presets.find((p) => p.id === preset.id) ?? null) : null
  )
  const resolve = useResolver()
  const [name, setName] = useState(() => fieldsOf(preset).name)
  const [icon, setIcon] = useState(() => fieldsOf(preset).icon)
  const [description, setDescription] = useState(() => fieldsOf(preset).description)
  const [draft, setDraft] = useState<PresetConfig>(() => fieldsOf(preset).config)
  const [saving, setSaving] = useState(false)
  // o rodapé (salvar/descartar) só aparece com algo a salvar; persona nova sempre
  const dirty =
    !stored || presetEdited(fieldsOf(stored), { name, icon, description, config: draft })
  const discard = (): void => {
    const f = fieldsOf(stored)
    setName(f.name)
    setIcon(f.icon)
    setDescription(f.description)
    setDraft(f.config)
  }
  const cfg = resolve({ config: draft })
  const patch = (p: Partial<ChatConfig>): void => setDraft((d) => patchPresetConfig(d, p))
  const providers = useStore((s) => s.providers)
  const missing = presetProviderMissing({ config: draft }, providers)
  const ownModel = !!draft.model?.trim() && !missing
  // de onde vem o modelo: chip (o porquê no tooltip) + "Usar o padrão" quando é desta persona
  const modelNote = (
    <div className="flex items-center gap-1.5 text-[11.5px]">
      {missing ? (
        <Chip
          testId="preset-provider-missing"
          tone="warning"
          tip="O provedor desta persona não existe mais — usando o modelo padrão."
        >
          provedor ausente
        </Chip>
      ) : ownModel ? (
        <Chip tone="accent" tip="Definido nesta persona.">
          desta persona
        </Chip>
      ) : (
        <Chip tip="Segue o modelo padrão de “Novos chats”.">padrão de “Novos chats”</Chip>
      )}
      {(ownModel || missing) && (
        <button
          type="button"
          onClick={() =>
            setDraft((d) => {
              const next = { ...d }
              delete next.providerId
              delete next.model
              return next
            })
          }
          className="inline-flex items-center gap-1 text-subtle underline-offset-2 hover:text-fg hover:underline"
        >
          Usar o padrão
        </button>
      )}
    </div>
  )
  const setCwd = (cwd: string | undefined): void =>
    setDraft((d) => {
      const next = { ...d }
      if (cwd) next.cwd = cwd
      else delete next.cwd
      return next
    })

  const save = async (): Promise<void> => {
    if (!name.trim()) return
    setSaving(true)
    const saved = await savePreset(
      { name: name.trim(), icon, description, config: draft },
      stored?.id
    )
    setSaving(false)
    if (!saved) return
    toast(stored ? `Persona “${saved.name}” salva.` : `Persona “${saved.name}” criada.`, 'success')
    // criada: o caminho passa a ser o da persona nova (na mesma subpágina)
    if (!stored) setPath([saved.id, ...path.slice(1)])
  }

  const footer = dirty && (
    <div
      data-testid="preset-editor-footer"
      className="sticky -bottom-5 -mx-5 -mb-5 mt-auto flex animate-fade-in items-center justify-end gap-2 border-t border-border bg-surface/95 px-5 py-3 backdrop-blur"
    >
      {stored ? (
        <Button variant="ghost" onClick={discard}>
          Descartar alterações
        </Button>
      ) : (
        <Button variant="ghost" onClick={() => setPath([])}>
          Cancelar
        </Button>
      )}
      <Button
        variant="primary"
        loading={saving}
        disabled={!name.trim()}
        onClick={() => void save()}
      >
        {stored ? 'Salvar persona' : 'Criar persona'}
      </Button>
    </div>
  )

  return (
    <ConfigTree
      cfg={cfg}
      patch={patch}
      paramsScope={`preset:${id}`}
      modelNote={modelNote}
      go={(p) => setPath([id, ...p])}
      personaRoot={<PersonaRootSection cfg={cfg} cwd={draft.cwd} setCwd={setCwd} />}
      root={{
        render: () => (
          <PersonaHead
            stored={stored}
            name={name}
            icon={icon}
            description={description}
            onName={setName}
            onIcon={setIcon}
            onDescription={setDescription}
          />
        )
      }}
    >
      {(personaRoot) => (
        <SettingsPages
          footer={footer || null}
          root={{
            id: 'presets',
            title: 'Personas',
            aside: <PresetsHelp />,
            links: 'none',
            child: (seg) =>
              seg === id
                ? {
                    ...personaRoot,
                    id,
                    title: name.trim() || (stored ? stored.name : 'Nova persona'),
                    testId: 'preset-editor'
                  }
                : null
          }}
        />
      )}
    </ConfigTree>
  )
}

/** Topo da página da persona: ícone, nome, descrição e quantos chats a seguem. */
function PersonaHead({
  stored,
  name,
  icon,
  description,
  onName,
  onIcon,
  onDescription
}: {
  stored: Preset | null
  name: string
  icon: string
  description: string
  onName: (v: string) => void
  onIcon: (v: string) => void
  onDescription: (v: string) => void
}): React.JSX.Element {
  const [iconsOpen, setIconsOpen] = useState(false)
  const following = useStore(
    (s) => s.chats.filter((c) => !!stored && c.config.presetId === stored.id).length
  )
  return (
    <div className="space-y-3">
      <div className="flex items-end gap-3">
        <div>
          <Label>Ícone</Label>
          <button
            type="button"
            aria-label="Escolher ícone"
            aria-expanded={iconsOpen}
            onClick={() => setIconsOpen((o) => !o)}
            className="rounded-lg transition-opacity hover:opacity-80"
          >
            <PresetIcon icon={icon} size="lg" />
          </button>
        </div>
        <div className="min-w-0 flex-1">
          <Label>Nome</Label>
          <input
            className="field h-10"
            aria-label="Nome da persona"
            placeholder="Ex.: Revisor de código"
            value={name}
            onChange={(e) => onName(e.target.value)}
          />
        </div>
      </div>
      {iconsOpen && (
        <div className="animate-fade-in rounded-xl border border-border bg-bg/40 p-2.5">
          <IconPicker value={icon} onChange={onIcon} />
        </div>
      )}
      <div>
        <Label>Descrição</Label>
        <input
          className="field"
          aria-label="Descrição da persona"
          placeholder="Opcional — para que serve esta persona"
          value={description}
          onChange={(e) => onDescription(e.target.value)}
        />
      </div>
      <div className="flex items-center gap-1.5 text-[11.5px] text-subtle">
        <span data-testid="persona-following" data-count={following}>
          {following > 0
            ? `${following === 1 ? '1 chat segue' : `${following} chats seguem`} esta persona ao vivo`
            : 'Nenhum chat segue esta persona'}
        </span>
        <HelpTip label="Campos da persona">
          Os campos que você não mudar seguem “Novos chats”. Os chats criados com esta persona
          acompanham as mudanças dela ao vivo (menos o que foi mudado no próprio chat).
        </HelpTip>
      </div>
    </div>
  )
}

/** Diretório raiz da persona (página Chat): definido aqui ou escolhido no Novo chat. */
function PersonaRootSection({
  cfg,
  cwd,
  setCwd
}: {
  cfg: ChatConfig
  cwd: string | undefined
  setCwd: (cwd: string | undefined) => void
}): React.JSX.Element {
  const homeDir = useStore((s) => s.homeDir)
  const run = useStore((s) => s.run)
  const bwrap = useStore((s) => s.capabilities.bwrap)
  const pick = async (): Promise<void> => {
    const d = await run(() => api.fs.pickDirectory(), 'Erro ao escolher pasta')
    if (d) setCwd(d)
  }
  return (
    <CollapsibleSection
      id="root"
      title="Diretório raiz"
      summary={rootSummary(cfg, !!bwrap, cwd ? baseName(cwd) : 'escolhido no Novo chat')}
      aside={<RootInfo side="left" />}
    >
      <ToggleRow
        label="Definir diretório raiz"
        help="Desligado: o Novo chat usa a pasta escolhida na hora"
        checked={!!cwd}
        onChange={(v) => (v ? void pick() : setCwd(undefined))}
      />
      {cwd && (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-bg/40 py-1.5 pr-1.5 pl-3">
          <FolderOpen className="size-3.5 shrink-0 text-accent-strong/80" />
          <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-fg/90" title={cwd}>
            {compactPath(cwd, homeDir, 48)}
          </span>
          <Button size="sm" variant="ghost" onClick={() => void pick()}>
            Alterar…
          </Button>
        </div>
      )}
    </CollapsibleSection>
  )
}
