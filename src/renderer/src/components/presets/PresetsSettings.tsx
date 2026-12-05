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
import { CollapsibleSection } from '../panel/fields'
import { SettingsPages } from '../SettingsPages'
import { Chip } from '../ui/Chip'
import { Button, IconButton, Switch } from '../ui/controls'
import { SettingsGroup, SettingsRow } from '../ui/settingsRows'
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
  const providerName = useStore((s) => s.providers.find((p) => p.id === cfg.providerId)?.name)
  // linha do card agrupado (DESIGN §7 "Listas de entidades"): o botão do nome cobre a linha; as
  // ações aparecem no hover (ou com o foco) por cima dele
  return (
    <div
      data-testid="preset-row"
      className="settings-row group flex-row! items-center gap-3 hover:bg-hover"
      onMouseLeave={() => setConfirm(false)}
    >
      <PresetIcon icon={preset.icon} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-[14px] leading-5 font-medium text-fg">
          {/* o botão cobre a linha toda (as ações ficam por cima) */}
          <button
            type="button"
            data-testid="preset-open"
            onClick={onEdit}
            aria-label={`Editar persona ${preset.name}`}
            className="truncate text-left outline-none after:absolute after:inset-0 focus-visible:after:ring-[1.5px] focus-visible:after:ring-subtle focus-visible:after:ring-inset"
          >
            {preset.name}
          </button>
          {isDefault && <Chip tone="accent">padrão</Chip>}
        </div>
        <div
          className="mt-0.5 truncate text-[13px] leading-[18px] text-subtle"
          title={cfg.model || undefined}
        >
          {cfg.model ? (
            <>
              {providerName === undefined ? (
                <span className="text-warning">provedor removido</span>
              ) : (
                providerName
              )}
              {' · '}
              {cfg.model.split('/').pop() || cfg.model}
            </>
          ) : (
            <span>sem modelo</span>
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
      <div
        className={cn(
          'relative z-10 flex items-center gap-0.5 group-focus-within:opacity-100 group-hover:opacity-100',
          !confirm && 'opacity-0'
        )}
      >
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
          <span className="ml-1 flex items-center gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
              Cancelar
            </Button>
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
          </span>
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
      <ChevronRight aria-hidden className="size-4 shrink-0 text-faint" />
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
    <div className="group-card">
      {presets.map((p) => (
        <PresetRow key={p.id} preset={p} onEdit={() => onEdit(p.id)} />
      ))}
      {presets.length === 0 && (
        <p className="settings-row text-[13px] text-subtle">
          Nenhuma persona. Chats novos usam os padrões de “Novos chats”.
        </p>
      )}
    </div>
  )
}

/** "Nova persona" no cabeçalho da página (DESIGN §7: nada de botão tracejado). */
function NewPresetButton({ onClick }: { onClick: () => void }): React.JSX.Element {
  return (
    <Button
      size="sm"
      variant="secondary"
      icon={<Plus className="size-3.5" />}
      className="ml-auto"
      onClick={onClick}
    >
      Nova persona
    </Button>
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
          aside: (
            <>
              <PresetsHelp />
              <NewPresetButton onClick={() => setPath(['new'])} />
            </>
          ),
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
    <div className="flex items-center gap-1.5 text-[12px]">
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
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            setDraft((d) => {
              const next = { ...d }
              delete next.providerId
              delete next.model
              return next
            })
          }
        >
          Usar o padrão
        </Button>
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
      className="sticky -bottom-6 -mx-6 -mb-6 mt-auto flex h-[60px] shrink-0 animate-fade-in items-center justify-end gap-2 border-t border-border bg-bg px-6"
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
  // identidade da persona como opções do card agrupado (DESIGN §7): ícone, nome e descrição à
  // direita de cada linha; a grade de ícones abre dentro da própria linha
  return (
    <div className="space-y-2">
      <SettingsGroup>
        <SettingsRow
          title="Ícone"
          control={
            <button
              type="button"
              aria-label="Escolher ícone"
              aria-expanded={iconsOpen}
              onClick={() => setIconsOpen((o) => !o)}
              className="press rounded-xl outline-none hover:bg-hover focus-visible:ring-[1.5px] focus-visible:ring-subtle"
            >
              <PresetIcon icon={icon} size="lg" />
            </button>
          }
        >
          {iconsOpen && (
            <div className="mt-3 animate-fade-in">
              <IconPicker value={icon} onChange={onIcon} />
            </div>
          )}
        </SettingsRow>
        <SettingsRow
          title="Nome"
          control={
            <input
              className="field w-[340px]"
              aria-label="Nome da persona"
              placeholder="Ex.: Revisor de código"
              value={name}
              onChange={(e) => onName(e.target.value)}
            />
          }
        />
        <SettingsRow
          title="Descrição"
          control={
            <input
              className="field w-[340px]"
              aria-label="Descrição da persona"
              placeholder="Opcional — para que serve esta persona"
              value={description}
              onChange={(e) => onDescription(e.target.value)}
            />
          }
        />
      </SettingsGroup>
      <div className="flex items-center gap-1.5 px-0.5 text-[13px] text-subtle">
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
      <SettingsGroup>
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-1.5">
              Definir diretório raiz
              <HelpTip label="Definir diretório raiz">
                Desligado: o Novo chat usa a pasta escolhida na hora
              </HelpTip>
            </span>
          }
          description={
            cwd ? (
              <span className="block truncate font-mono text-[12px]" title={cwd}>
                {compactPath(cwd, homeDir, 48)}
              </span>
            ) : undefined
          }
          control={
            <>
              {cwd && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<FolderOpen className="size-3.5" />}
                  onClick={() => void pick()}
                >
                  Alterar…
                </Button>
              )}
              <Switch
                label="Definir diretório raiz"
                checked={!!cwd}
                onChange={(v) => (v ? void pick() : setCwd(undefined))}
              />
            </>
          }
        />
      </SettingsGroup>
    </CollapsibleSection>
  )
}
