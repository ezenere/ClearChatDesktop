// Presença dos aparelhos (docs/SYNC_PROTOCOL.md §24, desde 1.29.0) — tipos, validação e as regras
// puras: os avisos push do host (§24.4) e o aviso dentro do app nos outros aparelhos (§24.5). Sem
// Electron nem rede (testável; o mobile vendora). O envio fica no sync de cada app.
import type { PushTo } from './push'

/** §17.1 */
export const PRESENCE_CAP = 'presence'
export const PRESENCE_MAX_CHATS = 8
export const PRESENCE_MAX_ATTENTION = 32
export const PRESENCE_ID_MAX_CHARS = 64
export const PRESENCE_MAX_PER_MIN = 60
export const PRESENCE_DEBOUNCE_MS = 1000
export const PUSH_DISMISS_MEMORY_S = 3600
/** Computador: a conversa só conta como "à vista" com interação na janela neste intervalo (§24.2). */
export const PRESENCE_ENGAGED_S = 60

export type AttentionKind = 'approval' | 'question' | 'retry'
export const ATTENTION_KINDS: readonly AttentionKind[] = ['approval', 'question', 'retry']

/** Pendência esperando o usuário num chat que o aparelho executa (§24.2). */
export interface AttentionItem {
  chat_id: string
  kind: AttentionKind
  request_id: string
}

/** O que o aparelho manda em `presence.update` (estado inteiro). */
export interface PresenceState {
  active: boolean
  chats: string[]
  attention: AttentionItem[]
}

/** Evento `presence` / item de `welcome.presence` (§24.3). */
export interface DevicePresence extends PresenceState {
  device_id: string
  name: string
  online: boolean
  /** Hora do servidor (ISO). */
  at: string
}

export const EMPTY_PRESENCE: PresenceState = { active: false, chats: [], attention: [] }

const validId = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= PRESENCE_ID_MAX_CHARS

const isKind = (v: unknown): v is AttentionKind =>
  typeof v === 'string' && (ATTENTION_KINDS as readonly string[]).includes(v)

/**
 * Estado a mandar: ids válidos, sem repetição, cortado nos tetos (§24.2). O que não cabe fica de fora
 * (o servidor recusaria a mensagem inteira).
 */
export function normalizePresenceState(s: {
  active?: unknown
  chats?: unknown
  attention?: unknown
}): PresenceState {
  const chats: string[] = []
  for (const c of Array.isArray(s.chats) ? s.chats : []) {
    if (chats.length >= PRESENCE_MAX_CHATS) break
    if (validId(c) && !chats.includes(c)) chats.push(c)
  }
  const attention: AttentionItem[] = []
  const seen = new Set<string>()
  for (const a of Array.isArray(s.attention) ? s.attention : []) {
    if (attention.length >= PRESENCE_MAX_ATTENTION) break
    const o = (a && typeof a === 'object' ? a : {}) as Record<string, unknown>
    if (!validId(o.chat_id) || !validId(o.request_id) || !isKind(o.kind)) continue
    if (seen.has(o.request_id)) continue
    seen.add(o.request_id)
    attention.push({ chat_id: o.chat_id, kind: o.kind, request_id: o.request_id })
  }
  return { active: s.active === true, chats, attention }
}

/** Mesmo estado (para não mandar `presence.update` à toa). A ordem das listas importa pouco: ignora. */
export function samePresence(a: PresenceState, b: PresenceState): boolean {
  if (a.active !== b.active) return false
  if (a.chats.length !== b.chats.length || a.attention.length !== b.attention.length) return false
  const ca = new Set(a.chats)
  if (!b.chats.every((c) => ca.has(c))) return false
  const key = (x: AttentionItem): string => `${x.request_id}|${x.chat_id}|${x.kind}`
  const aa = new Set(a.attention.map(key))
  return b.attention.every((x) => aa.has(key(x)))
}

/** Evento `presence` (ou item do `welcome.presence`) recebido → valor tipado; inválido → null. */
export function parseDevicePresence(raw: unknown): DevicePresence | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  if (typeof o.device_id !== 'string' || !o.device_id) return null
  const st = normalizePresenceState(o)
  const online = o.online !== false
  return {
    device_id: o.device_id,
    name: typeof o.name === 'string' ? o.name : '',
    online,
    // offline: listas vazias, inativo (o servidor já manda assim; normaliza mesmo se não mandar)
    ...(online ? st : EMPTY_PRESENCE),
    at: typeof o.at === 'string' ? o.at : ''
  }
}

// ---------------- o que o host sabe (§24.4) ----------------

/** O que o host sabe no momento de um evento. */
export interface PresenceView {
  /** Presença do próprio host (§22.5: não bloqueado/suspenso/ocioso; sem como saber = presente). */
  hostPresent: boolean
  /** Conversas à vista na tela do host (só contam com o host presente). */
  hostChats: readonly string[]
  /** Presença dos outros aparelhos (os `online: false` são ignorados). */
  others: readonly DevicePresence[]
}

