// Ambiente do HOST visto de um controle remoto (protocolo 1.28.0, docs/SYNC_PROTOCOL.md §8.6
// "Ambiente do host"): num chat que roda em OUTRO dispositivo, o que depende da máquina — provedores
// utilizáveis, modelos e as informações deles, raiz e home, shell, sandbox, skills, conectores, cota,
// modo de envio das tools — vem do host, nunca do aparelho que está mostrando o chat.
// Puro e compartilhado: o host (main) monta as respostas; o controle remoto (main do desktop e app do
// celular) valida o que chega com os `parse*` antes de entregar à tela. Comandos: `host.env`,
// `models.list`, `fs.dirs`, `chat.root` (sem janela, só com o host online).
import { REMOTE_FS_LIMITS, type RemoteFsFailure } from './remoteFs'
import { isDeviceLoginKind, isProviderKind, type ProviderKind } from './providerKinds'
import type { ShellFlavor, ShellKind } from './shellInfo'
import type { ModelInfo, ModelReasoningInfo, ReasoningEffort } from './types'

export const HOST_ENV_KINDS = ['host.env', 'models.list', 'fs.dirs', 'chat.root'] as const
export type HostEnvCommandKind = (typeof HOST_ENV_KINDS)[number]

export const HOST_ENV_LIMITS = {
  /** Teto do JSON da lista de modelos (`MODELS_LIST_MAX_JSON_BYTES`, §17.1): o host corta o fim. */
  modelsMaxJsonBytes: 600 * 1024,
  /** Entradas por `fs.dirs` e orçamento do JSON (os mesmos do `fs.list`). */
  dirsMaxEntries: REMOTE_FS_LIMITS.listMaxEntries,
  dirsMaxJsonBytes: REMOTE_FS_LIMITS.listMaxJsonBytes,
  /** Espera do controle remoto por resposta (o servidor desiste em 30 s). */
  timeoutMs: REMOTE_FS_LIMITS.timeoutMs,
  /** Tetos de texto ao validar o que chega (o host corta antes de mandar). */
  textMax: 300,
  pathMax: 4096,
  listMax: 2000
} as const

export type HostClient = 'desktop' | 'mobile'
export type HostPlatform = 'linux' | 'windows' | 'macos' | 'android' | 'ios'
export type HostMcpState = 'ready' | 'not_activated' | 'needs_login' | 'error'
/** 'off' = tools completas, sem compactar (ou sem tools). */
export type HostToolSearchMode = 'native-anthropic' | 'native-openrouter' | 'local' | 'off'

export interface HostEnvProvider {
  id: string
  /** O host consegue usar o provedor agora (CLI instalado e logado, login do ChatGPT, URL válida). */
  available: boolean
  /** Por que não (pt-BR) — só com `available: false`. */
  reason?: string
}

export interface HostEnvSkill {
  name: string
  description: string
  /** Rótulo do local onde o host achou a skill (ex.: "projeto", "usuário", o nome da pasta). */
  origin: string
  /** Ativa neste chat (as desligadas em `skills.disabled` vêm com false). */
  enabled: boolean
}

export interface HostEnvQuota {
  kind: 'claude-code' | 'antigravity' | 'chatgpt'
  providerId?: string
  windows: { id: string; label: string; usedPercent: number; resetsAt?: number }[]
  at: number
}

/** Resposta do `host.env` (sem `sv`/`status`). */
export interface HostEnv {
  device: {
    client: HostClient
    platform: HostPlatform
    /** Ex.: "Windows 10.0.26200 (x64)". */
    os: string
    appVersion: string
    protocol: string
  }
  /** Home do usuário no host (mostrar "~/…"). */
  home: string
  /** Raiz e confinamento EFETIVOS do chat no host; null = sem raiz (host celular). */
  root: { cwd: string; confine: boolean } | null
  /** null = nenhum shell no host. */
  shell: { name: ShellKind; version?: string; os?: string; flavor?: ShellFlavor } | null
  bwrap: boolean
  providers: HostEnvProvider[]
  skills: HostEnvSkill[]
  mcp: { id: string; state: HostMcpState; error?: string }[]
  quota: HostEnvQuota[]
  toolSearch: { mode: HostToolSearchMode; reason?: string } | null
  contextWindow: number | null
  /**
   * Só no controle remoto: `host` = resposta do host; `inferred` = deduzido pela plataforma (host
   * celular, host ou servidor < 1.28.0) — só `device.client/platform` e `providers` são confiáveis.
   */
  source: 'host' | 'inferred'
}

