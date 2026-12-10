// Árvore das configurações do chat e do editor de persona (2026-12-04): o formato vem de
// lib/configPages.ts; aqui cada página ganha o conteúdo — as mesmas peças do antigo painel
// (panel/editors, SmartApproveSection, MemorySection…), abertas: a subpágina faz o papel do recolher
// (lib/flatSections). Cada linha que abre uma subpágina mostra um resumo e, no chat, a marca
// "neste chat ↺" das unidades de dentro.
import {
  AudioLines,
  BrainCircuit,
  Info,
  MessageSquareText,
  Sparkles,
  Wrench,
  type LucideIcon
} from 'lucide-react'
import { useEffect, type ReactNode } from 'react'
import { supportsCacheControl } from '@shared/defaults'
import { APP_TOOL_NAMES, PHONE_TOOL_NAMES } from '@shared/deviceTools'
import { COMPACTABLE_TOOL_NAMES, compactToolsOn, normalizeToolsFull } from '@shared/compactTools'
import type { ChatCapability } from '@shared/modelCompat'
import { acceptsRequestExtras, providerKind } from '@shared/providerKinds'
import { normalizeSmartApprove } from '@shared/smartApprove'
import { TOOL_NAMES } from '@shared/tools'
import type { Chat, ChatConfig, ToolName } from '@shared/types'
import { normalizeVoiceCallConfig, resolveVoiceCallEnabled } from '@shared/voice'
import { CONFIG_ROOT, SECTION_PAGE, type ConfigTab } from '../../lib/configPages'
import { ConfigFocusCtx, revealSection } from '../../lib/configFocus'
import {
  approvalsSummary,
  changedSummary,
  compactionSummary,
  limitsSummary,
  memoryExtractionSummary,
  memoryHelpSummary,
  paramsSummary,
  requestSummary,
  rootOptionsChanges,
  shortModel,
  signatureSummary,
  skillsDetailsSummary,
  skillsSummary,
  smartAdvancedSummary,
  smartApproveSummary,
  subagentsSummary,
  toolsSendingSummary,
  type SectionSummary
} from '../../lib/configSummary'
import { FlatSectionsCtx, type FlatSections } from '../../lib/flatSections'
import { mcpDetailsSummary, mcpSummary } from '../../lib/mcp'
import { memoryConfigOf, memoryWillSend } from '../../lib/memory'
import { skillsConfigOf } from '../../lib/skills'
import { useVoiceSettings } from '../../lib/voice/voiceSettings'
import { useStore } from '../../store'
import { useChatEnv } from '../../lib/chatEnv'
import { hostBwrap, hostMcpViews } from '../../lib/hostEnv'
import { ChatApprovalSection } from '../approvals/ChatApprovalSection'
import { McpSection } from '../mcp/McpSection'
import { useMemoryCollections } from '../memory/hooks'
import { MemorySection } from '../memory/MemorySection'
import {
  CompactToolsRow,
  ContextSettingsSection,
  LimitsSection,
  ModelSection,
  ParamsSection,
  ReasoningField,
  RequestExtrasSection,
  RootOptions,
  SignatureSection,
  SubagentSection,
  SystemPromptSection,
  ToolsListSection,
  ToolsPromptSection
} from '../panel/editors'
import { CollapsibleSection } from '../panel/fields'
import { useInherit } from '../panel/inheritContext'
import { SmartApproveSection, type SmartApprovePart } from '../panel/SmartApproveSection'
import { useSkillsDiscovery } from '../skills/hooks'
import { SkillsSection } from '../skills/SkillsSection'
import { buildPages, type PageNode, type PageSpec } from '../ui/pageNodes'
import { VoiceCallConfigSection, type VoiceCallPart } from '../voice/VoiceCallConfigSection'
import { VoiceChoiceSections } from '../voice/VoiceChoiceSections'
import { ChatGeneralSection } from './ChatGeneral'
import {
  ChatCompactionSection,
  ChatInfoSection,
  ChatRootSection,
  ContextSection
} from './chatSections'

export const CONFIG_ICONS: Record<ConfigTab, LucideIcon> = {
  general: Info,
  model: Sparkles,
  chat: MessageSquareText,
  tools: Wrench,
  memory: BrainCircuit,
  voice: AudioLines
}

function Flat({
  value,
  children
}: {
  value: FlatSections
  children: ReactNode
}): React.JSX.Element {
  return <FlatSectionsCtx.Provider value={value}>{children}</FlatSectionsCtx.Provider>
}

