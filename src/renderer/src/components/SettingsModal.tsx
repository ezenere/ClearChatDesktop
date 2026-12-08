import {
  ChevronRight,
  CircleAlert,
  CircleUser,
  FolderOpen,
  Plus,
  RotateCcw,
  Server,
  SquareTerminal,
  Trash2
} from 'lucide-react'
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { DEFAULT_BASE_URL, DEFAULT_SYSTEM_PROMPT } from '@shared/defaults'
import { defaultModelRef } from '@shared/models'
import {
  inferProviderKind,
  isDeviceLoginKind,
  isEngineKind,
  PROVIDER_KIND_LABEL,
  providerKind,
  type EngineKind
} from '@shared/providerKinds'
import type { Provider } from '@shared/types'
import type { ChatgptLoginStatus } from '@shared/chatgpt'
import { duplicateEngines, providerSaveBlock, splitProviders } from '@shared/providerRules'
import { api, errorMessage } from '../lib/api'
import { shortPath } from '../lib/format'
import { useStore, type SettingsTab, type SettingsTarget } from '../store'
import { PresetsPages } from './presets/PresetsSettings'
import { PresetIcon } from './presets/PresetIcon'
import { ModelFieldInfo, SystemPromptInfo } from './apiDocs'
import { ProviderFields, TestButton, TestResult } from './ProviderForm'
import {
  draftToInput,
  PROVIDER_KIND_NAME,
  useNewProviderId,
  useProviderTest,
  type ProviderDraft
} from '../lib/provider'
import { AutoTextarea, Button, IconButton } from './ui/controls'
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
import { SETTINGS_COMPACT_QUERY, SettingsNav } from './SettingsNav'
import { settingsTabShape } from '../lib/settingsNav'
import { buildPages, PageHeaderSlot, usePageNav } from './ui/pageNodes'
import { SettingsGroup, SettingsRow } from './ui/settingsRows'
import { SettingsPages } from './SettingsPages'
import { AppearanceSettings } from './AppearanceSettings'
import { ProviderUsageLine } from './chat/QuotaChip'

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
  const [chatgpt, setChatgpt] = useState<ChatgptLoginStatus | null>(null)
  const { testing, result, test, reset } = useProviderTest()
  const refreshProviders = useStore((s) => s.refreshProviders)
  const loadModels = useStore((s) => s.loadModels)
  // provedor novo: o id nasce aqui (o login do ChatGPT é feito nele antes de salvar; fechar sem
  // salvar descarta o login)
  const fresh = useNewProviderId()
  const id = provider?.id ?? fresh.id
  const block = providerSaveBlock({
    kind: draft.kind,
    isNew: !provider,
    chatgptLoggedIn: !!chatgpt?.loggedIn
  })

  const save = async (): Promise<void> => {
    if (block) return setError(block)
    const input = draftToInput(draft)
    if (typeof input === 'string') return setError(input)
    setSaving(true)
    try {
      if (provider) {
        await api.providers.update(provider.id, input)
        void loadModels(provider.id, true)
      } else {
        await api.providers.create({ ...input, id })
        fresh.keep()
      }
      await refreshProviders()
      onDone()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="animate-fade-in" data-testid="provider-editor" data-provider-id={id}>
      <ProviderFields
        draft={draft}
        providerId={id}
        onChatgptStatus={setChatgpt}
        onChange={(d) => {
          setDraft(d)
          reset()
          setError(null)
        }}
      />
      <div className="mt-4 space-y-2 empty:hidden">
        <TestResult result={result} />
        {error && <TestResult result={{ ok: false, error }} />}
      </div>
      <div className="mt-5 flex items-center gap-2">
        <TestButton testing={testing} onClick={() => void test(draft, id)} />
        <div className="ml-auto flex items-center gap-2">
          {block && (
            <span className="text-[12px] text-subtle" data-testid="provider-save-hint">
              {block}
            </span>
          )}
          <Button variant="ghost" onClick={onDone}>
            Cancelar
          </Button>
          <Button
            variant="primary"
            loading={saving}
            disabled={!!block}
            title={block ?? undefined}
            data-testid="provider-save"
            onClick={() => void save()}
          >
            {provider ? 'Salvar' : 'Adicionar'}
          </Button>
        </div>
      </div>
    </div>
  )
}

const ENGINE_CLI: Record<EngineKind, string> = { 'claude-code': 'claude', antigravity: 'agy' }