/** Resposta do `models.list` (sem `sv`/`status`). */
export interface HostModelsList {
  providerId: string
  fetchedAt: number
  truncated: boolean
  models: ModelInfo[]
}

/** Resposta do `fs.dirs` (sem `sv`/`status`). */
export interface HostDirs {
  dir: string
  parent: string | null
  home: string
  truncated: boolean
  entries: { name: string; hidden?: true }[]
}

export type HostEnvRejectCode = 'missing' | 'unavailable' | 'denied' | 'invalid'
/**
 * Falha do lado do controle remoto (mesmo formato das de arquivos). `unsupported` = host/servidor
 * antigo; `code` = o código da recusa do host (§8.6); `by: 'server'` = quem não conhece o comando é o
 * servidor (o aviso fala em atualizar o servidor, não o app do host).
 */
export type HostEnvFailure = RemoteFsFailure & { code?: HostEnvRejectCode; by?: 'server' }

export type HostResult<T> = ({ ok: true } & T) | HostEnvFailure

// ---------------- validação (controle remoto) ----------------

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown, max: number = HOST_ENV_LIMITS.textMax): string | undefined =>
  typeof v === 'string' ? v.slice(0, max) : undefined
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined
const posInt = (v: unknown): number | undefined => {
  const n = num(v)
  return n !== undefined && n > 0 ? Math.floor(n) : undefined
}
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v.slice(0, HOST_ENV_LIMITS.listMax) : [])

const PLATFORMS: readonly HostPlatform[] = ['linux', 'windows', 'macos', 'android', 'ios']
const MCP_STATES: readonly HostMcpState[] = ['ready', 'not_activated', 'needs_login', 'error']
const TOOL_SEARCH: readonly HostToolSearchMode[] = [
  'native-anthropic',
  'native-openrouter',
  'local',
  'off'
]
const SHELLS: readonly ShellKind[] = ['zsh', 'bash', 'pwsh']
const FLAVORS: readonly ShellFlavor[] = ['git-bash', 'windows-powershell']
const EFFORTS: readonly ReasoningEffort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max'
]

export const isMobilePlatform = (p: unknown): boolean => p === 'android' || p === 'ios'

/** `host.env` recebido → HostEnv (campos inválidos caem no padrão; sem `device` válido → null). */
export function parseHostEnv(v: unknown): HostEnv | null {
  if (!isObj(v) || !isObj(v.device)) return null
  const d = v.device
  const platform = PLATFORMS.find((p) => p === d.platform)
  if (!platform) return null
  const client: HostClient = d.client === 'mobile' ? 'mobile' : 'desktop'
  const root =
    isObj(v.root) && typeof v.root.cwd === 'string' && v.root.cwd
      ? { cwd: v.root.cwd.slice(0, HOST_ENV_LIMITS.pathMax), confine: v.root.confine !== false }
      : null
  let shell: HostEnv['shell'] = null
  const s = v.shell
  if (isObj(s)) {
    const name = SHELLS.find((x) => x === s.name)
    if (name) {
      shell = { name }
      const version = str(s.version, 40)
      const os = str(s.os, 40)
      const flavor = FLAVORS.find((f) => f === s.flavor)
      if (version) shell.version = version
      if (os) shell.os = os
      if (flavor) shell.flavor = flavor
    }
  }
  const providers: HostEnvProvider[] = []
  for (const p of arr(v.providers)) {
    if (!isObj(p) || typeof p.id !== 'string' || !p.id) continue
    const item: HostEnvProvider = { id: p.id.slice(0, 128), available: p.available === true }
    const reason = str(p.reason)
    if (!item.available && reason) item.reason = reason
    providers.push(item)
  }
  const skills: HostEnvSkill[] = []
  for (const s of arr(v.skills)) {
    if (!isObj(s) || typeof s.name !== 'string' || !s.name) continue
    skills.push({
      name: s.name.slice(0, 128),
      description: str(s.description, 1024) ?? '',
      origin: str(s.origin, 120) ?? '',
      enabled: s.enabled !== false
    })
  }
  const mcp: HostEnv['mcp'] = []
  for (const m of arr(v.mcp)) {
    if (!isObj(m) || typeof m.id !== 'string' || !m.id) continue
    const state = MCP_STATES.find((s) => s === m.state)
    if (!state) continue
    const error = str(m.error)
    mcp.push({ id: m.id.slice(0, 128), state, ...(error ? { error } : {}) })
  }
  const quota: HostEnvQuota[] = []
  for (const q of arr(v.quota)) {
    if (!isObj(q) || !isDeviceLoginKind(q.kind)) continue
    const windows: HostEnvQuota['windows'] = []
    for (const w of arr(q.windows)) {
      if (!isObj(w) || typeof w.id !== 'string') continue
      const used = num(w.usedPercent)
      if (used === undefined) continue
      const resetsAt = num(w.resetsAt)
      windows.push({
        id: w.id.slice(0, 64),
        label: str(w.label, 80) ?? w.id.slice(0, 64),
        usedPercent: Math.max(0, Math.min(100, used)),
        ...(resetsAt !== undefined ? { resetsAt } : {})
      })
    }
    const providerId = str(q.providerId, 128)
    quota.push({ kind: q.kind, ...(providerId ? { providerId } : {}), windows, at: num(q.at) ?? 0 })
  }
  let toolSearch: HostEnv['toolSearch'] = null
  const ts = v.toolSearch
  if (isObj(ts)) {
    const mode = TOOL_SEARCH.find((m) => m === ts.mode)
    const reason = str(ts.reason)
    if (mode) toolSearch = { mode, ...(reason ? { reason } : {}) }
  }
  return {
    device: {
      client,
      platform,
      os: str(d.os, 120) ?? '',
      appVersion: str(d.appVersion, 40) ?? '',
      protocol: str(d.protocol, 20) ?? ''
    },
    home: str(v.home, HOST_ENV_LIMITS.pathMax) ?? '',
    root,
    shell,
    bwrap: v.bwrap === true,
    providers,
    skills,
    mcp,
    quota,
    toolSearch,
    contextWindow: posInt(v.contextWindow) ?? null,
    source: 'host'
  }
}

