// Mensagens entre chats (send_to_chat) — partes puras compartilhadas por main (runner/tools) e
// renderer (bolha "De: <chat>"). Testadas em e2e/unit.test.ts.
import type { StoredMessage } from './types'
import { LIMITS } from './limits'
import { isDisplayOnly } from './context'

/**
 * Nota antes da seção "Rodam em outros dispositivos" do `list_chats` (protocolo 1.26.0, §8.6): o
 * modelo precisa saber que esses chats NÃO têm `wait_for_reply`. Fonte única (desktop e celular).
 */
export const REMOTE_CHATS_NOTE =
  'Estes rodam em outros dispositivos: sem wait_for_reply (a rede pode oscilar). Mande a mensagem e encerre o turno ou continue; se o agente de lá responder, a resposta chega como mensagem e te acorda. O read_history só lê os que também ficam salvos aqui; os só ao vivo não ficam (ele responde que o chat roda em outro dispositivo): para saber o que se passa num deles, pergunte ao agente de lá com send_to_chat.'

/**
 * Última linha do `list_chats`, sempre: um chat que mandou mensagem e sumiu da lista foi apagado ou
 * roda num dispositivo offline — responder a ele não funciona.
 */
export const CHATS_UNLISTED_NOTE =
  'Um chat que te mandou mensagem e não aparece aqui provavelmente foi apagado ou está num dispositivo offline: a resposta não chega.'

/**
 * Cabeçalho da mensagem entregue ao chat de destino (primeira linha do `content` persistido).
 * O modelo de destino sabe de onde veio e, conforme o modo, como responder.
 *
 * - `waitForReply`: o remetente aguarda (destino no MESMO dispositivo): a resposta final volta sozinha.
 * - `canReply`: o destino tem o `send_to_chat` E o chat de origem é alcançável a partir do dispositivo
 *   dele (§8.6, "Pode responder?") — só então há a dica de resposta.
 * - `waitedRemote` (desde 1.26.0): o remetente pediu `wait_for_reply`, mas o destino roda em OUTRO
 *   dispositivo (onde nunca se espera): a dica fica mais forte. Só vale junto com `canReply`.
 */
export function interChatHeader(
  fromTitle: string,
  fromChatId: string,
  opts: { waitForReply?: boolean; canReply?: boolean; waitedRemote?: boolean } = {}
): string {
  const title = (fromTitle || 'Novo chat').replace(/\s+/g, ' ').trim()
  const hint = opts.waitForReply
    ? ' — o remetente aguarda: sua resposta final neste turno será devolvida a ele automaticamente'
    : opts.canReply && opts.waitedRemote
      ? ` — o remetente queria aguardar a sua resposta, mas roda em outro dispositivo: se for possível e necessário, responda a ele com send_to_chat chat_id "${fromChatId}"`
      : opts.canReply
        ? ` — se precisar responder, use send_to_chat com chat_id "${fromChatId}"`
        : ''
  return `[Mensagem do chat "${title}" (id ${fromChatId})${hint}]`
}

/** Conteúdo exato persistido: cabeçalho + quebra de linha + mensagem. */
export function interChatText(header: string, message: string): string {
  return `${header}\n${message}`
}

const HEADER_RE = /^\[Mensagem do chat "[^\n]*" \(id [^\s)]+\)[^\n]*\]\n/

/** Separa cabeçalho e corpo (para exibição). Sem cabeçalho reconhecível → header ''. */
export function splitInterChatText(text: string): { header: string; body: string } {
  const m = HEADER_RE.exec(text)
  if (!m) return { header: '', body: text }
  return { header: m[0].slice(0, -1), body: text.slice(m[0].length) }
}

/**
 * Saltos da cadeia que originou o turno atual da sessão: a última mensagem do usuário (não
 * sintética, fora fronteiras/erros) é inter-chat? → o número de saltos dela; senão 0 (humano).
 * Uma mensagem enviada a partir deste turno terá `currentInterChatHops + 1` saltos.
 */
export function currentInterChatHops(history: StoredMessage[]): number {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]
    if (m.message.role !== 'user') continue
    if (m.meta.kind === 'compaction' || isDisplayOnly(m.meta) || m.meta.synthetic) continue
    if (m.meta.kind !== 'inter-chat') return 0
    const h = m.meta.interChatHops
    return typeof h === 'number' && h > 0 ? h : 1
  }
  return 0
}

/**
 * Saltos da próxima mensagem (só exibição — a bolha "Nº salto entre chats"; desde 1.27.0 não há
 * teto: o limite é a janela por par de chats, abaixo).
 */
export function nextInterChatHops(history: StoredMessage[]): { hops: number } {
  return { hops: currentInterChatHops(history) + 1 }
}

// ---- janela móvel por par de chats (protocolo 1.27.0, §8.6) ----
// No máximo LIMITS.interChatWindowMax mensagens entre os MESMOS dois chats (nos dois sentidos) em
// qualquer janela de LIMITS.interChatWindowMs; cada mensagem deixa de contar ao completar a janela
// (envios em 0, 20 e 50 s → a próxima libera em 60 s, a seguinte em 80 s). Cada dispositivo conta o
// que ele mesmo entregou ou recebeu; o registro é só em memória (reiniciar o app zera).

export interface InterChatRate {
  allowed: boolean
  /** Quanto falta para a próxima poder ir (0 se `allowed`). */
  waitMs: number
  /** Horários (ms) das mensagens do par ainda dentro da janela, em ordem. */
  recent: number[]
}

