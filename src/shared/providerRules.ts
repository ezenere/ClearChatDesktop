// Regras da tela de provedores do desktop (Configurações → Provedores e o onboarding). Puro (sem
// React/IPC); o celular não vendora este arquivo. Por baixo nada muda: Claude Code e Antigravity
// continuam registros `provider` comuns (protocolo §4.3.1) — só a tela trata cada motor como único
// e separa as assinaturas (motores + ChatGPT) dos provedores de API.
import {
  isDeviceLoginKind,
  isEngineKind,
  PROVIDER_KINDS,
  providerKind,
  type EngineKind,
  type ProviderKind
} from './providerKinds'
import type { Provider } from './types'

type ProviderLike = Pick<Provider, 'id' | 'baseUrl'> & { kind?: unknown }

/**
 * Tipos oferecidos no formulário: todos, menos os motores (Claude Code, Antigravity) que OUTRO
 * provedor já usa — o CLI do computador é um só. O tipo atual sempre fica (editar um duplicado
 * vindo do sync continua possível). `selfId`: o provedor em edição (não conta como "outro").
 */
export function providerFormKinds(
  providers: readonly ProviderLike[],
  current: ProviderKind,
  selfId?: string
): ProviderKind[] {
  const taken = new Set<ProviderKind>(
    providers
      .filter((p) => p.id !== selfId)
      .map((p) => providerKind(p))
      .filter(isEngineKind)
  )
  const kinds = PROVIDER_KINDS.filter((k) => k === current || !taken.has(k))
  return kinds.includes(current) ? kinds : [...kinds, current]
}

/** Ordem das assinaturas na lista: Claude Code, Antigravity, ChatGPT. */
const SUBSCRIPTION_ORDER: readonly ProviderKind[] = ['claude-code', 'antigravity', 'chatgpt']

/**
 * Lista da tela: assinaturas deste computador (motores e ChatGPT, por tipo e depois pela ordem
 * de cadastro) separadas dos provedores de API (na ordem de cadastro).
 */
export function splitProviders<T extends ProviderLike>(
  providers: readonly T[]
): { subscriptions: T[]; apis: T[] } {
  const subscriptions = providers
    .map((p, i) => ({ p, i, k: providerKind(p) }))
    .filter((x) => isDeviceLoginKind(x.k))
    .sort((a, b) => SUBSCRIPTION_ORDER.indexOf(a.k) - SUBSCRIPTION_ORDER.indexOf(b.k) || a.i - b.i)
    .map((x) => x.p)
  return { subscriptions, apis: providers.filter((p) => !isDeviceLoginKind(providerKind(p))) }
}

/** Motores com mais de um provedor (vindos do sync de outro computador ou de antes da regra). */
export function duplicateEngines(providers: readonly ProviderLike[]): EngineKind[] {
  const n = new Map<EngineKind, number>()
  for (const p of providers) {
    const k = providerKind(p)
    if (isEngineKind(k)) n.set(k, (n.get(k) ?? 0) + 1)
  }
  return [...n].filter(([, c]) => c > 1).map(([k]) => k)
}

/**
 * Id de provedor novo vindo do renderer (o ChatGPT entra antes de salvar, e o login é guardado
 * pelo id do provedor): só UUID v4 minúsculo, o formato do `crypto.randomUUID()`.
 */
export const isProviderIdCandidate = (v: unknown): v is string =>
  typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v)

/**
 * Confere um provedor novo antes de gravar (o main chama no `providers.create`): o `id` vindo do
 * renderer tem de ser UUID v4 e ainda não existir; o ChatGPT só nasce já conectado (o formulário
 * entra com a conta antes de salvar, no `id` que ele mesmo gerou). Devolve o erro em pt-BR ou null.
 */
export function newProviderError(o: {
  id: unknown
  kind: ProviderKind
  exists: (id: string) => boolean
  chatgptLoggedIn: (id: string) => boolean
}): string | null {
  if (o.id !== undefined && o.id !== null) {
    if (!isProviderIdCandidate(o.id)) return 'Id de provedor inválido.'
    if (o.exists(o.id)) return 'Já existe um provedor com este id.'
  }
  if (o.kind === 'chatgpt') {
    if (typeof o.id !== 'string' || !o.chatgptLoggedIn(o.id))
      return 'Entre com a sua conta do ChatGPT antes de adicionar o provedor.'
  }
  return null
}

/**
 * Por que o formulário ainda não pode salvar (null = pode). ChatGPT novo: só depois do login —
 * o provedor nasce já conectado. Editar um existente não exige login (renomear, por exemplo).
 */
export function providerSaveBlock(o: {
  kind: ProviderKind
  isNew: boolean
  chatgptLoggedIn: boolean
}): string | null {
  if (o.kind === 'chatgpt' && o.isNew && !o.chatgptLoggedIn)
    return 'Entre com a sua conta do ChatGPT para adicionar.'
  return null
}