/** Uma ModelInfo vinda do host (só os campos conhecidos, com tipo certo). */
export function parseModelInfo(v: unknown): ModelInfo | null {
  if (!isObj(v) || typeof v.id !== 'string' || !v.id) return null
  const m: ModelInfo = { id: v.id.slice(0, 200) }
  const name = str(v.name, 200)
  if (name) m.name = name
  const ctx = posInt(v.contextLength)
  if (ctx) m.contextLength = ctx
  const out = posInt(v.maxOutputTokens)
  if (out) m.maxOutputTokens = out
  const pp = num(v.promptPrice)
  if (pp !== undefined) m.promptPrice = pp
  const cp = num(v.completionPrice)
  if (cp !== undefined) m.completionPrice = cp
  if (typeof v.supportsTools === 'boolean') m.supportsTools = v.supportsTools
  const strList = (x: unknown): string[] | undefined =>
    Array.isArray(x)
      ? x.filter((s): s is string => typeof s === 'string').map((s) => s.slice(0, 64))
      : undefined
  const mod = strList(v.inputModalities)
  if (mod) m.inputModalities = mod
  const sp = strList(v.supportedParams)
  if (sp) m.supportedParams = sp
  const ep = strList(v.endpoints)
  if (ep) m.endpoints = ep
  if (isObj(v.reasoning)) {
    const r = v.reasoning
    const ri: ModelReasoningInfo = {}
    if (r.efforts === null) ri.efforts = null
    else if (Array.isArray(r.efforts))
      ri.efforts = EFFORTS.filter((e) => (r.efforts as unknown[]).includes(e))
    const de = EFFORTS.find((e) => e === r.defaultEffort)
    if (de) ri.defaultEffort = de
    if (typeof r.mandatory === 'boolean') ri.mandatory = r.mandatory
    if (typeof r.effortSupported === 'boolean') ri.effortSupported = r.effortSupported
    if (typeof r.defaultEnabled === 'boolean') ri.defaultEnabled = r.defaultEnabled
    m.reasoning = ri
  }
  return m
}

export function parseModelsList(v: unknown): HostModelsList | null {
  if (!isObj(v) || typeof v.providerId !== 'string' || !Array.isArray(v.models)) return null
  const models: ModelInfo[] = []
  for (const x of v.models) {
    const m = parseModelInfo(x)
    if (m) models.push(m)
  }
  return {
    providerId: v.providerId,
    fetchedAt: num(v.fetchedAt) ?? 0,
    truncated: v.truncated === true,
    models
  }
}

