// Editores de ChatConfig independentes de onde a config mora: recebem `cfg` (config completa) e
// `patch` (patch parcial). Usados pelas abas do painel (config do chat) e pelo editor de personas.
import { ArrowUpRight, BrainCircuit } from 'lucide-react'
import { useEffect, useState, type ReactNode } from 'react'
import {
  DEFAULT_COMPACT_PROMPT,
  DEFAULT_COMPACT_THRESHOLD,
  defaultToolsPrompt,
  supportsCacheControl
} from '@shared/defaults'
import { autoCompactThreshold } from '@shared/context'
import type { ChatCapability } from '@shared/modelCompat'
import {
  acceptsRequestExtras,
  isEngineKind,
  providerKind,
  type ProviderKind
} from '@shared/providerKinds'
import {
  conflictOmitted,
  effortSpec,
  paramSupport,
  safeExtraBody,
  sortEfforts,
  type EffortSpec,
  type ParamKey,
  type ParamSupport
} from '@shared/modelParams'
import {
  LIMITS,
  TOOL_SPILL_SETTING,
  approxTokens,
  clampSpillChars,
  clampToolOutput
} from '@shared/limits'
import {
  currentToolDefinition,
  MEMORY_TOOL_NAMES,
  SKILL_TOOL_NAMES,
  TOOL_LABELS,
  TOOL_NAMES
} from '@shared/tools'
import {
  APP_TOOL_NAMES,
  DEVICE_ONLY_LABEL,
  PHONE_TOOL_NAMES,
  toolDevice,
  withTool
} from '@shared/deviceTools'
import {
  COMPACTABLE_TOOL_NAMES,
  compactToolsOn,
  normalizeToolsFull,
  planTools,
  sendsCompact
} from '@shared/compactTools'
import type { ChatConfig, ChatParams, ToolName } from '@shared/types'
import {
  TOOL_SEARCH_LOCAL_NOTICE,
  isNativeMode,
  toolSearchStatus,
  type ToolSearchModeView
} from '@shared/toolSearch'
import { api } from '../../lib/api'
import { useToolSearchMode } from '../../lib/useToolSearchMode'
import { useChatEnv, useModelInfo, useModelsEntry } from '../../lib/chatEnv'
import { hostBwrap } from '../../lib/hostEnv'
import { cn, formatTokens, modelMeta } from '../../lib/format'
import { useConfigFocus } from '../../lib/configFocus'
import { useStore } from '../../store'
import {
  CacheInfo,
  CompactPromptInfo,
  CompactToolsInfo,
  AttachmentPathsInfo,
  ConfineInfo,
  ContextWindowInfo,
  EnvInfo,
  ExtraBodyInfo,
  MaxOutputInfo,
  ModelFieldInfo,
  NativeToolsInfo,
  ParamInfo,
  SandboxInfo,
  SystemPromptInfo,
  ToolDefInfo,
  ToolsInPromptInfo
} from '../apiDocs'
import { AppSignatureField, AppSignatureInfo } from '../AppSignatureField'
import { AutoTextarea, Button, Switch } from '../ui/controls'
import { Chip } from '../ui/Chip'
import { ModelPicker } from '../ui/ModelPicker'
import { HelpTip } from '../ui/Tooltip'
import {
  CollapsibleSection,
  ExtraBodyEditor,
  Note,
  NumberInput,
  OptionRow,
  RestoreButton,
  ToggleRow,
  ToolGroupTitle,
  ToolRow
} from './fields'
import { SmartApproveSection } from './SmartApproveSection'
import { InheritMark } from './inherit'
import { PhoneToolsGroup } from './PhoneToolsGroup'
import { ToolFullChip } from './ToolFullChip'
import { ChatApprovalSection } from '../approvals/ChatApprovalSection'
import { memoryConfigOf, memoryWillSend } from '../../lib/memory'
import { skillsConfigOf } from '../../lib/skills'
import {
  validateJson,
  compactionSummary,
  limitsSummary,
  modelSummary,
  paramsSummary,
  requestSummary,
  signatureSummary,
  subagentsSummary,
  systemPromptSummary,
  toolsSendingSummary
} from '../../lib/configSummary'
import { useMemoryCollections } from '../memory/hooks'
import { SkillsSection, SubagentSkillsLine } from '../skills/SkillsSection'
import { McpSection } from '../mcp/McpSection'

export interface CfgProps {
  cfg: ChatConfig
  patch: (p: Partial<ChatConfig>) => void
}

type NumParam = Exclude<keyof ChatParams, 'extraBody' | 'reasoning_effort'>

const NUM_PARAMS: {
  key: NumParam
  def: number
  step: number
  min?: number
  max?: number
  int?: boolean
}[] = [
  { key: 'temperature', def: 1, step: 0.1, min: 0, max: 2 },
  { key: 'top_p', def: 1, step: 0.05, min: 0, max: 1 },
  { key: 'top_k', def: 40, step: 1, min: 0, int: true },
  { key: 'max_tokens', def: 4096, step: 256, min: 1, int: true },
  { key: 'frequency_penalty', def: 0, step: 0.1, min: -2, max: 2 },
  { key: 'presence_penalty', def: 0, step: 0.1, min: -2, max: 2 },
  { key: 'repetition_penalty', def: 1, step: 0.05, min: 0, max: 2 },
  { key: 'seed', def: 0, step: 1, int: true }
]

// Último valor usado de cada parâmetro (para religar o toggle sem perder o valor), por escopo.
const remembered = new Map<string, Partial<Record<keyof ChatParams, unknown>>>()
function rememberedFor(scope: string): Partial<Record<keyof ChatParams, unknown>> {
  let m = remembered.get(scope)
  if (!m) remembered.set(scope, (m = {}))
  return m
}

/** Patch de um parâmetro: `undefined` desliga (vai `null` — o main só remove chaves nulas). */
function useSetParam(
  cfg: ChatConfig,
  patch: CfgProps['patch'],
  scope: string
): <K extends keyof ChatParams>(key: K, value: ChatParams[K] | undefined) => void {
  return (key, value) => {
    const next: Record<string, unknown> = { ...cfg.params }
    if (value === undefined) {
      if (next[key] != null) rememberedFor(scope)[key] = next[key]
      next[key] = null
    } else next[key] = value
    patch({ params: next as ChatParams })
  }
}

