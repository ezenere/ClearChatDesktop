// Ambiente do HOST na tela de um chat remoto (protocolo 1.28.0, docs/SYNC_PROTOCOL.md §8.6 "Ambiente
// do host"): regras puras do controle remoto — quando o chat é remoto (só ao vivo de outro
// dispositivo, ou online com host em outro aparelho), as chaves do cache em memória (por host e chat;
// por host e provedor), como uma resposta nova (ou uma falha) atualiza o que a tela mostra, os
// provedores do seletor de modelo com os indisponíveis no host, conectores e cota do host, a nota do
// topo das configurações. Sem React nem store — testado em e2e/hostEnvUi.test.ts.
import {
  isMobilePlatform,
  isOutdatedHostEnv,
  type HostEnv,
  type HostEnvFailure,
  type HostResult,
  type HostModelsList
} from '@shared/hostEnv'
import type { McpServerView, McpStatus } from '@shared/mcp'
import { isChatProvider } from '@shared/providerKinds'
import { compactToolsOn, sendsCompact } from '@shared/compactTools'
import { TOOL_SEARCH_MODE_LABEL, type ToolSearchModeView } from '@shared/toolSearch'
import { TOOL_NAMES } from '@shared/tools'
import type { ChatHostInfo } from '@shared/sync'
import type { Chat, ChatConfig, EngineQuota, ModelInfo, Provider } from '@shared/types'
import type { PickerModels, PickerProvider } from './modelPicker'

/** Um chat que roda em OUTRO dispositivo (o que depende da máquina vem de lá). */
export interface RemoteChat {
  chatId: string
  hostId: string
  hostName: string
  /** `linux`/`windows`/`macos`/`android`/`ios`; '' = desconhecida. */
  platform: string
  /** `live` = só ao vivo de outro dispositivo (§23); `online` = host em outro aparelho (§8). */
  kind: 'live' | 'online'
  /** Host fora agora (tolerância / offline / reconectando): os comandos não vão. */
  offline: boolean
}

/**
 * O chat é remoto? Os dois tipos viram "chat remoto": só ao vivo de outro dispositivo
 * (`chat.liveViewer`) e online com host em outro aparelho (`remote` / `host-offline`). Chat deste
 * computador (ou sem sync) → null — e a tela fica exatamente como antes.
 */
export function remoteChatOf(
  chat: Pick<Chat, 'id' | 'liveViewer'> | null | undefined,
  info: ChatHostInfo | null | undefined
): RemoteChat | null {
  if (!chat) return null
  if (chat.liveViewer)
    return {
      chatId: chat.id,
      hostId: chat.liveViewer.hostDeviceId,
      hostName: chat.liveViewer.hostName,
      platform: info?.host?.platform ?? '',
      kind: 'live',
      offline: info?.mode !== 'remote'
    }
  if (!info || (info.mode !== 'remote' && info.mode !== 'host-offline')) return null
  if (!info.host || info.host.self) return null
  return {
    chatId: chat.id,
    hostId: info.host.deviceId,
    hostName: info.host.name,
    platform: info.host.platform ?? '',
    kind: 'online',
    offline: info.mode !== 'remote'
  }
}

/** Chave do ambiente no cache (só memória): por host e chat. */
export const hostEnvKey = (r: Pick<RemoteChat, 'hostId' | 'chatId'>): string =>
  `${r.hostId}|${r.chatId}`
/** Chave da lista de modelos no cache: por host e provedor. */
export const hostModelsKey = (r: Pick<RemoteChat, 'hostId'>, providerId: string): string =>
  `${r.hostId}|${providerId}`

/** O que a tela tem do ambiente de um host (cache desta execução do app, nunca em disco). */
export interface HostEnvEntry {
  status: 'loading' | 'ok' | 'error'
  /** A última resposta desta execução (sobrevive a uma falha — host offline). */
  env: HostEnv | null
  failure?: HostEnvFailure
  /** Quando `env` chegou (ms). */
  at?: number
}

