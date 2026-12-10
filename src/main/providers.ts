// providers.listModels / providers.test — GET {baseUrl}/models pelo adaptador do provider
// (OpenAI-compatible/OpenRouter: mapModel; Anthropic nativa: mapAnthropicModel, paginado).
import { providerKind, type ProviderKind } from '@shared/providerKinds'
import { openRouterReasoning, openRouterSupportedParams } from '@shared/modelParams'
import type { ProviderTestInput, ProviderTestResult } from '@shared/ipc'
import type { ModelInfo, Provider } from '@shared/types'
import { adapterFor } from './agent/adapters'
import { fetchAnthropicModels } from './agent/adapters/anthropic'
import { readableError } from './agent/llm'
import { listElevenLabsModels } from './voice/elevenlabs'
import { claudeAccountProblem, type ClaudeModelOption } from './engines/claudeCode'
import type { ReasoningEffort } from '@shared/types'
import { parseChatgptModels } from '@shared/chatgpt'
import { modelNameFor } from '@shared/models'

const CACHE_MS = 5 * 60_000
const cache = new Map<string, { at: number; key: string; models: ModelInfo[] }>()

const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN
  return Number.isFinite(n) ? n : undefined
}

export function mapModel(m: Record<string, unknown>): ModelInfo | null {
  const id = typeof m.id === 'string' ? m.id : null
  if (!id) return null
  const info: ModelInfo = { id }
  if (typeof m.name === 'string' && m.name) info.name = m.name
  const ctx =
    num(m.context_length) ??
    num((m.top_provider as Record<string, unknown> | undefined)?.context_length) ??
    num(m.context_window) ??
    num(m.max_context_length)
  if (ctx !== undefined) info.contextLength = ctx
  const pricing = m.pricing as Record<string, unknown> | undefined
  if (pricing) {
    const p = num(pricing.prompt)
    const c = num(pricing.completion)
    if (p !== undefined && p >= 0) info.promptPrice = p
    if (c !== undefined && c >= 0) info.completionPrice = c
  }
  const arch = m.architecture as Record<string, unknown> | undefined
  if (arch && Array.isArray(arch.input_modalities)) {
    info.inputModalities = (arch.input_modalities as unknown[]).filter(
      (x): x is string => typeof x === 'string'
    )
  }
  if (Array.isArray(m.supported_parameters)) {
    info.supportsTools = (m.supported_parameters as unknown[]).includes('tools')
    const params = openRouterSupportedParams(m.supported_parameters)
    if (params) info.supportedParams = params
  }
  // OpenRouter: níveis de reasoning_effort aceitos (supported_efforts / default_effort / mandatory)
  const reasoning = openRouterReasoning(m.reasoning)
  if (reasoning) info.reasoning = reasoning
  // OpenRouter: caminhos de API que servem o modelo (busca nativa de tools pela Messages API, 1.12.0)
  if (Array.isArray(m.endpoints)) {
    const eps = (m.endpoints as unknown[]).filter((x): x is string => typeof x === 'string')
    if (eps.length) info.endpoints = eps
  }
  return info
}

type ModelsInput = Pick<Provider, 'baseUrl' | 'apiKey' | 'headers'> & {
  kind?: ProviderKind
  /** Provedor salvo (ChatGPT: o login é por provedor). */
  id?: string
}

/**
 * Modelo do `agy models` → ModelInfo (esforço = os níveis do "thought_level"; o padrão do agy é
 * "high"; janela de 1M).
 */
export function agyModelInfo(m: { id: string; name: string; efforts?: string[] }): ModelInfo {
  const efforts = (m.efforts ?? []) as ReasoningEffort[]
  return {
    id: m.id,
    name: m.name,
    contextLength: 1_048_576,
    supportsTools: true,
    inputModalities: ['text', 'image'],
    supportedParams: efforts.length ? ['reasoning_effort'] : [],
    ...(efforts.length
      ? {
          reasoning: {
            efforts,
            ...(efforts.includes('high') ? { defaultEffort: 'high' as const } : {})
          }
        }
      : {})
  }
}