// ---------------- Modelo ----------------

/** Contexto / preço / tools do modelo escolhido (lista do provedor). */
export function ModelInfoLine({
  providerId,
  model
}: {
  providerId: string
  model: string
}): React.JSX.Element | null {
  // num chat remoto (1.28.0), a lista do HOST
  const entry = useModelsEntry(providerId || null, { load: false })
  if (!model.trim() || !entry || entry.status === 'loading') return null
  const m = entry.list.find((x) => x.id === model)
  if (!m) {
    return entry.status === 'ok' ? (
      <div data-testid="model-info" className="flex flex-wrap gap-1">
        <Chip tip="Fora da lista do provedor: o id vai como digitado.">ID livre</Chip>
      </div>
    ) : null
  }
  const meta = modelMeta(m)
  if (m.supportsTools) meta.push('tools')
  if (!meta.length) return null
  // metadado sem estado = uma linha de texto 12 px com " · " (nada de chips mono)
  return (
    <div
      data-testid="model-info"
      className="flex flex-wrap items-center gap-x-1.5 text-[12px] leading-4 text-subtle tabular-nums"
    >
      {meta.map((t, i) => (
        <span key={t} className="contents">
          {i > 0 && (
            <span aria-hidden className="text-faint">
              ·
            </span>
          )}
          <span>{t}</span>
        </span>
      ))}
    </div>
  )
}

export function ModelSection({
  cfg,
  patch,
  note,
  requires,
  children
}: CfgProps & {
  note?: ReactNode
  /** Capacidades exigidas pelo histórico do chat (@shared/modelCompat); persona → nenhuma. */
  requires?: readonly ChatCapability[]
  children?: ReactNode
}): React.JSX.Element {
  // fechada, o resumo mostra o modelo e o raciocínio (só quando o campo aparece — modelo aceita)
  const { support, effort } = useEffort(cfg)
  const effortShown =
    !!effort && !(support && !support.supported.includes('reasoning_effort'))
      ? (cfg.params.reasoning_effort ?? null)
      : null
  return (
    <CollapsibleSection
      id="model"
      title="Modelo"
      section="modelo"
      summary={modelSummary(cfg.model, effortShown)}
      aside={<ModelFieldInfo side="left" />}
      inherit={['model']}
    >
      <div>
        <ModelPicker
          value={{ providerId: cfg.providerId, model: cfg.model }}
          onChange={(ref) => patch({ providerId: ref.providerId, model: ref.model })}
          requires={requires}
        />
        <div className="mt-1.5 empty:hidden">
          <ModelInfoLine providerId={cfg.providerId} model={cfg.model} />
        </div>
        {note && <div className="mt-1.5">{note}</div>}
      </div>
      {children}
    </CollapsibleSection>
  )
}

export function SystemPromptSection({ cfg, patch }: CfgProps): React.JSX.Element {
  const defaultPrompt = useStore((s) => s.settings.defaultSystemPrompt)
  return (
    <CollapsibleSection
      id="system-prompt"
      title="System prompt"
      summary={systemPromptSummary(cfg.systemPrompt, defaultPrompt)}
      inherit={['systemPrompt']}
      aside={<SystemPromptInfo side="left" />}
    >
      <AutoTextarea
        value={cfg.systemPrompt}
        aria-label="System prompt"
        onChange={(e) => patch({ systemPrompt: e.target.value })}
        minRows={4}
        maxRows={14}
        placeholder="(vazio)"
        className="field text-[12.5px] leading-relaxed"
      />
    </CollapsibleSection>
  )
}

function useProviderKind(providerId: string): ProviderKind {
  const provider = useStore((s) => s.providers.find((p) => p.id === providerId))
  return provider ? providerKind(provider) : 'openai'
}

/**
 * O que o modelo do chat aceita (@shared/modelParams): o painel só mostra estes. Sem modelo →
 * tudo. Os valores salvos dos ocultos ficam no chat (voltam ao trocar para um modelo que aceite).
 */
function useParamSupport(cfg: ChatConfig): ParamSupport | null {
  const provider = useStore((s) => s.providers.find((p) => p.id === cfg.providerId))
  // num chat remoto (1.28.0), o que o modelo aceita segundo a lista do HOST
  const info = useModelInfo(cfg.providerId || null, cfg.model, { load: false })
  if (!provider || !cfg.model.trim()) return null
  return paramSupport({
    kind: providerKind(provider),
    model: cfg.model,
    info,
    extra: safeExtraBody(cfg.params.extraBody),
    params: cfg.params
  })
}

/** Níveis de reasoning_effort do modelo (API → tabela → conjunto comum) + ajuste/omissão. */
function useEffort(cfg: ChatConfig): {
  kind: ProviderKind
  support: ParamSupport | null
  effort: EffortSpec | null
  levels: NonNullable<ChatParams['reasoning_effort']>[]
} {
  const kind = useProviderKind(cfg.providerId)
  const support = useParamSupport(cfg)
  // Sem modelo: conjunto comum.
  const effort = support ? support.effort : effortSpec({ kind, model: cfg.model })
  const value = cfg.params.reasoning_effort ?? undefined
  // Níveis desconhecidos: o valor salvo (de outro modelo) continua selecionável
  const levels = !effort
    ? []
    : effort.known || !value || effort.levels.includes(value)
      ? effort.levels
      : sortEfforts([...effort.levels, value])
  return { kind, support, effort, levels }
}

/**
 * Raciocínio (reasoning_effort) — fica visível na seção Modelo, logo abaixo do seletor: "padrão"
 * = não envia (o modelo decide); um nível = envia. Só aparece se o modelo aceita o parâmetro.
 */