export function parseHostDirs(v: unknown): HostDirs | null {
  if (!isObj(v) || typeof v.dir !== 'string' || !v.dir || !Array.isArray(v.entries)) return null
  const entries: HostDirs['entries'] = []
  for (const e of v.entries.slice(0, HOST_ENV_LIMITS.dirsMaxEntries)) {
    if (!isObj(e) || typeof e.name !== 'string' || !e.name || /[\\/]/.test(e.name)) continue
    entries.push({ name: e.name.slice(0, 255), ...(e.hidden === true ? { hidden: true } : {}) })
  }
  return {
    dir: v.dir.slice(0, HOST_ENV_LIMITS.pathMax),
    parent:
      typeof v.parent === 'string' && v.parent ? v.parent.slice(0, HOST_ENV_LIMITS.pathMax) : null,
    home: str(v.home, HOST_ENV_LIMITS.pathMax) ?? '',
    truncated: v.truncated === true,
    entries
  }
}

export function parseChatRoot(v: unknown): { cwd: string } | null {
  return isObj(v) && typeof v.cwd === 'string' && v.cwd
    ? { cwd: v.cwd.slice(0, HOST_ENV_LIMITS.pathMax) }
    : null
}

// ---------------- host: caber no teto ----------------

/**
 * Lista de modelos que cabe no teto do JSON (`MODELS_LIST_MAX_JSON_BYTES`): mantém a ordem e corta o
 * fim. `bytes` = tamanho em UTF-8 do JSON de cada item (injetável nos testes).
 */
export function fitModelsList(
  models: readonly ModelInfo[],
  maxBytes: number = HOST_ENV_LIMITS.modelsMaxJsonBytes,
  bytes: (s: string) => number = (s) => new TextEncoder().encode(s).length
): { models: ModelInfo[]; truncated: boolean } {
  const out: ModelInfo[] = []
  let used = 200 // envelope do objeto (providerId, fetchedAt, chaves)
  for (const m of models) {
    const n = bytes(JSON.stringify(m)) + 1
    if (used + n > maxBytes) return { models: out, truncated: true }
    out.push(m)
    used += n
  }
  return { models: out, truncated: false }
}

// ---------------- dedução (host celular, host ou servidor < 1.28.0) ----------------

/**
 * Ambiente deduzido pela plataforma do host, quando ele não responde ao `host.env`: host celular (que
 * recusa comandos remotos) ou host/servidor < 1.28.0. Provedores: num celular, as assinaturas com
 * login no computador não rodam (§4.3.1); num computador antigo, não se sabe — vão como disponíveis
 * (as listas de API o controle remoto busca ele mesmo; as dos motores ficam sem lista).
 */
export function inferHostEnv(
  platform: string | null | undefined,
  providers: readonly { id: string; kind?: ProviderKind | string | null }[]
): HostEnv {
  const p = PLATFORMS.find((x) => x === platform) ?? 'linux'
  const mobile = isMobilePlatform(p)
  return {
    device: {
      client: mobile ? 'mobile' : 'desktop',
      platform: p,
      os: '',
      appVersion: '',
      protocol: ''
    },
    home: '',
    root: null,
    shell: null,
    bwrap: false,
    providers: providers.map((pr) => {
      const k = isProviderKind(pr.kind) ? pr.kind : null
      return mobile && k && isDeviceLoginKind(k)
        ? {
            id: pr.id,
            available: false,
            reason: 'Roda só no computador (o host deste chat é um celular).'
          }
        : { id: pr.id, available: true }
    }),
    skills: [],
    mcp: [],
    quota: [],
    toolSearch: null,
    contextWindow: null,
    source: 'inferred'
  }
}

/**
 * O controle remoto pode buscar ele mesmo a lista deste provedor? Só APIs (a lista é a mesma em
 * qualquer aparelho); motores e ChatGPT dependem do CLI/login do host.
 */
export const listableHere = (kind: ProviderKind): boolean => !isDeviceLoginKind(kind)

// ---------------- acréscimos (desktop, 1.28.0) ----------------

/** Resultados dos quatro comandos no controle remoto (main → tela). */
export type HostEnvResult = HostResult<HostEnv>
export type HostModelsResult = HostResult<HostModelsList>
export type HostDirsResult = HostResult<HostDirs>
export type HostRootResult = HostResult<{ cwd: string }>

/** `process.platform` (Node) → plataforma do protocolo (`device.platform`). */
export function hostPlatformOf(nodePlatform: string): HostPlatform {
  return nodePlatform === 'win32'
    ? 'windows'
    : nodePlatform === 'darwin'
      ? 'macos'
      : nodePlatform === 'android'
        ? 'android'
        : nodePlatform === 'ios'
          ? 'ios'
          : 'linux'
}

/** O ambiente foi deduzido de um host computador antigo (< 1.28.0) — não de um celular. */
export const isOutdatedHostEnv = (e: Pick<HostEnv, 'source' | 'device'> | null): boolean =>
  !!e && e.source === 'inferred' && e.device.client === 'desktop'