/** 2ª linha do ChatGPT na lista: a conta deste computador (o login nunca sincroniza). */
function ChatgptRowDetail({ providerId }: { providerId: string }): React.JSX.Element {
  const [st, setSt] = useState<ChatgptLoginStatus | null>(null)
  useEffect(() => {
    let alive = true
    void api.chatgpt
      .status(providerId)
      .then((s) => alive && setSt(s))
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [providerId])
  if (!st) return <>Neste computador</>
  if (st.loggedIn) return <>Neste computador · {st.email ?? 'conectado'}</>
  return (
    <span className="text-warning">
      {st.expired ? 'O login venceu — entre de novo' : 'Sem login neste computador'}
    </span>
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
  const kind = providerKind(provider)
  // linha do card agrupado: a linha toda abre o provedor (botão "Editar …" que cobre a linha);
  // a lixeira aparece no hover e confirma no lugar (DESIGN §5 "Confirmação destrutiva")
  return (
    <div
      className="settings-row group flex-row! items-center gap-3 hover:bg-hover"
      onMouseLeave={() => setConfirm(false)}
    >
      <span className="icon-tile">
        {kind === 'chatgpt' ? (
          <CircleUser className="stroke-[1.75] group-hover:text-fg" />
        ) : isEngineKind(kind) ? (
          <SquareTerminal className="stroke-[1.75] group-hover:text-fg" />
        ) : (
          <Server className="stroke-[1.75] group-hover:text-fg" />
        )}
      </span>
      <button
        type="button"
        onClick={onEdit}
        aria-label={`Editar ${provider.name}`}
        className="min-w-0 flex-1 text-left outline-none after:absolute after:inset-0 focus-visible:after:ring-[1.5px] focus-visible:after:ring-subtle focus-visible:after:ring-inset"
      >
        <span className="flex items-baseline gap-2 text-[14px] leading-5 font-medium text-fg">
          {provider.name}
          <span className="text-[13px] font-normal text-subtle">
            {PROVIDER_KIND_LABEL[providerKind(provider)]}
          </span>
        </span>
        {isDeviceLoginKind(kind) ? (
          // assinatura: a URL é simbólica (motores) ou fixa (ChatGPT) — diz onde roda / a conta
          <span
            className="mt-0.5 block truncate text-[12px] leading-[18px] text-subtle"
            data-testid="provider-row-detail"
          >
            {kind === 'chatgpt' ? (
              <ChatgptRowDetail providerId={provider.id} />
            ) : (
              <>
                Neste computador · CLI <span className="font-mono">{ENGINE_CLI[kind]}</span>
              </>
            )}
          </span>
        ) : (
          <span className="mt-0.5 block truncate font-mono text-[12px] leading-[18px] text-subtle">
            {provider.baseUrl}
            {provider.apiKey && (
              <span className="ml-2 text-faint">•••• {provider.apiKey.slice(-4)}</span>
            )}
          </span>
        )}
        {/* uso da assinatura (Claude Code / Antigravity / ChatGPT): anéis + texto curto */}
        <ProviderUsageLine provider={provider} />
      </button>
      <div className="relative z-10 flex items-center gap-1.5">
        {confirm ? (
          <>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
              Cancelar
            </Button>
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
          </>
        ) : (
          <IconButton
            size="sm"
            label="Remover"
            className="opacity-0 group-hover:opacity-100 hover:text-danger focus-visible:opacity-100"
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
    <SettingsGroup>
      <DefaultPresetField />
      <SettingsRow
        title={
          <span className="inline-flex items-center gap-1.5">
            Modelo padrão
            <ModelFieldInfo />
          </span>
        }
        description={
          def.providerId && def.model ? (
            <span className="block pt-0.5 empty:hidden">
              <ModelInfoLine providerId={def.providerId} model={def.model} />
            </span>
          ) : undefined
        }
        control={
          <ModelPicker
            value={def.providerId ? def : null}
            placeholder="Não definido — escolha no Novo chat"
            className="w-[340px]"
            onChange={(ref) =>
              void setSettings({ defaultProviderId: ref.providerId, defaultModel: ref.model })
            }
          />
        }
      />
      <SettingsRow
        title="Pasta de trabalho padrão"
        description={
          <span className="block truncate font-mono text-[12px]">
            {shortPath(settings.defaultCwd ?? homeDir ?? '~', homeDir)}
          </span>
        }
        control={
          <Button
            size="sm"
            variant="secondary"
            icon={<FolderOpen className="size-3.5" />}
            onClick={() =>
              void run(async () => {
                const d = await api.fs.pickDirectory()
                if (d) await setSetting('defaultCwd', d)
              })
            }
          >
            Alterar
          </Button>
        }
      />
    </SettingsGroup>
  )
}

function DefaultPromptField(): React.JSX.Element {
  const settings = useStore((s) => s.settings)
  const setSetting = useStore((s) => s.setSetting)
  const [prompt, setPrompt] = useState(settings.defaultSystemPrompt ?? DEFAULT_SYSTEM_PROMPT)
  const slot = useContext(PageHeaderSlot)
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
  // o título da página já diz o que é o campo: o </> e o "Restaurar padrão" vão para o cabeçalho
  return (
    <div>
      {slot &&
        createPortal(
          <>
            <SystemPromptInfo />
            {prompt !== DEFAULT_SYSTEM_PROMPT && (
              <Button
                size="sm"
                variant="ghost"
                icon={<RotateCcw className="size-3.5" />}
                onClick={() => onPrompt(DEFAULT_SYSTEM_PROMPT)}
              >
                Restaurar padrão
              </Button>
            )}
          </>,
          slot
        )}
      <AutoTextarea
        value={prompt}
        aria-label="System prompt padrão"
        onChange={(e) => onPrompt(e.target.value)}
        minRows={8}
        maxRows={22}
        className="field text-[13px] leading-relaxed"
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
    <SettingsRow
      title="Persona padrão do Novo chat"
      control={
        <Select
          value={presets.some((p) => p.id === defaultPresetId) ? defaultPresetId : NONE}
          onChange={(v) => void setSetting('defaultPresetId', v === NONE ? null : v)}
          className="w-[340px]"
          options={[
            ...presets.map((p) => ({
              value: p.id,
              label: (
                <span className="flex items-center gap-2">
                  <PresetIcon icon={p.icon} size="sm" className="size-5 bg-transparent" />
                  {p.name}
                </span>
              ),
              description: p.description || undefined
            })),
            { value: NONE, label: 'Nenhuma (só os padrões das subpáginas)' }
          ]}
        />
      }
    />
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

/**
 * Provedores: a lista em dois grupos — as assinaturas deste computador (Claude Code e Antigravity,
 * um de cada, e as contas ChatGPT) e os provedores de API; cada provedor (e o novo) abre numa
 * subpágina com o formulário.
 */
function ProvidersList(): React.JSX.Element {
  const providers = useStore((s) => s.providers)
  const { open } = usePageNav()
  const { subscriptions, apis } = splitProviders(providers)
  const dups = duplicateEngines(providers)
  const row = (p: Provider): React.JSX.Element => (
    <ProviderRow key={p.id} provider={p} onEdit={() => open(p.id)} />
  )
  if (!providers.length)
    return (
      <div className="group-card">
        <div className="settings-row text-[13px] text-subtle">Nenhum provedor ainda.</div>
      </div>
    )
  return (
    <div className="space-y-6">
      {subscriptions.length > 0 && (
        <SettingsGroup title="Assinaturas" testId="providers-subscriptions">
          {subscriptions.map(row)}
        </SettingsGroup>
      )}
      {dups.length > 0 && (
        // vindo do sync de outro computador (ou de antes da regra): nada é apagado — só avisa
        <div className="alert alert-warning -mt-3" data-testid="providers-duplicate-engines">
          <CircleAlert />
          <span>
            {dups.map((k) => `Há mais de um ${PROVIDER_KIND_NAME[k]}`).join('; ')}; os chats usam o
            escolhido em cada um.
          </span>
        </div>
      )}
      {apis.length > 0 && (
        <SettingsGroup title="APIs" testId="providers-apis">
          {apis.map(row)}
        </SettingsGroup>
      )}
    </div>
  )
}

/** "Adicionar provedor" no cabeçalho da página (DESIGN §7: nada de botão tracejado). */
function AddProviderButton(): React.JSX.Element {
  const { open } = usePageNav()
  return (
    <Button
      size="sm"
      variant="secondary"
      icon={<Plus className="size-3.5" />}
      className="ml-auto"
      onClick={() => open('new')}
    >
      Adicionar provedor
    </Button>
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
          Assinaturas: Claude Code e Antigravity usam o CLI deste computador (um de cada); o ChatGPT
          entra com a sua conta (uma por provedor, quantas quiser).
        </>
      ),
      links: 'none',
      aside: <AddProviderButton />,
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

/** Janela estreita: a barra lateral está só com ícones (mesma consulta do SettingsNav). */
function useCompact(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = window.matchMedia(SETTINGS_COMPACT_QUERY)
      mq.addEventListener('change', cb)
      return () => mq.removeEventListener('change', cb)
    },
    () => window.matchMedia(SETTINGS_COMPACT_QUERY).matches
  )
}

export function SettingsModal(): React.JSX.Element {
  const open = useStore((s) => s.settingsOpen)
  const setOpen = useStore((s) => s.setSettingsOpen)
  const tab = useStore((s) => s.settingsTab)
  const path = useStore((s) => s.settingsPath)
  const compact = useCompact()

  // Janela larga: o título mora no topo da barra lateral e o × flutua no canto do conteúdo
  // (styles/settings.css → "Modal de Configurações"); a versão vai para o rodapé da barra.
  // Compacto (só ícones): cabeçalho padrão do Modal e a versão no pé do conteúdo.
  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      title="Configurações"
      width={1040}
      height="min(800px, 84vh)"
      bare
      floatingHeader
      testId="settings-modal"
    >
      <SettingsNav
        tab={tab}
        onSelect={(t) => setOpen(true, t as SettingsTarget)}
        panelId="settings-panel"
        title="Configurações"
        footer={<VersionFooter />}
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
          className="min-h-0 flex-1 overflow-y-auto px-6 pt-4 pb-6"
        >
          <SettingsTabPages tab={tab} />
        </div>
        {compact && (
          <div className="flex shrink-0 items-center gap-2 border-t border-border px-6 py-2.5">
            <VersionFooter />
          </div>
        )}
      </div>
    </Modal>
  )
}

function SettingsTabPages({ tab }: { tab: SettingsTab }): React.JSX.Element {
  switch (tab) {
    case 'appearance':
      return <AppearanceSettings />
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