export function ReasoningField({
  cfg,
  patch,
  scope,
  defaultLabel = 'padrão',
  defaultTitle = 'Não envia reasoning_effort — o modelo usa o padrão dele'
}: CfgProps & {
  scope: string
  /** Rótulo/tooltip da opção "não envia" (a chamada de voz: "auto" = desligado/mínimo). */
  defaultLabel?: string
  defaultTitle?: string
}): React.JSX.Element | null {
  const setParam = useSetParam(cfg, patch, scope)
  const { kind, support, effort, levels } = useEffort(cfg)
  if (support && !support.supported.includes('reasoning_effort')) return null
  if (!effort || !levels.length) return null
  const value = cfg.params.reasoning_effort ?? null
  const effortAdjust = support?.effortAdjust
  const opts: (typeof value)[] = [null, ...levels]
  return (
    <div data-testid="reasoning-field">
      <div className="mb-1.5 flex items-center gap-1.5">
        <span className="text-[13px] leading-[18px] font-medium text-muted">Raciocínio</span>
        <span className="font-mono text-[12px] text-subtle">reasoning_effort</span>
        <ParamInfo name="reasoning_effort" openRouter={kind === 'openrouter'} effort={effort} />
        <InheritMark units={[`params.reasoning_effort`]} className="ml-auto" />
      </div>
      {/* segmentado único do app (DESIGN §5 `.seg`): trilho bg-hover, item 28 px 13 px */}
      <div
        data-testid="effort-levels"
        data-source={effort.source}
        role="group"
        aria-label="Esforço de raciocínio"
        className="seg seg-stretch"
      >
        {opts.map((e) => (
          <button
            key={e ?? 'default'}
            type="button"
            aria-pressed={value === e}
            title={e == null ? defaultTitle : undefined}
            onClick={() => setParam('reasoning_effort', e ?? undefined)}
            className="seg-item px-1.5"
          >
            <span className="truncate">{e ?? defaultLabel}</span>
          </button>
        ))}
      </div>
      {value != null && effortAdjust && (
        <p data-testid="effort-adjust" className="mt-1.5 text-[12px] text-subtle">
          {effortAdjust.to ? 'Ajustado' : 'Não enviado'}: {effortAdjust.reason}.
        </p>
      )}
    </div>
  )
}

export function ParamsSection({
  cfg,
  patch,
  scope,
  sectionId = 'params',
  title = 'Parâmetros',
  help = 'Só os parâmetros ligados entram na request. O raciocínio fica na seção Modelo.'
}: CfgProps & {
  scope: string
  /** Id da seção recolhível (estado lembrado) e título — a chamada de voz usa os próprios. */
  sectionId?: string
  title?: string
  help?: string
}): React.JSX.Element {
  const kind = useProviderKind(cfg.providerId)
  const openRouter = kind === 'openrouter'
  const setParam = useSetParam(cfg, patch, scope)
  const mem = rememberedFor(scope)
  const support = useParamSupport(cfg)
  const visible = (k: ParamKey): boolean => !support || support.supported.includes(k)
  const conflicts = support ? conflictOmitted(support) : new Set<ParamKey>()
  const hiddenSome = NUM_PARAMS.some((p) => !visible(p.key))
  /** Liga um parâmetro; se ele tiver par exclusivo (ex.: temperature/top_p no Claude 4.x), desliga o outro. */
  const turnOn = (key: NumParam, value: number): void => {
    const other = support?.exclusive.flatMap(([a, b]) =>
      a === key ? [b] : b === key ? [a] : []
    )[0]
    if (!other || cfg.params[other] == null) return setParam(key, value)
    rememberedFor(scope)[other] = cfg.params[other]
    patch({ params: { ...cfg.params, [key]: value, [other]: null } as unknown as ChatParams })
  }
  return (
    <CollapsibleSection
      id={sectionId}
      title={title}
      summary={paramsSummary(cfg.params)}
      help={hiddenSome ? `${help} Os que o modelo não aceita ficam ocultos.` : help}
      inherit={NUM_PARAMS.map((p) => `params.${p.key}`)}
      inheritClosed
    >
      {/* um card agrupado, uma linha por parâmetro: id (mono — é o nome do campo na API), (</>) e
          marca à esquerda; valor e switch à direita */}
      <div className="group-card">
        {NUM_PARAMS.filter((p) => visible(p.key)).map((p) => {
          const on = cfg.params[p.key] != null
          const conflict =
            on && conflicts.has(p.key)
              ? support?.omitted.find((o) => o.key === p.key)?.reason
              : undefined
          return (
            <OptionRow
              key={p.key}
              label={<span className="font-mono text-[13px]">{p.key}</span>}
              muted={!on}
              info={<ParamInfo name={p.key} openRouter={openRouter} />}
              inherit={[`params.${p.key}`]}
              status={
                conflict && (
                  <span data-testid={`param-conflict-${p.key}`}>Não enviado: {conflict}.</span>
                )
              }
              control={
                <>
                  <NumberInput
                    value={
                      on
                        ? (cfg.params[p.key] as number)
                        : ((mem[p.key] as number | undefined) ?? p.def)
                    }
                    disabled={!on}
                    step={p.step}
                    min={p.min}
                    max={p.max}
                    int={p.int}
                    label={p.key}
                    onCommit={(v) => setParam(p.key, v)}
                  />
                  <Switch
                    checked={on}
                    label={`Enviar ${p.key}`}
                    onChange={(v) =>
                      v
                        ? turnOn(p.key, (mem[p.key] as number | undefined) ?? p.def)
                        : setParam(p.key, undefined)
                    }
                  />
                </>
              }
            />
          )
        })}
      </div>
    </CollapsibleSection>
  )
}