/** Modelo do `initialize` do Claude Code → ModelInfo (esforço pelos níveis que ele informa). */
export function claudeModelInfo(m: ClaudeModelOption): ModelInfo {
  const family = m.description?.split(' · ')[0]?.trim()
  const name =
    m.value === 'default'
      ? `Padrão do Claude Code${family ? ` (${family})` : ''}`
      : family && family !== m.displayName
        ? family
        : m.displayName
  const efforts = (m.supportedEffortLevels ?? []) as ReasoningEffort[]
  return {
    id: m.value,
    name,
    ...(/\[1m\]/i.test(m.value) ? { contextLength: 1_000_000 } : {}),
    supportsTools: true,
    inputModalities: ['text', 'image', 'file'],
    supportedParams: efforts.length ? ['max_tokens', 'reasoning_effort'] : ['max_tokens'],
    ...(efforts.length ? { reasoning: { efforts } } : {})
  }
}

/** GET com erro legível (rede / HTTP / JSON inválido). */
async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  let res: Response
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) })
  } catch (e) {
    const cause = (e as { cause?: { message?: string } }).cause
    throw new Error(
      `Falha de rede: ${(e as Error).message}${cause?.message ? ` (${cause.message})` : ''}`,
      { cause: e }
    )
  }
  const text = await res.text()
  if (!res.ok) throw new Error(readableError(res.status, res.statusText, text))
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('Resposta de /models não é JSON.')
  }
}

/** ChatGPT (assinatura): `GET {api}/models` com o token do login deste computador. */
async function fetchChatgptModels(p: ModelsInput): Promise<ModelInfo[]> {
  if (!p.id) throw new Error('Salve o provedor e entre com a sua conta ("Continue with ChatGPT").')
  // sob demanda: o login usa o banco do app (os testes puros importam este módulo)
  const { chatgptAccessToken } = await import('./chatgpt/auth')
  const base = p.baseUrl.replace(/\/+$/, '')
  const get = async (force = false): Promise<unknown> =>
    getJson(`${base}/models`, {
      Authorization: `Bearer ${await chatgptAccessToken(p.id!, force ? { force } : undefined)}`
    })
  let j: unknown
  try {
    j = await get()
  } catch (e) {
    if (!/HTTP 401/.test((e as Error).message)) throw e
    j = await get(true)
  }
  return parseChatgptModels(j)
}

async function fetchModels(p: ModelsInput): Promise<ModelInfo[]> {
  if (providerKind(p) === 'chatgpt') return fetchChatgptModels(p)
  if (providerKind(p) === 'antigravity') {
    const { agyInfo } = await import('./engines/runtime')
    return (await agyInfo()).models.map(agyModelInfo)
  }
  if (providerKind(p) === 'claude-code') {
    // sob demanda: o runtime do motor usa o Electron (os testes puros importam este módulo)
    const { claudeAccount } = await import('./engines/runtime')
    const info = await claudeAccount()
    return info.models.map(claudeModelInfo)
  }
  const base = p.baseUrl.replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(base)) throw new Error('Base URL inválida (use http:// ou https://).')
  const adapter = adapterFor(p)
  if (adapter.kind === 'elevenlabs') {
    // provedor de voz: os modelos de TTS da ElevenLabs (GET /v1/models — exige a chave)
    const models = await listElevenLabsModels({
      baseUrl: base,
      apiKey: p.apiKey,
      headers: p.headers ?? {}
    })
    return models.map((m) => ({ id: m.id, name: m.name }))
  }
  const headers = adapter.getHeaders({ apiKey: p.apiKey, headers: p.headers ?? {} })
  if (adapter.kind === 'anthropic') {
    const models = await fetchAnthropicModels(base, (url) => getJson(url, headers))
    return models.sort((a, b) => a.id.localeCompare(b.id))
  }
  const j = await getJson(`${base}/models`, headers)
  const list = Array.isArray(j)
    ? j
    : Array.isArray((j as { data?: unknown }).data)
      ? (j as { data: unknown[] }).data
      : Array.isArray((j as { models?: unknown }).models)
        ? (j as { models: unknown[] }).models
        : null
  if (!list) throw new Error('Formato inesperado da resposta de /models.')
  return list
    .map((m) => (m && typeof m === 'object' ? mapModel(m as Record<string, unknown>) : null))
    .filter((m): m is ModelInfo => !!m)
    .sort((a, b) => a.id.localeCompare(b.id))
}

