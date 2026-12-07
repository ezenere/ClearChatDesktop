// Modelo = par (provedor, id do modelo). O mesmo id pode existir em mais de um provedor (ex.: um
// Claude via OpenRouter e via Anthropic) — o que se escolhe é sempre o par. Funções puras.
import type { ChatConfig, MessageMeta, Session, StoredMessage } from './types'
import { isDisplayOnly } from './context'

export interface ModelRef {
  providerId: string
  model: string
}

/**
 * Par padrão de "Novos chats" (`defaultProviderId` + `defaultModel`). Provedor apagado (ou sem
 * modelo) → não definido (`{ providerId: '', model: '' }`): não existe "provedor padrão" sozinho.
 */
export function defaultModelRef(
  settings: { defaultProviderId?: string | null; defaultModel?: string | null },
  providerIds: readonly string[]
): ModelRef {
  const pid = settings.defaultProviderId ?? ''
  const model = (settings.defaultModel ?? '').trim()
  if (!pid || !model || !providerIds.includes(pid)) return { providerId: '', model: '' }
  return { providerId: pid, model }
}

/**
 * Par efetivo de uma persona. Persona sem modelo → o par padrão (o `providerId` sozinho é
 * ignorado). Persona com modelo mas sem `providerId` (antigas) → o modelo no provedor padrão.
 * Provedor da persona apagado → o par padrão, com `missingProvider` (a UI avisa).
 */
export function resolvePresetModel(
  base: ModelRef,
  preset: Pick<Partial<ChatConfig>, 'providerId' | 'model'> | null | undefined,
  providerIds: readonly string[]
): { ref: ModelRef; missingProvider: boolean } {
  const model = preset?.model?.trim() ?? ''
  if (!model) return { ref: { ...base }, missingProvider: false }
  const pid = preset?.providerId ?? ''
  if (!pid) return { ref: { providerId: base.providerId, model }, missingProvider: false }
  if (providerIds.includes(pid)) return { ref: { providerId: pid, model }, missingProvider: false }
  return { ref: { ...base }, missingProvider: true }
}

/**
 * Provedor de uma sessão: a principal segue o chat (trocar o modelo/provedor no meio do chat vale
 * na próxima request); subsessões guardam o provedor com que foram criadas (antigas, sem ele →
 * o do chat).
 */
export function sessionProviderId(
  config: Pick<ChatConfig, 'providerId'>,
  session: Pick<Session, 'depth' | 'providerId'> | null | undefined
): string {
  if (session && session.depth > 0 && session.providerId) return session.providerId
  return config.providerId
}

/** Protocolo 1.21.0 (§4.3.8): tamanho máximo de `MessageMeta.modelName` e `LiveChatInfo.model.modelName`. */
export const MODEL_NAME_MAX_CHARS = 64

/**
 * O `modelName` a gravar para `model` (§4.3.8): o nome da lista, limpo e cortado; vazio ou igual ao
 * próprio id → undefined (não grava nada que não acrescente).
 */
export function modelNameFor(
  model: string | null | undefined,
  name: string | null | undefined
): string | undefined {
  const n = (name ?? '').trim().replace(/\s+/g, ' ')
  if (!n || n === (model ?? '').trim()) return undefined
  const chars = Array.from(n)
  return chars.length <= MODEL_NAME_MAX_CHARS ? n : chars.slice(0, MODEL_NAME_MAX_CHARS).join('')
}

/**
 * Nome a mostrar de um modelo: o gravado (`modelName`), senão o da lista do provedor, senão o id
 * sem o prefixo do fornecedor (`anthropic/claude-sonnet-5.5` → `claude-sonnet-5.5`).
 */
export function modelLabel(
  model: string | null | undefined,
  ...names: (string | null | undefined)[]
): string {
  const m = (model ?? '').trim()
  for (const n of names) {
    const v = (n ?? '').trim()
    if (v && v !== m) return v
  }
  const slash = m.indexOf('/')
  return slash > 0 ? m.slice(slash + 1) : m
}

/**
 * O `providerName` a gravar (§4.3.8): o `name` do provedor que atendeu, limpo e cortado em
 * MODEL_NAME_MAX_CHARS; vazio → undefined.
 */
export function providerNameFor(name: string | null | undefined): string | undefined {
  const n = (name ?? '').trim().replace(/\s+/g, ' ')
  if (!n) return undefined
  const chars = Array.from(n)
  return chars.length <= MODEL_NAME_MAX_CHARS ? n : chars.slice(0, MODEL_NAME_MAX_CHARS).join('')
}

/** O que identifica quem atendeu uma resposta (§4.3.8). */
export type ModelPair = Pick<MessageMeta, 'model' | 'modelName' | 'providerName'>

/**
 * Duas respostas do mesmo par (modelo, provedor)? Compara o `modelName` quando as duas têm (os
 * motores de assinatura e alguns provedores respondem com o id resolvido do apelido — `haiku` →
 * `claude-haiku-…` —, e o nome é o do modelo pedido), senão o `model`; o provedor só conta quando
 * as duas têm `providerName` (mensagens antigas, sem o campo, não geram separador por provedor).
 */
export function sameModelPair(a: ModelPair, b: ModelPair): boolean {
  const same = a.modelName && b.modelName ? a.modelName === b.modelName : a.model === b.model
  if (!same) return false
  return !a.providerName || !b.providerName || a.providerName === b.providerName
}

/**
 * Resposta da conversa que entra na comparação: do assistente, com `model`, fora as só de exibição,
 * as sintéticas, a compactação e o marcador da interrupção (`kind: 'interrupt-notice'` — o texto
 * dele é o aviso), e com texto ou tool calls — a parada antes de qualquer texto não diz quem
 * respondeu (o id dela é o pedido, não o que o provedor devolveu).
 */
function comparable(m: StoredMessage): boolean {
  const a = m.message
  if (a.role !== 'assistant' || !m.meta?.model) return false
  if (isDisplayOnly(m.meta) || m.meta.synthetic) return false
  if (m.meta.kind === 'compaction' || m.meta.kind === 'interrupt-notice') return false
  const c: unknown = a.content
  const text = typeof c === 'string' ? !!c.trim() : Array.isArray(c) && c.length > 0
  return text || !!a.tool_calls?.length
}

/**
 * Onde o modelo ou o provedor mudou numa sessão (protocolo 1.21.0, §4.3.8): ids das respostas antes
 * das quais aparece o separador "Agora: <modelo> · <provedor>" — a 1ª resposta cujo par difere do
 * da resposta anterior no caminho (`path` = o caminho ativo da sessão, na ordem; compactadas
 * inclusive). Nunca antes da 1ª resposta. Extração de memórias e Smart-Approve não são respostas da
 * conversa (não estão no caminho como respostas); a compactação também não entra.
 */
export function modelSwitchIds(path: readonly StoredMessage[]): Set<string> {
  const out = new Set<string>()
  let prev: ModelPair | null = null
  for (const m of path) {
    if (!comparable(m)) continue
    if (prev && !sameModelPair(prev, m.meta)) out.add(m.id)
    prev = m.meta
  }
  return out
}