export function RequestExtrasSection({
  cfg,
  patch,
  scope
}: CfgProps & { scope: string }): React.JSX.Element {
  const setParam = useSetParam(cfg, patch, scope)
  const kind = useProviderKind(cfg.providerId)
  const providerName = useStore((s) => s.providers.find((p) => p.id === cfg.providerId)?.name)
  const applies = acceptsRequestExtras(kind)
  const saved = cfg.params.extraBody
  return (
    <CollapsibleSection
      id="request"
      title="Request"
      summary={requestSummary(cfg, supportsCacheControl(kind), applies)}
      inherit={['cacheEnabled', 'params.extraBody']}
      inheritClosed
      // JSON salvo inválido (ex.: vindo de outro dispositivo): abre e marca o cabeçalho
      error={applies && saved && validateJson(saved) ? 'JSON inválido' : null}
    >
      {applies ? (
        <>
          <ToggleRow
            label="Token caching"
            help="Breakpoints cache_control · padrão: segue o provedor (ligado no OpenRouter e na Anthropic)"
            checked={cfg.cacheEnabled}
            onChange={(cacheEnabled) => patch({ cacheEnabled })}
            info={<CacheInfo />}
            inherit={['cacheEnabled']}
          />
          <div className="pt-2">
            <div className="mb-1.5 flex items-center gap-1.5 text-[13px] leading-[18px] font-medium text-muted">
              Body extra (JSON) <ExtraBodyInfo />
              <InheritMark units={['params.extraBody']} className="ml-auto" />
            </div>
            <ExtraBodyEditor
              key={scope}
              value={cfg.params.extraBody}
              onChange={(v) => setParam('extraBody', v)}
            />
          </div>
        </>
      ) : (
        // motores e assinatura ChatGPT: o request.ts omite os dois — não mostra controles que não
        // valem (nem valores herdados que divergem da persona por causa do provedor)
        <div data-testid="request-not-applicable">
          <Note>
            Não se aplica {isEngineKind(kind) ? 'ao' : 'à'}{' '}
            {providerName ?? (isEngineKind(kind) ? 'motor' : 'assinatura ChatGPT')}:{' '}
            {isEngineKind(kind)
              ? 'o motor roda pelo CLI, que cuida do próprio cache, e não há corpo de request para campos extras.'
              : 'o cache é automático e a rota da assinatura aceita só os campos dela.'}{' '}
            Token caching e body extra valem com um provedor por API (OpenRouter, Anthropic,
            OpenAI-compatible).
          </Note>
        </div>
      )}
    </CollapsibleSection>
  )
}

/**
 * Aba Modelo inteira (painel e editor de persona), tudo recolhido (com resumo): modelo + raciocínio,
 * system prompt, parâmetros e request.
 */
export function ModelEditor(
  props: CfgProps & {
    scope: string
    modelNote?: ReactNode
    requires?: readonly ChatCapability[]
  }
): React.JSX.Element {
  return (
    <>
      <ModelSection
        cfg={props.cfg}
        patch={props.patch}
        note={props.modelNote}
        requires={props.requires}
      >
        <ReasoningField {...props} />
      </ModelSection>
      <SystemPromptSection {...props} />
      <ParamsSection {...props} />
      <RequestExtrasSection {...props} />
    </>
  )
}

// ---------------- Chat ----------------

/** Confinar / sandbox / bloco de ambiente (o caminho da raiz fica com quem chama). */
export function RootOptions({
  cfg,
  patch,
  sessionId
}: CfgProps & { sessionId?: string }): React.JSX.Element {
  const caps = useStore((s) => s.capabilities)
  // chat que roda em outro dispositivo (1.28.0): o sandbox é o do HOST; o bloco de ambiente seria
  // montado aqui (raiz, SO, shell daqui) — a prévia some
  const { remote, env, phone } = useChatEnv()
  const hostSandbox = remote ? hostBwrap(env) : null
  const bwrap = remote ? !phone && hostSandbox !== false : caps.bwrap
  return (
    <>
      {remote && phone && (
        <Note>
          O host deste chat ({remote.hostName}) é um celular: lá não há pasta raiz, confinamento nem
          sandbox — estes ajustes valem quando o chat rodar num computador.
        </Note>
      )}
      <ToggleRow
        label="Confinar ferramentas à raiz"
        help="Tools de arquivo recusam caminhos fora dela"
        checked={cfg.confineToRoot !== false}
        onChange={(confineToRoot) => patch({ confineToRoot })}
        info={<ConfineInfo />}
        inherit={['confineToRoot']}
      />
      {bwrap ? (
        <ToggleRow
          label="Shell em sandbox"
          help="bubblewrap: só a raiz é gravável; rede liberada"
          checked={!!cfg.sandboxBash}
          onChange={(sandboxBash) => patch({ sandboxBash })}
          info={<SandboxInfo />}
          inherit={['sandboxBash']}
        />
      ) : (
        <OptionRow
          label="Shell em sandbox"
          muted
          info={
            remote ? (
              <Chip
                tip={
                  phone
                    ? `O host deste chat (${remote.hostName}) é um celular: sem shell nem sandbox.`
                    : `Sandbox do shell indisponível em ${remote.hostName}: instale o bubblewrap (bwrap) lá para isolar o terminal na raiz.`
                }
              >
                {phone ? 'celular' : `sem bwrap no ${remote.hostName}`}
              </Chip>
            ) : (
              <Chip tip="Sandbox do shell indisponível: instale o bubblewrap (bwrap) para isolar o terminal na raiz.">
                sem bwrap
              </Chip>
            )
          }
        />
      )}
      <ToggleRow
        label="Caminho dos anexos"
        help="Junto de cada anexo, o caminho de uma cópia para as tools"
        checked={cfg.attachmentPaths !== false}
        onChange={(attachmentPaths) => patch({ attachmentPaths })}
        info={<AttachmentPathsInfo />}
        inherit={['attachmentPaths']}
      />
      <ToggleRow
        label="Bloco de ambiente"
        help="Raiz, SO, shell e regras no system prompt"
        checked={cfg.envInPrompt}
        onChange={(envInPrompt) => patch({ envInPrompt })}
        inherit={['envInPrompt']}
        info={
          remote ? undefined : (
            <EnvInfo
              sessionId={sessionId}
              cwd={cfg.cwd}
              deps={`${cfg.confineToRoot}|${cfg.sandboxBash}`}
            />
          )
        }
      />
    </>
  )
}

export function SignatureSection({ cfg, patch }: CfgProps): React.JSX.Element {
  return (
    <CollapsibleSection
      id="signature"
      title="Assinatura do app"
      summary={signatureSummary(cfg.appSignature, cfg.appSignatureCustom)}
      inherit={['appSignature']}
      aside={<AppSignatureInfo id={cfg.appSignature} custom={cfg.appSignatureCustom} />}
    >
      <AppSignatureField
        value={cfg.appSignature}
        custom={cfg.appSignatureCustom}
        onChange={(p) => patch(p)}
      />
    </CollapsibleSection>
  )
}