export const loadingEnvEntry = (prev: HostEnvEntry | undefined): HostEnvEntry => ({
  status: 'loading',
  env: prev?.env ?? null,
  ...(prev?.at ? { at: prev.at } : {})
})

/** Resposta (ou falha) nova → entrada. Falha mantém a última resposta desta execução. */
export function nextEnvEntry(
  prev: HostEnvEntry | undefined,
  r: HostResult<HostEnv>,
  now: number
): HostEnvEntry {
  if (r.ok) return { status: 'ok', env: withoutOk(r), at: now }
  return {
    status: 'error',
    env: prev?.env ?? null,
    failure: r,
    ...(prev?.at ? { at: prev.at } : {})
  }
}

/** O resultado de um comando sem o `ok` (o que fica no cache / na tela). */
export function withoutOk<T extends object>(r: { ok: true } & T): T {
  const out: Record<string, unknown> = { ...r }
  delete out.ok
  return out as T
}

const byName = (a: ModelInfo, b: ModelInfo): number =>
  (a.name ?? a.id).localeCompare(b.name ?? b.id)

/**
 * Lista nova de um provedor do host → entrada do seletor. Falha com uma lista desta execução →
 * continua mostrando a lista (host offline); sem ela → erro (o seletor fica com o valor atual e o
 * "ID livre").
 */
export function nextModelsEntry(
  prev: PickerModels | undefined,
  r: HostResult<HostModelsList>
): PickerModels {
  if (r.ok) return { status: 'ok', list: [...r.models].sort(byName) }
  if (prev?.list.length) return { status: 'ok', list: prev.list }
  return { status: 'error', list: [], error: r.message }
}

/** O host é um celular (pela resposta ou pela plataforma do estado do chat). */
export const hostIsPhone = (
  r: Pick<RemoteChat, 'platform'> | null,
  env: Pick<HostEnv, 'device'> | null
): boolean => env?.device.client === 'mobile' || isMobilePlatform(r?.platform)

/**
 * Provedores do seletor de modelo num chat remoto: os de chat cadastrados, os que o host não
 * consegue usar com o motivo (desabilitados). Sem resposta do host → todos (o valor atual e o "ID
 * livre" continuam).
 */
export function hostPickerProviders(
  providers: readonly Provider[],
  env: HostEnv | null,
  hostName: string
): PickerProvider[] {
  const chat = providers.filter(isChatProvider)
  if (!env) return chat.map((p) => ({ id: p.id, name: p.name }))
  const by = new Map(env.providers.map((x) => [x.id, x]))
  return chat.map((p) => {
    const h = by.get(p.id)
    if (h && !h.available)
      return { id: p.id, name: p.name, unavailable: h.reason || `Indisponível no ${hostName}.` }
    if (!h && env.source === 'host')
      return {
        id: p.id,
        name: p.name,
        unavailable: `Este provedor ainda não chegou ao ${hostName} (sincronização pendente).`
      }
    return { id: p.id, name: p.name }
  })
}

/** Cota de assinatura do HOST para um provedor (null = o host não tem leitura). */
export function hostQuotaOf(
  env: HostEnv | null,
  kind: EngineQuota['kind'],
  providerId?: string
): EngineQuota | null {
  const q = env?.quota.find(
    (x) => x.kind === kind && (kind !== 'chatgpt' || !x.providerId || x.providerId === providerId)
  )
  if (!q || !q.windows.length) return null
  return {
    kind: q.kind,
    ...(kind === 'chatgpt' && providerId ? { providerId } : {}),
    windows: q.windows,
    at: q.at
  }
}

/**
 * Conectores com o estado do HOST no lugar do deste computador (o cadastro é o mesmo). Host
 * celular: stdio não roda lá. Sem informação → `idle` (nada a dizer).
 */