const live = (v: PresenceView): DevicePresence[] => v.others.filter((d) => d.online)

/** Aparelhos (outros) com o usuário ativo e a conversa do chat à vista. */
export function viewersOf(v: PresenceView, chatId: string): string[] {
  return live(v)
    .filter((d) => d.active && d.chats.includes(chatId))
    .map((d) => d.device_id)
}

/** "Vendo o chat": o host (presente, com a conversa à vista) ou algum outro aparelho ativo. */
export function viewingChat(v: PresenceView, chatId: string): boolean {
  return (v.hostPresent && v.hostChats.includes(chatId)) || viewersOf(v, chatId).length > 0
}

/** "Alguém ativo": o host presente ou outro aparelho online e ativo. */
export function someoneActive(v: PresenceView): boolean {
  return v.hostPresent || live(v).some((d) => d.active)
}

export type PendingPresencePlan =
  { action: 'seen' } | { action: 'now'; to: PushTo } | { action: 'grace'; to: PushTo }

/**
 * Pendência nova (§24.4): vendo o chat → nada (fica vista); turno do celular → na hora, para ele;
 * alguém ativo → espera PUSH_PENDING_GRACE_S; ninguém ativo → na hora, todos.
 */
export function pendingPresencePlan(o: {
  view: PresenceView
  chatId: string
  phoneOrigin: string | null
}): PendingPresencePlan {
  if (viewingChat(o.view, o.chatId)) return { action: 'seen' }
  if (o.phoneOrigin) return { action: 'now', to: [o.phoneOrigin] }
  if (someoneActive(o.view)) return { action: 'grace', to: 'all' }
  return { action: 'now', to: 'all' }
}

/**
 * Fim do turno da sessão principal (§24.4): parar pelo usuário ou vendo o chat → nada; turno do
 * celular → o celular; ninguém ativo → todos; senão nada.
 */
export function turnEndPresencePlan(o: {
  view: PresenceView
  chatId: string
  phoneOrigin: string | null
  userStopped: boolean
}): PushTo | null {
  if (o.userStopped || viewingChat(o.view, o.chatId)) return null
  if (o.phoneOrigin) return [o.phoneOrigin]
  if (!someoneActive(o.view)) return 'all'
  return null
}

/**
 * Destinos sem os celulares que estão vendo o chat (§24.4). `'all'` vira a lista explícita dos
 * aparelhos com token (`pushDevices`, menos o próprio host) quando algum deles está vendo; lista vazia
 * → null (nada a enviar).
 */
export function withoutViewers(
  to: PushTo,
  o: { view: PresenceView; chatId: string; pushDevices: readonly string[]; self: string | null }
): PushTo | null {
  const viewing = new Set(viewersOf(o.view, o.chatId))
  if (to === 'all') {
    if (!o.pushDevices.some((d) => viewing.has(d))) return 'all'
    const list = o.pushDevices.filter((d) => d !== o.self && !viewing.has(d))
    return list.length ? list : null
  }
  const list = to.filter((d) => !viewing.has(d))
  return list.length ? list : null
}

// ---------------- aviso dentro do app (§24.5) ----------------

/** "<nome> está pedindo aprovação em “<título>”" (sem título conhecido: "um chat"). */
export function attentionText(
  kind: AttentionKind,
  deviceName: string,
  title: string | null
): string {
  const who = deviceName.trim() || 'Outro dispositivo'
  const where = title?.trim() ? `“${title.trim()}”` : 'um chat'
  switch (kind) {
    case 'approval':
      return `${who} está pedindo aprovação em ${where}`
    case 'question':
      return `${who} tem uma pergunta em ${where}`
    case 'retry':
      return `${who} está esperando para tentar de novo em ${where}`
  }
}

/** Pendência de um aparelho, com quem a pediu (aviso dentro do app). */
export interface RemoteAttention extends AttentionItem {
  device_id: string
  device_name: string
}

/**
 * Pendências dos outros aparelhos, a cada `presence`: as que apareceram agora (aviso novo) e os
 * `request_id` que sumiram (o aviso sai). `prev` = as pendências daquele aparelho no evento anterior.
 */
export function attentionChanges(
  prev: readonly AttentionItem[],
  next: DevicePresence
): { added: RemoteAttention[]; removed: string[] } {
  const now = next.online ? next.attention : []
  const before = new Set(prev.map((a) => a.request_id))
  const after = new Set(now.map((a) => a.request_id))
  return {
    added: now
      .filter((a) => !before.has(a.request_id))
      .map((a) => ({ ...a, device_id: next.device_id, device_name: next.name })),
    removed: prev.filter((a) => !after.has(a.request_id)).map((a) => a.request_id)
  }
}