/** Ajustes de contexto/compactação (sem o medidor nem o botão Compactar). */
export function ContextSettings({
  cfg,
  patch,
  knownWindow
}: CfgProps & { knownWindow?: number | null }): React.JSX.Element {
  const override = cfg.contextWindow != null && cfg.contextWindow > 0
  const prompt = cfg.compactPrompt ?? DEFAULT_COMPACT_PROMPT
  const pct = Math.round((cfg.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD) * 100)
  const autoPct =
    cfg.autoCompactThreshold != null ? Math.round(autoCompactThreshold(cfg) * 100) : undefined
  return (
    <>
      <ToggleRow
        label="Definir janela manualmente"
        help="Para endpoints que não informam o tamanho do contexto"
        checked={override}
        onChange={(v) => patch({ contextWindow: v ? (knownWindow ?? 128_000) : null })}
        inherit={['contextWindow']}
      />
      {override && (
        <OptionRow
          label="Janela (tokens)"
          control={
            <NumberInput
              value={cfg.contextWindow ?? undefined}
              disabled={false}
              step={1000}
              min={1}
              int
              wide
              label="Janela de contexto (tokens)"
              onCommit={(v) => v > 0 && patch({ contextWindow: v })}
            />
          }
        />
      )}
      <OptionRow
        label="Sugerir compactação em"
        inherit={['compactThreshold']}
        control={
          <>
            <NumberInput
              value={pct}
              disabled={false}
              step={1}
              min={10}
              max={100}
              int
              label="Limite para compactar (%)"
              onCommit={(v) =>
                v >= 10 && v <= 100 && patch({ compactThreshold: Math.round(v) / 100 })
              }
            />
            <span className="w-3 text-[13px] text-subtle">%</span>
          </>
        }
      />
      {/* limite próprio da automática (protocolo 1.21.0): vazio = o da sugestão */}
      <OptionRow
        label="Compactar automaticamente em"
        help={
          'A sessão principal compacta sozinha ao atingir este limite (com a chave ligada); os subagentes compactam sempre.\nVazio = o mesmo limite da sugestão.'
        }
        inherit={['autoCompactThreshold', 'autoCompact']}
        testId="auto-compact-row"
        control={
          <>
            {/* chave desligada: o campo esmaece como os outros números desabilitados (.42) */}
            <span className="flex items-center gap-2">
              <NumberInput
                value={autoPct}
                disabled={!cfg.autoCompact}
                step={1}
                min={10}
                max={100}
                int
                label="Limite da compactação automática (%)"
                placeholder={String(pct)}
                onCommit={(v) =>
                  v >= 10 && v <= 100 && patch({ autoCompactThreshold: Math.round(v) / 100 })
                }
                onClear={() => patch({ autoCompactThreshold: null })}
              />
              <span
                className={cn('w-3 text-[13px] text-subtle', !cfg.autoCompact && 'opacity-[.42]')}
              >
                %
              </span>
            </span>
            <Switch
              checked={cfg.autoCompact}
              onChange={(autoCompact) => patch({ autoCompact })}
              label="Compactar automaticamente"
            />
          </>
        }
      />
      <CollapsibleSection
        id="compact-prompt"
        level="sub"
        title="Prompt de compactação"
        inherit={['compactPrompt']}
        summary={
          cfg.compactPrompt != null
            ? { text: 'personalizado', changed: true }
            : { text: 'padrão', changed: false }
        }
        aside={
          <>
            <CompactPromptInfo prompt={prompt} />
            {cfg.compactPrompt != null && (
              <RestoreButton onClick={() => patch({ compactPrompt: null })} />
            )}
          </>
        }
      >
        <AutoTextarea
          value={prompt}
          aria-label="Prompt de compactação"
          onChange={(e) => patch({ compactPrompt: e.target.value })}
          minRows={5}
          maxRows={16}
          className="field font-mono text-[12.5px] leading-relaxed"
        />
      </CollapsibleSection>
    </>
  )
}

/** Janela / limite / compactação automática / prompt — recolhida (painel: aba Chat; personas). */
export function ContextSettingsSection({
  info = true,
  ...props
}: CfgProps & {
  knownWindow?: number | null
  /** (i) da janela de contexto no cabeçalho (o painel já o mostra na seção Contexto). */
  info?: boolean
}): React.JSX.Element {
  return (
    <CollapsibleSection
      id="compaction"
      section="contexto-janela"
      title="Janela e compactação"
      summary={compactionSummary(props.cfg)}
      inherit={[
        'contextWindow',
        'compactThreshold',
        'autoCompact',
        'autoCompactThreshold',
        'compactPrompt'
      ]}
      inheritClosed
      aside={info ? <ContextWindowInfo /> : undefined}
    >
      <ContextSettings {...props} />
    </CollapsibleSection>
  )
}

// ---------------- Tools ----------------

/** Memória e skills (ligadas nas seções delas): só o modo de envio (compacta/completa) e o <>. */
function OtherToolsGroup({
  cfg,
  patch,
  view
}: CfgProps & { view: ToolSearchModeView | null }): React.JSX.Element {
  // chat remoto: a definição `</>` seria a montada aqui — escondida
  const { remote } = useChatEnv()
  return (
    <div data-testid="tools-other-compact" className="pt-3">
      <ToolGroupTitle title="Memória e skills">
        <HelpTip label="Memória e skills">
          Vão quando a memória/as skills estão ligadas (seções próprias).
        </HelpTip>
      </ToolGroupTitle>
      <div className="group-card">
        {[...MEMORY_TOOL_NAMES, ...SKILL_TOOL_NAMES].map((t) => (
          <ToolRow
            key={t}
            tool={t}
            label={TOOL_LABELS[t]}
            info={
              remote ? undefined : (
                <ToolDefInfo name={t} nativeTools={cfg.nativeTools} cfg={cfg} view={view} />
              )
            }
            control={<ToolFullChip name={t} cfg={cfg} patch={patch} mode={view?.mode} />}
          />
        ))}
      </div>
    </div>
  )
}