const TAB_DESCRIPTION: Record<ConfigTab, string> = {
  general: 'Título, informações e apagar o chat',
  model: 'Modelo, raciocínio, system prompt e parâmetros',
  chat: 'Pasta, contexto, compactação e assinatura',
  tools: 'Ferramentas, aprovações, skills e conectores',
  memory: 'O que o modelo lê e grava na memória',
  voice: 'Fala, transcrição e chamada de voz'
}

/** Linha de uma das cinco partes (página da persona). */
const tabRow = (tab: ConfigTab): PageSpec => ({
  icon: CONFIG_ICONS[tab],
  description: TAB_DESCRIPTION[tab]
})

const summaryOf = (parts: (string | false | null | undefined)[]): SectionSummary =>
  changedSummary(parts.filter((p): p is string => !!p))

export interface ConfigTreeProps {
  cfg: ChatConfig
  patch: (p: Partial<ChatConfig>) => void
  /** Chat aberto no modal (com persona de origem, contexto, índice da sessão…); sem = persona. */
  chat?: Chat
  /** Chave dos parâmetros lembrados ao ligar/desligar (chat.id; `preset:<id>`). */
  paramsScope: string
  /** Capacidades exigidas pelo histórico (só no chat). */
  requires?: readonly ChatCapability[]
  /** Linha sob o seletor de modelo (persona: de onde vem o modelo). */
  modelNote?: ReactNode
  /** Página raiz (persona: o cabeçalho e as cinco linhas; chat: a barra lateral faz esse papel). */
  root?: PageSpec
  /** Ir a um caminho da árvore (relativo à raiz: `['tools','smart']`). */
  go: (path: string[]) => void
  /** Persona: a página Chat ganha o diretório raiz da persona. */
  personaRoot?: ReactNode
  children: (root: PageNode) => ReactNode
}

