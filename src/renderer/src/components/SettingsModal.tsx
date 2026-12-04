import { FolderOpen, Pencil, Plus, RotateCcw, Server, Trash2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { DEFAULT_BASE_URL, DEFAULT_SYSTEM_PROMPT } from '@shared/defaults'
import { defaultModelRef } from '@shared/models'
import { inferProviderKind, PROVIDER_KIND_LABEL, providerKind } from '@shared/providerKinds'
import type { Provider } from '@shared/types'
import { api, errorMessage } from '../lib/api'
import { shortPath } from '../lib/format'
import { useStore, type SettingsTab, type SettingsTarget } from '../store'
import { PresetsPages } from './presets/PresetsSettings'
import { PresetIcon } from './presets/PresetIcon'
import { ModelFieldInfo, SystemPromptInfo } from './apiDocs'
import { ProviderFields, TestButton, TestResult } from './ProviderForm'
import { draftToInput, useProviderTest, type ProviderDraft } from '../lib/provider'
import { AutoTextarea, Button, Label } from './ui/controls'
import { Modal } from './ui/layers'
import { ModelPicker } from './ui/ModelPicker'
import { Select } from './ui/Select'
import { ModelInfoLine } from './panel/editors'
import { ApprovalsPages } from './approvals/ApprovalsSettings'
import { WebSearchPages } from './web/WebSearchSettings'
import { MapsPages } from './web/MapsSettings'
import { MemoryPages } from './memory/MemorySettings'
import { SkillsPages } from './skills/SkillsSettings'
import { McpPages } from './mcp/McpSettings'
import { AccountPages } from './sync/AccountSettings'
import { VersionFooter } from './UpdateNotice'
import { AutoTitleHelp, AutoTitleAside, AutoTitleSettings } from './AutoTitleSettings'
import { autoTitleEnabled, normalizeAutoTitleSettings } from '@shared/autoTitle'
import { AudioSettings } from './voice/AudioSettings'
import { SettingsNav } from './SettingsNav'
import { settingsTabShape } from '../lib/settingsNav'
import { buildPages, usePageNav } from './ui/pageNodes'
import { SettingsPages } from './SettingsPages'

function toDraft(p?: Provider): ProviderDraft {
  return p
    ? {
        name: p.name,
        kind: providerKind(p),
        kindTouched: true,
        baseUrl: p.baseUrl,
        apiKey: p.apiKey,
        headersText: Object.keys(p.headers ?? {}).length ? JSON.stringify(p.headers, null, 2) : ''
      }
    : {
        name: '',
        kind: inferProviderKind(DEFAULT_BASE_URL),
        baseUrl: DEFAULT_BASE_URL,
        apiKey: '',
        headersText: ''
      }
}

function ProviderEditor({
  provider,
  onDone
}: {
  provider?: Provider
  onDone: () => void
}): React.JSX.Element {
  const [draft, setDraft] = useState(() => toDraft(provider))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { testing, result, test, reset } = useProviderTest()
  const refreshProviders = useStore((s) => s.refreshProviders)
  const loadModels = useStore((s) => s.loadModels)

  const save = async (): Promise<void> => {
    const input = draftToInput(draft)
    if (typeof input === 'string') return setError(input)
    setSaving(true)
    try {
      if (provider) {
        await api.providers.update(provider.id, input)
        void loadModels(provider.id, true)
      } else await api.providers.create(input)
      await refreshProviders()
      onDone()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="animate-fade-in rounded-xl border border-border-strong/70 bg-bg/40 p-4">
      <ProviderFields
        draft={draft}
        providerId={provider?.id}
        onChange={(d) => {
          setDraft(d)
          reset()
          setError(null)
        }}
      />
      <div className="mt-3 space-y-2 empty:hidden">
        <TestResult result={result} />
        {error && <TestResult result={{ ok: false, error }} />}
      </div>
      <div className="mt-4 flex items-center gap-2">
        <TestButton testing={testing} onClick={() => void test(draft, provider?.id)} />
        <div className="ml-auto flex gap-2">
          <Button variant="ghost" onClick={onDone}>
            Cancelar
          </Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>
            {provider ? 'Salvar' : 'Adicionar'}
          </Button>
        </div>
      </div>
    </div>
  )
}

function ProviderRow({
  provider,
  onEdit
}: {
  provider: Provider
  onEdit: () => void
}): React.JSX.Element {
  const [confirm, setConfirm] = useState(false)
  const run = useStore((s) => s.run)
  const refreshProviders = useStore((s) => s.refreshProviders)
  return (
    <div
      className="group flex items-center gap-3 rounded-xl border border-border bg-bg/30 px-3.5 py-2.5"
      onMouseLeave={() => setConfirm(false)}
    >
      <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-elevated">
        <Server className="size-3.5 text-muted" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2 text-[13px] font-medium">
          {provider.name}
          <span className="text-[11px] font-normal text-subtle">
            {PROVIDER_KIND_LABEL[providerKind(provider)]}
          </span>
        </div>
        <div className="truncate font-mono text-[11px] text-subtle">
          {provider.baseUrl}
          {provider.apiKey && (
            <span className="ml-2 text-faint">•••• {provider.apiKey.slice(-4)}</span>
          )}
        </div>
      </div>
      <div className="flex items-center gap-1 opacity-60 transition-opacity group-hover:opacity-100">
        <Button size="sm" variant="ghost" icon={<Pencil className="size-3.5" />} onClick={onEdit}>
          Editar
        </Button>
        {confirm ? (
          <Button
            size="sm"
            variant="danger"
            onClick={() =>
              void run(async () => {
                await api.providers.delete(provider.id)
                await refreshProviders()
              }, 'Erro ao remover provedor')
            }
          >
            Remover?
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            className="hover:text-danger"
            icon={<Trash2 className="size-3.5" />}
            onClick={() => setConfirm(true)}
            aria-label="Remover"
          />
        )}
      </div>
    </div>
  )
}

/** "Padrões de chats novos" — ajuda da página Novos chats. */
function DefaultsHelp(): React.JSX.Element {
  return (
    <>
      <p>
        Valem para os campos que a persona não define (a persona “Padrão” não define nenhum) e
        quando não há persona.
      </p>
      <p data-testid="defaults-inherit-note">
        Personas que não definem um campo usam estes padrões — e os chats delas também, ao vivo:
        mudar aqui muda esses chats (menos os campos que um chat mudou para si).
      </p>
    </>
  )
}

/** Novos chats: persona, modelo e pasta padrão na página; prompt e título automático em subpáginas. */
function DefaultsMain(): React.JSX.Element {
  const providers = useStore((s) => s.providers)
  const settings = useStore((s) => s.settings)
  const homeDir = useStore((s) => s.homeDir)
  const setSetting = useStore((s) => s.setSetting)
  const setSettings = useStore((s) => s.setSettings)
  const run = useStore((s) => s.run)
  // provedor apagado → padrão não definido
  const def = defaultModelRef(
    settings,
    providers.map((p) => p.id)
  )
  return (
    <div className="space-y-4">
      <DefaultPresetField />
      <div>
        <Label info={<ModelFieldInfo />}>Modelo padrão</Label>
        <ModelPicker
          value={def.providerId ? def : null}
          placeholder="Não definido — escolha no Novo chat"
          onChange={(ref) =>
            void setSettings({ defaultProviderId: ref.providerId, defaultModel: ref.model })
          }
        />
        <div className="mt-1.5 empty:hidden">
          <ModelInfoLine providerId={def.providerId} model={def.model} />
        </div>
      </div>
      <div>
        <Label>Pasta de trabalho padrão</Label>
        <button
          type="button"
          onClick={() =>
            void run(async () => {
              const d = await api.fs.pickDirectory()
              if (d) await setSetting('defaultCwd', d)
            })
          }
          className="field group flex items-center gap-2.5 text-left"
        >
          <FolderOpen className="size-4 shrink-0 text-subtle group-hover:text-accent-strong" />
          <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]">
            {shortPath(settings.defaultCwd ?? homeDir ?? '~', homeDir)}
          </span>
          <span className="text-xs text-subtle group-hover:text-fg">Alterar</span>
        </button>
      </div>
    </div>
  )
}

function DefaultPromptField(): React.JSX.Element {
  const settings = useStore((s) => s.settings)
  const setSetting = useStore((s) => s.setSetting)
  const [prompt, setPrompt] = useState(settings.defaultSystemPrompt ?? DEFAULT_SYSTEM_PROMPT)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    []
  )
  const onPrompt = (v: string): void => {
    setPrompt(v)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => void setSetting('defaultSystemPrompt', v), 500)
  }
  return (
    <div>
      <Label
        info={<SystemPromptInfo />}
        hint={
          prompt !== DEFAULT_SYSTEM_PROMPT && (
            <button
              type="button"
              onClick={() => onPrompt(DEFAULT_SYSTEM_PROMPT)}
              className="inline-flex items-center gap-1 hover:text-fg"
            >
              <RotateCcw className="size-3" /> Restaurar padrão
            </button>
          )
        }
      >
        System prompt padrão
      </Label>
      <AutoTextarea
        value={prompt}
        onChange={(e) => onPrompt(e.target.value)}
        minRows={8}
        maxRows={22}
        className="field text-[12.5px] leading-relaxed"
      />
    </div>
  )
}