export async function listModels(provider: Provider): Promise<ModelInfo[]> {
  const key = `${providerKind(provider)}|${provider.baseUrl}|${provider.apiKey}|${JSON.stringify(provider.headers)}`
  const c = cache.get(provider.id)
  if (c && c.key === key && Date.now() - c.at < CACHE_MS) return c.models
  const models = await fetchModels({ ...provider, id: provider.id })
  cache.set(provider.id, { at: Date.now(), key, models })
  return models
}

export function invalidateModels(providerId: string): void {
  cache.delete(providerId)
}

/** Busca da lista para as chamadas laterais: a que está em andamento e a última falha, por provedor. */
const listWaits = new Map<string, Promise<void>>()
const listFailedAt = new Map<string, number>()
/** Depois de uma falha, não busca de novo por este tempo (cada chamada lateral esperaria à toa). */
const LIST_RETRY_MS = 60_000

/**
 * Lista do provedor em cache antes de uma chamada lateral (juiz, resumidor, título): o plano de
 * raciocínio (@shared/sideReasoning) lê o item do /models (`cachedModelInfo`), e a lista só existia
 * depois que algo pedia os modelos daquele provedor (seletor aberto, chat nele). Com o app recém-
 * -aberto e o chat em outro provedor, o juiz no OpenRouter saía sem `reasoning` e com max_tokens
 * 300; o Sonnet 5.5, que pensa sozinho, gastava tudo pensando → "O juiz respondeu vazio".
 * Já em cache (qualquer idade) → na hora. Senão busca e espera até `timeoutMs` (ou o `signal`); a
 * busca segue depois do prazo e serve às próximas. Falha → segue sem a lista e não tenta de novo
 * por LIST_RETRY_MS. Só provedores HTTP de chat (OpenRouter, OpenAI-compatible, Anthropic).
 * Devolve se a lista está em cache. Nunca lança.
 */