/**
 * Modo de envio de "Enviar tools compactadas" (1.12.0): o modo efetivo deste chat + modelo (busca
 * nativa da Anthropic / do OpenRouter / versão local), o motivo quando não é nativo e, na versão
 * local, o aviso do protocolo (§4.3.6). Fica DENTRO do (?) — visível só a marca curta da versão local
 * (`ToolSearchLocalMark`).
 */
function ToolSearchModeHelp({
  view,
  fallbackCount
}: {
  view: ToolSearchModeView | null
  fallbackCount: number
}): React.JSX.Element {
  if (!view)
    return (
      <>
        {fallbackCount
          ? `${fallbackCount} das ligadas vão compactas`
          : 'Todas as ligadas vão completas'}
      </>
    )
  if (view.mode === 'off')
    return (
      <span data-testid="tool-search-mode" data-mode="off">
        Agora: todas as ligadas vão completas.
      </span>
    )
  const native = isNativeMode(view.mode)
  return (
    <span data-testid="tool-search-mode" data-mode={view.mode} className="block">
      <span className="block">
        <b className="font-medium text-fg">Agora — {view.label}</b>
        {': '}
        {toolSearchStatus(view.mode, native ? view.deferred.length : view.compacted.length)}
      </span>
      {!native && view.reason && (
        <span data-testid="tool-search-reason" className="mt-1 block">
          Motivo: {view.reason}.
        </span>
      )}
      {!native && (
        <span
          data-testid="tool-search-local-notice"
          className="mt-1.5 block rounded-md bg-warning/12 px-2 py-1 text-warning"
        >
          {TOOL_SEARCH_LOCAL_NOTICE}
        </span>
      )}
    </span>
  )
}

/** Marca visível curta quando a compactação usa a versão local (o detalhe fica no (?)). */
function ToolSearchLocalMark({
  view
}: {
  view: ToolSearchModeView | null
}): React.JSX.Element | null {
  if (!view || view.mode === 'off' || isNativeMode(view.mode)) return null
  return (
    <Chip
      testId="tool-search-local-mark"
      tone="warning"
      tip="Versão local do app — este endpoint não tem busca nativa (detalhes no ?)."
    >
      versão local
    </Chip>
  )
}

/**
 * "Enviar tools compactadas" (1.11.0; busca nativa 1.12.0) — na seção Ferramentas do painel antigo;
 * nas páginas, em Tools › Envio e limites.
 */
export function CompactToolsRow({
  cfg,
  patch,
  chatId
}: CfgProps & { chatId?: string }): React.JSX.Element {
  const view = useToolSearchMode(cfg, chatId)
  const { remote } = useChatEnv()
  const native = isNativeMode(view?.mode)
  const compact = compactToolsOn(cfg)
  const compactOn = TOOL_NAMES.filter(
    (t) => cfg.enabledTools.includes(t) && sendsCompact(t, cfg)
  ).length
  return (
    <ToggleRow
      testId="tools-compact-row"
      label="Enviar tools compactadas"
      help={
        <>
          <p>
            Economiza contexto. Onde o provedor tem busca nativa de ferramentas (Anthropic;
            OpenRouter pela Messages API), cada tool vai completa mas adiada e o modelo a encontra
            pela busca do provedor. Nos outros endpoints, a versão local do app: cada tool vai só
            com o nome e uma descrição curta e o modelo lê a definição completa com tool_search.
            Marque “completa”/“carregada” nas que devem ir inteiras desde o início.
          </p>
          {compact && (
            <p>
              <ToolSearchModeHelp view={view} fallbackCount={compactOn} />
            </p>
          )}
        </>
      }
      checked={compact}
      onChange={(toolsCompact) => patch({ toolsCompact })}
      info={
        <span className="inline-flex items-center gap-1.5">
          {/* chat remoto: a prévia `</>` seria a montada aqui — escondida */}
          {!remote && <CompactToolsInfo view={view} />}
          {compact && view && view.mode !== 'off' && !native && <ToolSearchLocalMark view={view} />}
        </span>
      }
      inherit={['toolsCompact']}
    />
  )
}

export function ToolsListSection({
  cfg,
  patch,
  chatId,
  compactRow = true
}: CfgProps & {
  chatId?: string
  /** Mostra "Enviar tools compactadas" no topo (páginas: fica em Envio e limites). */
  compactRow?: boolean
}): React.JSX.Element {
  // busca nativa (1.12.0): o modo efetivo deste chat + modelo, calculado no main
  const view = useToolSearchMode(cfg, chatId)
  const native = isNativeMode(view?.mode)
  // chat remoto (1.28.0): sem as prévias `</>` montadas aqui; host celular = valem as tools do
  // celular e as do computador não vão ao modelo
  const { remote, phone } = useChatEnv()
  // liga/desliga sem perder nada: as do celular e as desconhecidas ficam na lista (§4.3.6)
  const toggleTool = (t: string, on: boolean): void =>
    patch({ enabledTools: withTool(cfg.enabledTools, t, on) })
  const count = TOOL_NAMES.filter((t) => cfg.enabledTools.includes(t)).length
  const phoneOn = PHONE_TOOL_NAMES.filter((t) => cfg.enabledTools.includes(t as ToolName)).length
  const phoneOff = phoneOn < PHONE_TOOL_NAMES.length
  // tools compactadas (1.11.0): ligado por padrão; cada tool pode ir "completa"
  const compact = compactToolsOn(cfg)
  const fullCount = normalizeToolsFull(cfg.toolsFull).length
  // recolhida (como todas as seções do painel), o resumo mostra quantas estão ligadas
  return (
    <CollapsibleSection
      id="tools-list"
      title="Ferramentas"
      inherit={[
        ...APP_TOOL_NAMES.map((t) => `enabledTools.${t}`),
        'toolsCompact',
        ...COMPACTABLE_TOOL_NAMES.map((t) => `toolsFull.${t}`)
      ]}
      inheritClosed
      summary={{
        text: `${count}/${TOOL_NAMES.length} ligadas${phoneOff ? ` · celular ${phoneOn}/${PHONE_TOOL_NAMES.length}` : ''} · ${compact ? `${native ? 'busca nativa' : 'compactas'}${fullCount ? ` (${fullCount} ${native ? 'carregada' : 'completa'}${fullCount > 1 ? 's' : ''})` : ''}` : 'completas'}`,
        changed: count < TOOL_NAMES.length || phoneOff || !compact || fullCount > 0
      }}
    >
      {compactRow && (
        <div className="mb-3">
          <CompactToolsRow cfg={cfg} patch={patch} chatId={chatId} />
        </div>
      )}
      {remote && phone && (
        <div className="mb-3" data-testid="tools-host-phone">
          <Note>
            Este chat roda num celular ({remote.hostName}): as tools só do computador ficam como
            estão, mas não vão ao modelo lá; as só do celular, sim.
          </Note>
        </div>
      )}
      <div className="group-card">
        {TOOL_NAMES.map((t) => {
          const on = cfg.enabledTools.includes(t)
          const offHost = phone && toolDevice(t) === 'computer'
          return (
            <ToolRow
              key={t}
              tool={t}
              label={TOOL_LABELS[t]}
              muted={!on || offHost}
              {...(offHost
                ? { deviceOnly: 'computer' as const, labelTitle: DEVICE_ONLY_LABEL.computer }
                : {})}
              info={
                remote ? undefined : (
                  <ToolDefInfo name={t} nativeTools={cfg.nativeTools} cfg={cfg} view={view} />
                )
              }
              inherit={[`enabledTools.${t}`]}
              control={
                <>
                  {compact && on && (
                    <ToolFullChip name={t} cfg={cfg} patch={patch} mode={view?.mode} />
                  )}
                  <Switch checked={on} label={TOOL_LABELS[t]} onChange={(v) => toggleTool(t, v)} />
                </>
              }
            />
          )
        })}
      </div>
      {compact && <OtherToolsGroup cfg={cfg} patch={patch} view={view} />}
      <PhoneToolsGroup
        tools={cfg.enabledTools}
        onToggle={toggleTool}
        compact={compact ? { cfg, patch } : undefined}
        hostPhone={remote && phone ? remote.hostName : undefined}
      />
    </CollapsibleSection>
  )
}