/** Monta a árvore (raiz + Modelo/Chat/Tools/Memória/Voz) e entrega a quem desenha. */
export function ConfigTree(props: ConfigTreeProps): React.JSX.Element {
  const { cfg, patch, chat, paramsScope, go } = props
  const isChat = !!chat
  const scope = isChat ? 'chat' : 'persona'
  const inh = useInherit()
  const own = inh?.own ?? []
  const ownWith = (prefix: string, extra: string[] = []): string[] => [
    ...own.filter((u) => u.startsWith(prefix)),
    ...extra
  ]

  const provider = useStore((s) => s.providers.find((p) => p.id === cfg.providerId))
  // chat que roda em outro dispositivo (1.28.0): sandbox, conectores e skills são os do HOST
  const { remote, env, phone } = useChatEnv()
  const isRemote = isChat && !!remote
  const localBwrap = useStore((s) => s.capabilities.bwrap)
  const bwrap = isRemote ? !phone && (hostBwrap(env) ?? true) : localBwrap
  const localMcp = useStore((s) => s.mcp)
  const mcpViews = isRemote ? hostMcpViews(localMcp, env, phone) : localMcp
  const loadMcp = useStore((s) => s.loadMcp)
  useEffect(() => {
    if (!localMcp) void loadMcp()
  }, [localMcp, loadMcp])
  const cols = useMemoryCollections()
  const { disc } = useSkillsDiscovery(cfg.cwd || null, { enabled: !isRemote })
  const voiceDefaults = useVoiceSettings((s) => s.view.voiceCallDefaults)
  const personaVoice = useStore((s) =>
    isChat && cfg.presetId
      ? (s.presets.find((p) => p.id === cfg.presetId)?.config.voice ?? null)
      : null
  )

  // ---- resumos das linhas ----
  const kind = provider ? providerKind(provider) : 'openai'
  const count = TOOL_NAMES.filter((t) => cfg.enabledTools.includes(t)).length
  const phoneOn = PHONE_TOOL_NAMES.filter((t) => cfg.enabledTools.includes(t as ToolName)).length
  const fullCount = normalizeToolsFull(cfg.toolsFull).length
  const listSummary: SectionSummary = {
    text: `${count}/${TOOL_NAMES.length} ligadas${phoneOn < PHONE_TOOL_NAMES.length ? ` · celular ${phoneOn}/${PHONE_TOOL_NAMES.length}` : ''}${fullCount ? ` · ${fullCount} completa${fullCount > 1 ? 's' : ''}` : ''}`,
    changed: count < TOOL_NAMES.length || phoneOn < PHONE_TOOL_NAMES.length || fullCount > 0
  }
  const sending = toolsSendingSummary(cfg)
  const limits = limitsSummary(cfg)
  const sendingSummary = summaryOf([
    !compactToolsOn(cfg) && 'tools completas',
    sending.changed && sending.text,
    limits.changed && limits.text
  ])
  const sc = skillsConfigOf(cfg)
  const skillsAll: { name: string }[] = isRemote ? (env?.skills ?? []) : (disc?.skills ?? [])
  const skillsActive = skillsAll.filter((s) => !sc.disabled.includes(s.name)).length
  const mem = memoryConfigOf(cfg)
  const sa = normalizeSmartApprove(cfg.smartApprove)
  const voice = normalizeVoiceCallConfig(cfg.voice ?? null)
  const callOn = resolveVoiceCallEnabled(voice, personaVoice, voiceDefaults).enabled
  const voiceOwn = (v: unknown, inherited: unknown): SectionSummary =>
    v
      ? { text: 'própria', changed: true }
      : { text: inherited ? 'da persona' : 'padrão do dispositivo', changed: false }

  // ---- conteúdo ----
  const smart = (part: SmartApprovePart, flat: FlatSections): (() => ReactNode) =>
    function SmartPage() {
      return (
        <Flat value={flat}>
          <SmartApproveSection cfg={cfg} patch={patch} chatId={chat?.id} part={part} />
        </Flat>
      )
    }
  const call = (part: VoiceCallPart): (() => ReactNode) =>
    function CallPage() {
      return (
        <Flat value={{}}>
          <VoiceCallConfigSection cfg={cfg} patch={patch} scope={scope} part={part} />
        </Flat>
      )
    }
  const memoryPage = (only: string[], titles = false, untitled?: string[]): (() => ReactNode) =>
    function MemoryPage() {
      return (
        <Flat value={{ only, titles, untitled }}>
          <MemorySection cfg={cfg} patch={patch} chat={chat} />
        </Flat>
      )
    }

  const spec: Record<string, PageSpec | false | undefined> = {
    '': props.root,

    // Geral (só no chat)
    general: chat
      ? {
          ...tabRow('general'),
          render: () => <ChatGeneralSection chat={chat} go={go} />
        }
      : false,

    // Modelo
    model: {
      ...tabRow('model'),
      summary: cfg.model ? shortModel(cfg.model) : 'sem modelo',
      render: () => (
        <Flat value={{ titles: true, untitled: ['model'] }}>
          <ModelSection cfg={cfg} patch={patch} note={props.modelNote} requires={props.requires}>
            <ReasoningField cfg={cfg} patch={patch} scope={paramsScope} />
          </ModelSection>
          <SystemPromptSection cfg={cfg} patch={patch} />
        </Flat>
      )
    },
    'model/params': {
      description: 'Temperatura, top_p, máximo de tokens…',
      summary: paramsSummary(cfg.params),
      inherit: ownWith('params.').filter((u) => u !== 'params.extraBody'),
      render: () => (
        <Flat value={{}}>
          <ParamsSection cfg={cfg} patch={patch} scope={paramsScope} />
        </Flat>
      )
    },
    'model/request': {
      description: 'Token caching e campos extras no corpo da request',
      summary: requestSummary(cfg, supportsCacheControl(kind), acceptsRequestExtras(kind)),
      inherit: ['cacheEnabled', 'params.extraBody'],
      render: () => (
        <Flat value={{}}>
          <RequestExtrasSection cfg={cfg} patch={patch} scope={paramsScope} />
        </Flat>
      )
    },

    // Chat
    chat: {
      ...tabRow('chat'),
      render: () => (
        <Flat value={{ titles: true }}>
          {chat ? (
            <>
              <ChatInfoSection chat={chat} />
              <ContextSection chat={chat} />
              <ChatRootSection chat={chat} />
            </>
          ) : (
            props.personaRoot
          )}
        </Flat>
      )
    },
    'chat/compaction': {
      description: 'Tamanho da janela, quando sugerir e como compactar',
      summary: compactionSummary(cfg),
      inherit: [
        'contextWindow',
        'compactThreshold',
        'autoCompact',
        'autoCompactThreshold',
        'compactPrompt'
      ],
      render: () => (
        <Flat value={{}}>
          {chat ? (
            <ChatCompactionSection chat={chat} patch={patch} />
          ) : (
            <ContextSettingsSection cfg={cfg} patch={patch} />
          )}
        </Flat>
      )
    },
    'chat/root': {
      description: 'Confinar à raiz, shell em sandbox e o bloco de ambiente no prompt',
      summary: changedSummary(rootOptionsChanges(cfg, !!bwrap)),
      inherit: ['confineToRoot', 'sandboxBash', 'attachmentPaths', 'envInPrompt'],
      render: () => <RootOptions cfg={cfg} patch={patch} sessionId={chat?.mainSessionId} />
    },
    'chat/signature': {
      description: 'Como o app se identifica para o provedor',
      summary: signatureSummary(cfg.appSignature, cfg.appSignatureCustom),
      inherit: ['appSignature'],
      render: () => (
        <Flat value={{}}>
          <SignatureSection cfg={cfg} patch={patch} />
        </Flat>
      )
    },

    // Tools
    tools: { ...tabRow('tools'), summary: `${count}/${TOOL_NAMES.length} ferramentas` },
    'tools/list': {
      description: 'Quais ferramentas o modelo recebe',
      group: 'O que o agente usa',
      summary: listSummary,
      inherit: [
        ...APP_TOOL_NAMES.map((t) => `enabledTools.${t}`),
        ...COMPACTABLE_TOOL_NAMES.map((t) => `toolsFull.${t}`)
      ],
      render: () => (
        <Flat value={{}}>
          <ToolsListSection cfg={cfg} patch={patch} chatId={chat?.id} compactRow={false} />
        </Flat>
      )
    },
    'tools/skills': {
      description: 'Instruções em pastas que o agente carrega quando precisa',
      group: 'O que o agente usa',
      summary: skillsSummary(sc, skillsActive, skillsAll.length),
      inherit: ['skills'],
      render: () => (
        <Flat value={{}}>
          <SkillsSection cfg={cfg} patch={patch} chatScope={isChat} part="main" />
        </Flat>
      )
    },
    'tools/skills/settings': {
      summary: skillsDetailsSummary(sc),
      render: () => (
        <Flat value={{ pages: ['skills-details'] }}>
          <SkillsSection cfg={cfg} patch={patch} chatScope={isChat} part="settings" />
        </Flat>
      )
    },
    'tools/mcp': {
      description: 'Servidores MCP com tools para o agente',
      group: 'O que o agente usa',
      summary: mcpSummary(cfg, mcpViews),
      inherit: ownWith('mcpServers.', ['mcpSubagents']),
      render: () => (
        <Flat value={{}}>
          <McpSection cfg={cfg} patch={patch} chatScope={isChat} chatId={chat?.id} part="main" />
        </Flat>
      )
    },
    'tools/mcp/details': {
      summary: mcpDetailsSummary(cfg, mcpViews),
      render: () => (
        <Flat value={{ pages: ['mcp-details'] }}>
          <McpSection cfg={cfg} patch={patch} chatScope={isChat} chatId={chat?.id} part="details" />
        </Flat>
      )
    },
    'tools/subagents': {
      description: 'O system prompt e o que os agentes filhos recebem',
      group: 'O que o agente usa',
      summary: subagentsSummary(
        cfg,
        mem.subagents && memoryWillSend(mem, cols),
        sc.enabled && sc.subagents
      ),
      inherit: ['subagentSystemPrompt'],
      render: () => (
        <Flat value={{}}>
          <SubagentSection
            cfg={cfg}
            patch={patch}
            chatScope={isChat}
            onOpenMemory={() => go(['memory'])}
          />
        </Flat>
      )
    },
    'tools/approvals': {
      description: 'O que roda sozinho e o que pede a sua confirmação',
      group: 'Aprovação',
      summary: approvalsSummary(cfg),
      inherit: ownWith('approvalModes.', ['acceptEditsInRoot']),
      render: () => (
        <Flat value={{}}>
          <ChatApprovalSection cfg={cfg} patch={patch} chatScope={isChat} />
        </Flat>
      )
    },
    'tools/smart': {
      description: 'Um modelo avalia as chamadas e aprova ou pergunta a você',
      group: 'Aprovação',
      summary: smartApproveSummary(cfg),
      inherit: ['smartApprove'],
      render: smart('main', {})
    },
    'tools/smart/context': {
      description: 'O que o juiz sabe sobre o ambiente e a conversa',
      render: smart('environment', { pages: ['smart-environment'] })
    },
    'tools/smart/advanced': {
      description: 'Negar, rótulos, histórico, tempo e tokens do juiz',
      summary: smartAdvancedSummary(cfg),
      render: smart('advanced', { pages: ['smart-advanced'] })
    },
    'tools/smart/advanced/prompt': {
      summary:
        sa.prompt != null || sa.template != null
          ? { text: 'personalizado', changed: true }
          : { text: 'padrão', changed: false },
      render: smart('prompt', { pages: ['smart-advanced', 'smart-prompt'] })
    },
    // chat remoto: o teste rodaria NESTE aparelho (provedor, listas e disco daqui) — escondido
    'tools/smart/test': !isRemote && {
      description: 'Manda uma chamada de exemplo ao juiz',
      title: 'Testar com uma chamada de exemplo',
      render: smart('test', { pages: ['smart-test'] })
    },
    'tools/sending': {
      description: 'Tools compactadas, nativas ou no prompt, e o tamanho das saídas',
      group: 'Request',
      summary: sendingSummary,
      inherit: [
        'toolsCompact',
        'nativeTools',
        'toolsInPrompt',
        'toolsPromptText',
        'maxToolOutputChars'
      ],
      render: () => (
        <Flat value={{ titles: true }}>
          <CollapsibleSection id="tools-compact" title="Tools compactadas">
            <CompactToolsRow cfg={cfg} patch={patch} chatId={chat?.id} />
          </CollapsibleSection>
          <ToolsPromptSection cfg={cfg} patch={patch} />
          <LimitsSection cfg={cfg} patch={patch} />
        </Flat>
      )
    },

    // Memória
    memory: {
      ...tabRow('memory'),
      summary: mem.enabled ? { text: 'ligada', changed: true } : 'desligada',
      render: memoryPage(['memory', 'memory-collections', 'memory-subagents'], true, ['memory'])
    },
    'memory/instructions': {
      description: 'O texto que explica a memória ao modelo',
      summary: memoryHelpSummary(mem),
      render: memoryPage(['memory-help'])
    },
    'memory/extraction': {
      description: 'Guardar memórias da conversa automaticamente',
      summary: memoryExtractionSummary(mem),
      render: memoryPage(['memory-extraction'])
    },
    'memory/index': isChat && {
      description: 'O índice de memórias congelado nesta sessão',
      render: memoryPage(['memory-snapshot'])
    },

    // Voz (chat remoto: escondida — a chamada só roda no host, §8.6 "Ambiente do host")
    voice: !isRemote && {
      ...tabRow('voice'),
      summary: callOn ? 'chamada ligada' : 'chamada desligada'
    },
    'voice/tts': {
      description: 'Com que voz o agente fala',
      summary: voiceOwn(voice.tts, personaVoice?.tts),
      render: () => (
        <Flat value={{ only: [`voice-tts-${scope}`] }}>
          <VoiceChoiceSections cfg={cfg} patch={patch} scope={scope} />
        </Flat>
      )
    },
    'voice/stt': {
      description: 'Como a sua fala vira texto',
      summary: voiceOwn(voice.stt, personaVoice?.stt),
      render: () => (
        <Flat value={{ only: [`voice-stt-${scope}`] }}>
          <VoiceChoiceSections cfg={cfg} patch={patch} scope={scope} />
        </Flat>
      )
    },
    'voice/call': {
      description: 'Conversa falada com o agente: modelo, prompt, frases e tools',
      summary: callOn
        ? {
            text: voice.model ? `ligada · ${shortModel(voice.model.model)}` : 'ligada',
            changed: false
          }
        : { text: 'desligada', changed: true },
      render: call('main')
    },
    'voice/call/prompt': {
      description: 'Texto a mais (ou no lugar) do system prompt nos turnos de voz',
      render: call('prompt')
    },
    'voice/call/tags': {
      description: 'Risos, sussurros e outras marcas de voz (ElevenLabs v3)',
      render: call('tags')
    },
    'voice/call/phrases': {
      description: 'O que o agente fala enquanto pensa ou usa ferramentas',
      render: call('phrases')
    },
    'voice/call/tools': {
      description: 'Tools diferentes só nos turnos de voz',
      summary: voice.tools?.enabledTools ? { text: 'próprias', changed: true } : 'as do chat',
      render: call('tools')
    }
  }

  const root = buildPages(CONFIG_ROOT, spec)!
  const focus = (section: string): void => {
    go([...(SECTION_PAGE[section] ?? ['model'])])
    // depois da página nova pintar (e do reset de rolagem da troca de página)
    setTimeout(() => revealSection(section), 60)
  }
  return <ConfigFocusCtx.Provider value={focus}>{props.children(root)}</ConfigFocusCtx.Provider>
}