function DefaultPresetField(): React.JSX.Element {
  const presets = useStore((s) => s.presets)
  const defaultPresetId = useStore((s) => s.settings.defaultPresetId)
  const setSetting = useStore((s) => s.setSetting)
  const NONE = '__none__'
  return (
    <div>
      <Label>Persona padrão do Novo chat</Label>
      <Select
        value={presets.some((p) => p.id === defaultPresetId) ? defaultPresetId : NONE}
        onChange={(v) => void setSetting('defaultPresetId', v === NONE ? null : v)}
        options={[
          ...presets.map((p) => ({
            value: p.id,
            label: (
              <span className="flex items-center gap-2">
                <PresetIcon icon={p.icon} size="sm" className="size-5 border-0 bg-transparent" />
                {p.name}
              </span>
            ),
            description: p.description || undefined
          })),
          { value: NONE, label: 'Nenhuma (só os padrões das subpáginas)' }
        ]}
      />
    </div>
  )
}

function DefaultsPages(): React.JSX.Element {
  const prompt = useStore((s) => s.settings.defaultSystemPrompt)
  const autoTitle = normalizeAutoTitleSettings(useStore((s) => s.settings.autoTitle))
  const titleSummary = autoTitleEnabled(autoTitle)
    ? (autoTitle.model ?? '').split('/').pop() || 'ligado'
    : 'desligado'
  const custom = prompt != null && prompt !== DEFAULT_SYSTEM_PROMPT
  const root = buildPages(settingsTabShape('defaults'), {
    '': { help: <DefaultsHelp />, render: () => <DefaultsMain /> },
    prompt: {
      description: 'O que o agente recebe como instruções nos chats novos',
      summary: { text: custom ? 'personalizado' : 'padrão', changed: custom },
      render: () => <DefaultPromptField />
    },
    title: {
      description: 'Um modelo dá nome ao chat depois da primeira mensagem',
      summary: titleSummary,
      help: <AutoTitleHelp />,
      aside: <AutoTitleAside />,
      render: () => <AutoTitleSettings />
    }
  })!
  return <SettingsPages root={root} />
}