export function ToolsPromptSection({ cfg, patch }: CfgProps): React.JSX.Element {
  // chat remoto (1.28.0): o texto padrão é gerado PELO HOST (definições e shell de lá) — aqui só a
  // nota; o personalizado continua editável
  const { remote } = useChatEnv()
  const hostDefault = !!remote && cfg.toolsPromptText == null
  const enabledDefs = TOOL_NAMES.filter((t) => cfg.enabledTools.includes(t)).map((t) =>
    currentToolDefinition(t)
  )
  // o texto gerado segue a compactação (1.11.0): compactas com a descrição curta + tool_search
  const toolsText =
    cfg.toolsPromptText ??
    defaultToolsPrompt(planTools(enabledDefs, cfg).definitions, cfg.nativeTools)
  return (
    <CollapsibleSection
      id="tools-sending"
      title="Envio das tools"
      summary={toolsSendingSummary(cfg)}
      inherit={['nativeTools', 'toolsInPrompt', 'toolsPromptText']}
      inheritClosed
    >
      <ToggleRow
        label="Enviar tools nativas"
        help="Campo tools da request"
        checked={cfg.nativeTools}
        onChange={(nativeTools) => patch({ nativeTools })}
        info={<NativeToolsInfo />}
        inherit={['nativeTools']}
      />
      <ToggleRow
        label="Texto das tools no system prompt"
        help="Anexado ao final do system prompt"
        checked={cfg.toolsInPrompt}
        onChange={(toolsInPrompt) => patch({ toolsInPrompt })}
        info={hostDefault ? undefined : <ToolsInPromptInfo text={toolsText} />}
        inherit={['toolsInPrompt']}
      />
      {cfg.toolsInPrompt && (
        <div className="animate-fade-in pt-2">
          <div className="mb-1.5 flex min-h-7 items-center gap-1.5">
            {cfg.toolsPromptText == null ? (
              <Chip tip="Gerado das tools habilitadas">texto padrão</Chip>
            ) : (
              <Chip tone="accent">personalizado</Chip>
            )}
            <InheritMark units={['toolsPromptText']} />
            {cfg.toolsPromptText != null && (
              <span className="ml-auto">
                <RestoreButton onClick={() => patch({ toolsPromptText: null })} />
              </span>
            )}
          </div>
          {hostDefault ? (
            <p data-testid="tools-text-host" className="px-0.5 text-[12.5px] leading-5 text-subtle">
              Texto padrão gerado pelo host ({remote?.hostName}) com as tools ligadas — as
              definições e o shell são os de lá.
            </p>
          ) : (
            <AutoTextarea
              value={toolsText}
              aria-label="Texto das tools"
              onChange={(e) => patch({ toolsPromptText: e.target.value })}
              minRows={4}
              maxRows={14}
              className="field font-mono text-[12.5px] leading-relaxed"
            />
          )}
        </div>
      )}
    </CollapsibleSection>
  )
}

/** Aba Tools → Subagentes: memória liberada para subagentes? (link para a seção de memória). */
function SubagentMemoryLine({
  cfg,
  chatScope,
  onOpenMemory
}: {
  cfg: ChatConfig
  chatScope?: boolean
  onOpenMemory?: () => void
}): React.JSX.Element {
  const cols = useMemoryCollections()
  const focusConfig = useConfigFocus()
  const mem = memoryConfigOf(cfg)
  const active = memoryWillSend(mem, cols)
  const on = mem.subagents && active
  const open = onOpenMemory ?? (() => focusConfig('memoria-subagentes'))
  // linha do card agrupado (como as opções): tile + estado; o atalho é um Button ghost à direita
  return (
    <div data-testid="subagent-memory" data-on={on || undefined} className="group-card">
      <div className="settings-row flex-row! items-center gap-3">
        <span className={cn('icon-tile', on && 'text-accent-strong')}>
          <BrainCircuit />
        </span>
        <span className="min-w-0 flex-1 text-[14px] leading-5 text-fg">
          Memória para subagentes:{' '}
          <span className={on ? 'text-fg' : 'text-subtle'}>
            {mem.subagents ? 'ligada' : 'desligada'}
          </span>
          {mem.subagents && !active && (
            <span className="text-[13px] text-warning">
              {' '}
              · memória desligada {chatScope ? 'neste chat' : 'nesta persona'}
            </span>
          )}
          {on && <span className="text-[13px] text-subtle"> · só busca/leitura</span>}
        </span>
        <Button
          size="sm"
          variant="ghost"
          onClick={open}
          className="flex-row-reverse"
          icon={<ArrowUpRight className="size-3.5" />}
        >
          Memória
        </Button>
      </div>
    </div>
  )
}