export function hostMcpViews(
  views: readonly McpServerView[] | null,
  env: HostEnv | null,
  phone: boolean
): McpServerView[] | null {
  if (!views) return null
  const by = new Map((env?.mcp ?? []).map((m) => [m.id, m]))
  return views.map((v) => {
    const h = by.get(v.server.id)
    let status: McpStatus
    if (phone && v.server.transport.type === 'stdio')
      status = { state: 'unavailable', unavailable: 'phone', log: [] }
    else if (!h) status = { state: 'idle', log: [] }
    else if (h.state === 'not_activated')
      status = { state: 'unavailable', unavailable: 'not-activated', log: [] }
    else if (h.state === 'needs_login') status = { state: 'needs-auth', log: [] }
    else if (h.state === 'error')
      status = { state: 'error', ...(h.error ? { error: h.error } : {}), log: [] }
    else status = { state: 'ready', log: [] }
    return { ...v, status }
  })
}

export interface HostNote {
  tone: 'info' | 'warning'
  text: string
}

/** Nota curta do topo das configurações de um chat remoto. */
export function hostNote(r: RemoteChat, entry: HostEnvEntry | null | undefined): HostNote {
  const host = r.hostName
  const env = entry?.env ?? null
  if (r.offline)
    return env
      ? {
          tone: 'warning',
          text: `Este chat roda em ${host}, que está offline: modelos, pasta e o resto do ambiente são os da última resposta de lá.`
        }
      : {
          tone: 'warning',
          text: `Este chat roda em ${host}, que está offline: as opções do ambiente de lá aparecem quando ele voltar — por enquanto, só o valor atual e o “ID livre”.`
        }
  if (isOutdatedHostEnv(env))
    return {
      tone: 'warning',
      text: `Este chat roda em ${host}, que usa uma versão antiga do ClearChat: atualize o app no ${host} para ver os modelos, a pasta e o resto do ambiente de lá.`
    }
  if (hostIsPhone(r, env))
    return {
      tone: 'info',
      text: `Este chat roda em ${host} (celular): só provedores de API, sem pasta raiz, sandbox, skills nem conectores locais.`
    }
  if (!env && entry?.status === 'error' && entry.failure)
    return {
      tone: 'warning',
      text: `Este chat roda em ${host}, mas não foi possível ler o ambiente de lá: ${entry.failure.message}`
    }
  return {
    tone: 'info',
    text: `Este chat roda em ${host}: modelos, pasta e o resto do ambiente são os de lá.`
  }
}

/** Home do host para abreviar caminhos ("~/…"); desconhecida → null (caminho inteiro). */
export const hostHome = (env: HostEnv | null): string | null => env?.home || null

/** Sandbox no host: true/false pela resposta; desconhecido (deduzido) → null. */
export const hostBwrap = (env: HostEnv | null): boolean | null =>
  env && env.source === 'host' ? env.bwrap : null

/** Caminho de uma pasta dentro de `dir` no formato do host (barra invertida no Windows, `/` no resto). */
export function joinHostPath(dir: string, name: string): string {
  const win = /^[A-Za-z]:[\\/]|^\\\\/.test(dir) || (dir.includes('\\') && !dir.includes('/'))
  const sep = win ? '\\' : '/'
  return dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`
}

/**
 * Visão do modo vinda do host: o modo e o motivo; as listas de adiadas/compactas são as das tools
 * ligadas na config (o mesmo `sendsCompact` do host). Sem resposta do host → null (desconhecido).
 */
export function hostToolSearchView(
  cfg: ChatConfig,
  env: HostEnv | null
): ToolSearchModeView | null {
  if (!env || env.source !== 'host') return null
  const ts = env.toolSearch
  // sem modo: tools completas (compactação desligada) — ou o host não soube dizer
  if (!ts && compactToolsOn(cfg)) return null
  const mode = ts ? ts.mode : 'off'
  const names = TOOL_NAMES.filter((t) => cfg.enabledTools.includes(t) && sendsCompact(t, cfg))
  const native = mode === 'native-anthropic' || mode === 'native-openrouter'
  return {
    mode,
    label: TOOL_SEARCH_MODE_LABEL[mode],
    ...(mode === 'local' && ts?.reason ? { reason: ts.reason } : {}),
    deferred: native ? names : [],
    compacted: mode === 'local' ? names : [],
    forceLoaded: [],
    kind: 'openai',
    items: {},
    searchEntry: null,
    prompt: null
  }
}