export async function ensureModelList(
  provider: Provider,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<boolean> {
  if (cache.has(provider.id)) return true
  const kind = providerKind(provider)
  if (kind !== 'openrouter' && kind !== 'openai' && kind !== 'anthropic') return false
  const failed = listFailedAt.get(provider.id)
  if (failed !== undefined && Date.now() - failed < LIST_RETRY_MS) return false
  if (signal?.aborted) return false
  let wait = listWaits.get(provider.id)
  if (!wait) {
    wait = listModels(provider)
      .then(
        () => void listFailedAt.delete(provider.id),
        () => void listFailedAt.set(provider.id, Date.now())
      )
      .finally(() => listWaits.delete(provider.id))
    listWaits.set(provider.id, wait)
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  await Promise.race([
    wait,
    new Promise<void>((done) => {
      timer = setTimeout(done, timeoutMs)
      onAbort = done
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  ])
  clearTimeout(timer)
  if (onAbort) signal?.removeEventListener('abort', onAbort)
  return cache.has(provider.id)
}

/** Quando a lista em cache do provedor foi buscada (ms; null = sem lista) — `models.list` (§8.6). */
export function modelsFetchedAt(providerId: string): number | null {
  return cache.get(providerId)?.at ?? null
}

export async function testProvider(p: ProviderTestInput): Promise<ProviderTestResult> {
  try {
    const base = (p.baseUrl ?? '').trim().replace(/\/+$/, '')
    const kind = providerKind({ baseUrl: base, kind: p.kind })
    if (kind === 'antigravity') {
      const { agyInfo } = await import('./engines/runtime')
      const info = await agyInfo()
      const account =
        info.account === 'business'
          ? 'Gemini Enterprise'
          : info.account === 'personal'
            ? 'conta pessoal'
            : 'conta não identificada'
      const q = info.quota[0]
      const quota = q
        ? ` · ${Math.round(q.remaining * 100)}% da cota ${q.window === 'weekly' ? 'semanal' : ''}`.trimEnd()
        : ''
      return {
        ok: info.models.length > 0,
        modelCount: info.models.length,
        detail: `Antigravity ${info.version ?? '?'} · ${account}${quota}`,
        ...(info.models.length
          ? {}
          : { error: 'O agy não listou modelos — faça o login no terminal (`agy`).' })
      }
    }
    if (kind === 'chatgpt') {
      if (!p.id)
        return {
          ok: false,
          error: 'Adicione o provedor e entre com a sua conta ("Continue with ChatGPT").'
        }
      const { chatgptStatus } = await import('./chatgpt/auth')
      const st = chatgptStatus(p.id)
      if (!st.loggedIn)
        return {
          ok: false,
          error: st.expired
            ? 'O login do ChatGPT venceu — entre de novo.'
            : 'Entre com a sua conta ("Continue with ChatGPT").'
        }
      const models = await fetchChatgptModels({
        id: p.id,
        kind,
        baseUrl: base,
        apiKey: '',
        headers: {}
      })
      return {
        ok: models.length > 0,
        modelCount: models.length,
        detail: `ChatGPT${st.email ? ` · ${st.email}` : ''}`,
        ...(models.length ? {} : { error: 'A conta não listou modelos para uso por apps.' })
      }
    }
    if (kind === 'claude-code') {
      const { claudeAccount } = await import('./engines/runtime')
      const info = await claudeAccount()
      const problem = claudeAccountProblem(info)
      const plan = info.subscriptionType ? ` · plano ${info.subscriptionType}` : ''
      const detail = `Claude Code ${info.version ?? '?'}${plan}`
      return problem
        ? { ok: false, error: problem, detail }
        : { ok: true, modelCount: info.models.length, detail }
    }
    const input = { kind, baseUrl: base, apiKey: (p.apiKey ?? '').trim(), headers: p.headers ?? {} }
    const models = await fetchModels(input)
    // /models do OpenRouter é público: valida a key em /key.
    if (kind === 'openrouter') {
      if (!input.apiKey)
        return { ok: false, error: 'Informe a API key.', modelCount: models.length }
      const headers = adapterFor(kind).getHeaders(input)
      const res = await fetch(`${base}/key`, { headers, signal: AbortSignal.timeout(20_000) })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        return {
          ok: false,
          error: readableError(res.status, res.statusText, text),
          modelCount: models.length
        }
      }
    }
    return { ok: true, modelCount: models.length }
  } catch (e) {
    return { ok: false, error: (e as Error).message }
  }
}

/**
 * Item do /models já em cache (sem rede; ignora a validade — só serve para saber os parâmetros
 * aceitos). Desconhecido → undefined (o filtro de parâmetros trata como "todos").
 */
export function cachedModelInfo(providerId: string, model: string): ModelInfo | undefined {
  return cache.get(providerId)?.models.find((m) => m.id === model)
}

/**
 * Nome legível de `model` para `MessageMeta.modelName` e o anúncio ao vivo (protocolo 1.21.0,
 * §4.3.8): o `name` da lista em cache do provedor (sem rede, qualquer idade), limpo e cortado
 * (`modelNameFor`). Id fora da lista com `requested` (o modelo pedido no turno) → o nome do pedido:
 * os motores de assinatura respondem com o id resolvido do apelido (`haiku` → `claude-haiku-…`).
 */
export function cachedModelName(
  providerId: string | null | undefined,
  model: string | null | undefined,
  requested?: string | null
): string | undefined {
  const list = providerId ? cache.get(providerId)?.models : undefined
  if (!list || !model) return undefined
  const own = (id: string): string | undefined =>
    modelNameFor(id, list.find((m) => m.id === id)?.name)
  return modelNameFor(
    model,
    own(model) ?? (requested && requested !== model ? own(requested) : undefined)
  )
}

/** Busca da lista só para os nomes: no máximo 1 tentativa por provedor neste intervalo. */
const NAME_WARM_MS = 10 * 60_000
const nameWarm = new Map<string, number>()

/**
 * `cachedModelName` com o provedor; sem a lista dele em cache, dispara a busca em segundo plano
 * (`listModels`, no máximo 1 tentativa por provedor a cada 10 min; falha engolida) para as próximas
 * mensagens saírem com o nome — o turno nunca espera a rede.
 */
export function modelNameNow(
  provider: Provider | null | undefined,
  model: string | null | undefined,
  requested?: string | null
): string | undefined {
  if (!provider || !model) return undefined
  if (!cache.has(provider.id)) {
    const last = nameWarm.get(provider.id)
    if (last === undefined || Date.now() - last >= NAME_WARM_MS) {
      nameWarm.set(provider.id, Date.now())
      void listModels(provider).catch(() => undefined)
    }
    return undefined
  }
  return cachedModelName(provider.id, model, requested)
}