/** Provedores: a lista; cada provedor (e o novo) abre numa subpágina com o formulário. */
function ProvidersList(): React.JSX.Element {
  const providers = useStore((s) => s.providers)
  const { open } = usePageNav()
  return (
    <div className="space-y-2.5">
      {providers.map((p) => (
        <ProviderRow key={p.id} provider={p} onEdit={() => open(p.id)} />
      ))}
      <button
        type="button"
        onClick={() => open('new')}
        className="flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-dashed border-border-strong text-[13px] text-subtle transition-colors hover:border-accent/50 hover:bg-accent-soft/30 hover:text-fg"
      >
        <Plus className="size-4" /> Adicionar provedor
      </button>
    </div>
  )
}

function ProvidersPages(): React.JSX.Element {
  const providers = useStore((s) => s.providers)
  const back = useStore((s) => s.setSettingsPath)
  const root = buildPages(settingsTabShape('providers'), {
    '': {
      help: (
        <>
          Endpoints compatíveis com a API da OpenAI (chat/completions), OpenRouter ou a API nativa
          da Anthropic — e provedores só de voz (ElevenLabs), usados em Configurações → Áudio.
        </>
      ),
      links: 'none',
      render: () => <ProvidersList />,
      child: (id) => {
        const p = providers.find((x) => x.id === id)
        return p
          ? {
              id,
              title: p.name,
              render: () => <ProviderEditor key={p.id} provider={p} onDone={() => back([])} />
            }
          : null
      }
    },
    new: { render: () => <ProviderEditor onDone={() => back([])} /> }
  })!
  return <SettingsPages root={root} />
}

/** Personas: a lista; cada persona abre o editor numa subpágina. */
export function SettingsModal(): React.JSX.Element {
  const open = useStore((s) => s.settingsOpen)
  const setOpen = useStore((s) => s.setSettingsOpen)
  const tab = useStore((s) => s.settingsTab)
  const path = useStore((s) => s.settingsPath)

  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      title="Configurações"
      width={1040}
      height="min(800px, 84vh)"
      bare
      bodyClassName="border-t border-border"
      testId="settings-modal"
    >
      <SettingsNav
        tab={tab}
        onSelect={(t) => setOpen(true, t as SettingsTarget)}
        panelId="settings-panel"
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <div
          key={tab}
          id="settings-panel"
          role="region"
          aria-labelledby="settings-panel-title"
          data-testid="settings-content"
          data-tab={tab}
          data-path={path.join('/') || undefined}
          data-page-scroll
          className="min-h-0 flex-1 overflow-y-auto px-5 pt-4 pb-5"
        >
          <SettingsTabPages tab={tab} />
        </div>
        <div className="flex shrink-0 items-center gap-2 border-t border-border bg-bg/30 px-5 py-3">
          <VersionFooter />
        </div>
      </div>
    </Modal>
  )
}

function SettingsTabPages({ tab }: { tab: SettingsTab }): React.JSX.Element {
  switch (tab) {
    case 'account':
      return <AccountPages />
    case 'providers':
      return <ProvidersPages />
    case 'presets':
      return <PresetsPages />
    case 'approvals':
      return <ApprovalsPages />
    case 'memory':
      return <MemoryPages />
    case 'skills':
      return <SkillsPages />
    case 'mcp':
      return <McpPages />
    case 'web':
      return <WebSearchPages />
    case 'maps':
      return <MapsPages />
    case 'audio':
      return <AudioSettings />
    default:
      return <DefaultsPages />
  }
}