/** Decisão pura da janela: `times` = horários das mensagens do par (qualquer ordem). */
export function interChatRateCheck(
  times: readonly number[],
  now: number,
  max: number = LIMITS.interChatWindowMax,
  windowMs: number = LIMITS.interChatWindowMs
): InterChatRate {
  const recent = times.filter((t) => t > now - windowMs && t <= now).sort((a, b) => a - b)
  if (recent.length < max) return { allowed: true, waitMs: 0, recent }
  // libera quando a mensagem que precisa sair (a (len-max+1)-ésima mais antiga) completa a janela
  const freeAt = recent[recent.length - max] + windowMs
  return { allowed: false, waitMs: Math.max(1, freeAt - now), recent }
}

const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`)

/** Registro em memória das mensagens entre pares de chats deste dispositivo. */
export class InterChatRateLog {
  private readonly log = new Map<string, number[]>()
  private readonly windowMs: number

  constructor(windowMs: number = LIMITS.interChatWindowMs) {
    this.windowMs = windowMs
  }

  check(a: string, b: string, now = Date.now()): InterChatRate {
    return interChatRateCheck(this.log.get(pairKey(a, b)) ?? [], now)
  }

  /** Registra uma mensagem do par; devolve uma função que desfaz (entrega que falhou). */
  record(a: string, b: string, at = Date.now()): () => void {
    const key = pairKey(a, b)
    const kept = (this.log.get(key) ?? []).filter((t) => t > at - this.windowMs)
    kept.push(at)
    this.log.set(key, kept)
    return () => {
      const cur = this.log.get(key)
      const i = cur ? cur.indexOf(at) : -1
      if (cur && i >= 0) cur.splice(i, 1)
    }
  }

  clear(): void {
    this.log.clear()
  }
}

/** Registro do processo (main do desktop / app do celular). */
export const interChatRates = new InterChatRateLog()

/** hh:mm:ss local. */
const clock = (t: number): string => {
  const d = new Date(t)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** Erro da janela (desktop e celular): o limite, quando foram as mensagens e quanto esperar. */
export function interChatRateError(
  rate: InterChatRate,
  targetLabel: string,
  now = Date.now()
): string {
  const s = Math.ceil(rate.waitMs / 1000)
  const win = LIMITS.interChatWindowMs / 1000
  const times = rate.recent.map(clock)
  const list =
    times.length > 1 ? `${times.slice(0, -1).join(', ')} e ${times[times.length - 1]}` : times[0]
  return `Erro: limite de mensagens entre chats — no máximo ${LIMITS.interChatWindowMax} a cada ${win} s entre este chat e ${targetLabel} (janela móvel: cada mensagem, enviada ou recebida, deixa de contar ${win} s depois). As últimas foram às ${list}. A próxima pode ir em ${s} s (às ${clock(now + rate.waitMs)}). A mensagem NÃO foi enviada: se ainda for necessária, espere esse tempo (ex.: shell "sleep ${s}", se tiver) e chame send_to_chat de novo; se não for, responda normalmente.`
}

export interface WaitEdge {
  /** Chat que está aguardando a resposta. */
  from: string
  /** Chat cujo turno está sendo aguardado. */
  to: string
}

/**
 * `from` passar a aguardar `to` fecharia um ciclo de espera? (já existe um caminho to → … → from
 * entre as esperas em andamento — ex.: A aguarda B e B tenta aguardar A).
 */
export function wouldCreateWaitCycle(
  edges: readonly WaitEdge[],
  from: string,
  to: string
): boolean {
  if (from === to) return true
  const seen = new Set<string>([to])
  const stack = [to]
  while (stack.length) {
    const cur = stack.pop()!
    for (const e of edges) {
      if (e.from !== cur || seen.has(e.to)) continue
      if (e.to === from) return true
      seen.add(e.to)
      stack.push(e.to)
    }
  }
  return false
}

/**
 * Origem de uma mensagem entre chats no comando remoto `send` (protocolo ≥ 1.6.0, §8.6): o
 * remetente num dispositivo, o chat de destino executado em outro. O host grava a mensagem com
 * este meta (como na entrega local) e conta os saltos da cadeia; o texto continua com o cabeçalho.
 */
export interface InterChatSendMeta {
  kind: 'inter-chat'
  fromChatId: string
  fromSessionId?: string
  fromChatTitle: string
  interChatHops: number
}

const META_ID_MAX = 100
const META_TITLE_MAX = 200

/**
 * `payload.meta` de um `send` remoto → meta válido, ou null (ausente, outro `kind` ou malformado:
 * a mensagem segue como texto digitado — nunca recusa por causa do meta). Os saltos não têm teto
 * desde 1.27.0 (servem só para exibir); host ≤ 1.26.0 recusava acima de 3.
 */
export function parseInterChatSendMeta(v: unknown): InterChatSendMeta | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const m = v as Record<string, unknown>
  if (m.kind !== 'inter-chat') return null
  const id = (x: unknown): string | null =>
    typeof x === 'string' && x.trim() && x.length <= META_ID_MAX ? x.trim() : null
  const fromChatId = id(m.fromChatId)
  const hops = m.interChatHops
  if (!fromChatId || typeof hops !== 'number' || !Number.isInteger(hops) || hops < 1) return null
  const title = typeof m.fromChatTitle === 'string' ? m.fromChatTitle : ''
  const out: InterChatSendMeta = {
    kind: 'inter-chat',
    fromChatId,
    fromChatTitle: title.replace(/\s+/g, ' ').trim().slice(0, META_TITLE_MAX),
    interChatHops: hops
  }
  const sid = id(m.fromSessionId)
  if (sid) out.fromSessionId = sid
  return out
}