export function SubagentSection({
  cfg,
  patch,
  chatScope,
  onOpenMemory
}: CfgProps & { chatScope?: boolean; onOpenMemory?: () => void }): React.JSX.Element {
  const cols = useMemoryCollections()
  const mem = memoryConfigOf(cfg)
  const sc = skillsConfigOf(cfg)
  return (
    <CollapsibleSection
      id="subagents"
      title="Subagentes"
      inherit={['subagentSystemPrompt']}
      summary={subagentsSummary(
        cfg,
        mem.subagents && memoryWillSend(mem, cols),
        sc.enabled && sc.subagents
      )}
      aside={<SystemPromptInfo subagent side="left" />}
    >
      <SubagentMemoryLine cfg={cfg} chatScope={chatScope} onOpenMemory={onOpenMemory} />
      <SubagentSkillsLine cfg={cfg} chatScope={chatScope} />
      <AutoTextarea
        value={cfg.subagentSystemPrompt}
        aria-label="System prompt dos subagentes"
        onChange={(e) => patch({ subagentSystemPrompt: e.target.value })}
        minRows={4}
        maxRows={14}
        className="field text-[12.5px] leading-relaxed"
      />
    </CollapsibleSection>
  )
}

export function LimitsSection({ cfg, patch }: CfgProps): React.JSX.Element {
  const max = clampToolOutput(cfg.maxToolOutputChars)
  return (
    <CollapsibleSection
      id="limits"
      title="Limites"
      summary={limitsSummary(cfg)}
      inherit={['maxToolOutputChars']}
      aside={<MaxOutputInfo />}
    >
      <OptionRow
        label="Saída máx. por ferramenta"
        info={
          <Chip tip="Caracteres; o equivalente aproximado em tokens por resultado de tool.">
            ≈ {formatTokens(approxTokens(max))} tokens
          </Chip>
        }
        control={
          <NumberInput
            value={cfg.maxToolOutputChars ?? LIMITS.maxToolOutputChars}
            disabled={false}
            step={1000}
            min={LIMITS.minToolOutputChars}
            max={LIMITS.maxToolOutputCharsCap}
            int
            wide
            label="Saída máxima por ferramenta (caracteres)"
            onCommit={(v) =>
              v >= LIMITS.minToolOutputChars && patch({ maxToolOutputChars: clampToolOutput(v) })
            }
          />
        }
      />
      <SpillField max={max} />
    </CollapsibleSection>
  )
}

/**
 * Limite para salvar saídas grandes em arquivo — setting GLOBAL (`toolOutputSpillChars`, sincroniza
 * entre os dispositivos desde o protocolo 1.4.0), não um campo do ChatConfig.
 */
function SpillField({ max }: { max: number }): React.JSX.Element {
  const run = useStore((s) => s.run)
  const [value, setValue] = useState<number | undefined>(undefined)
  useEffect(() => {
    let alive = true
    void api.settings.get(TOOL_SPILL_SETTING).then((v) => alive && setValue(clampSpillChars(v)))
    return () => {
      alive = false
    }
  }, [])
  const effective = Math.min(value ?? LIMITS.spillThresholdChars, max)
  return (
    <OptionRow
      label="Salvar em arquivo acima de"
      help={
        <>
          Acima disso (em caracteres) o modelo recebe um trecho e o caminho do arquivo com a saída
          completa. Vale para todos os chats.
        </>
      }
      info={
        <span className="inline-flex items-center gap-1">
          <Chip tip="Setting global: vale para todos os chats.">global</Chip>
          {effective < (value ?? LIMITS.spillThresholdChars) && (
            <Chip tone="warning" tip="Limitado pela saída máx. por ferramenta deste chat.">
              aqui {effective.toLocaleString('pt-BR')}
            </Chip>
          )}
        </span>
      }
      control={
        <NumberInput
          value={value ?? LIMITS.spillThresholdChars}
          disabled={value === undefined}
          step={1000}
          min={LIMITS.spillThresholdMin}
          max={LIMITS.spillThresholdMax}
          int
          wide
          label="Salvar saídas em arquivo acima de (caracteres)"
          onCommit={(v) => {
            const c = clampSpillChars(v)
            setValue(c)
            void run(() => api.settings.set(TOOL_SPILL_SETTING, c))
          }}
        />
      }
    />
  )
}

/**
 * Aba Tools inteira (painel e editor de persona), da mais usada para a menos, tudo recolhido (com
 * resumo): ferramentas, aprovações, skills, conectores, Smart-Approve, subagentes, envio das tools
 * e limites.
 */
export function ToolsEditor({
  chatScope,
  chatId,
  onOpenMemory,
  ...props
}: CfgProps & {
  /** Painel do chat (textos "neste chat" × "nesta persona"). */
  chatScope?: boolean
  /** Painel do chat: id do chat (contexto capturado do Smart-Approve). */
  chatId?: string
  /** Link "Memória" da seção de subagentes (editor de persona: troca de aba). */
  onOpenMemory?: () => void
}): React.JSX.Element {
  return (
    <>
      <ToolsListSection {...props} chatId={chatId} />
      <ChatApprovalSection {...props} chatScope={chatScope} />
      <SkillsSection {...props} chatScope={chatScope} />
      <McpSection {...props} chatScope={chatScope} chatId={chatId} />
      <SmartApproveSection {...props} chatId={chatId} />
      <SubagentSection {...props} chatScope={chatScope} onOpenMemory={onOpenMemory} />
      <ToolsPromptSection {...props} />
      <LimitsSection {...props} />
    </>
  )
}
