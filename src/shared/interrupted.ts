// Aviso de interrupção (pedido do usuário 2026-12-07): depois de uma parada manual no meio do turno
// (Parar, ⚡ enviar agora, parar um subagente, controle remoto…) o modelo fica sabendo, na request
// seguinte, que a resposta ou o turno dele foi cortado. O aviso é DERIVADO do que já fica gravado —
// `meta.interrupted` na resposta do assistente (o parcial, ou o MARCADOR quando a parada veio antes
// de qualquer texto) e os resultados `kind: 'tool-cancelled'` das tools que não terminaram — e só
// existe na CÓPIA enviada ao modelo: o conteúdo salvo das mensagens do usuário não muda. Vai no começo
// da 1ª mensagem do usuário depois do trecho interrompido (como as notas da chamada de voz —
// `withCallNotes`), um aviso por trecho; o marcador nunca vai como mensagem. Protocolo 1.21.0,
// §4.3.8 "Interrupção pelo usuário". Puro: o main (`sentMessages`) e o celular (vendorado) usam o
// mesmo. Ver SPEC.md → "Runner → Aviso de interrupção".
import type { ApiMessage, ContentPart, MessageMeta, StoredMessage } from './types'

/** Texto EXATO que vai ao modelo (parte de texto separada no começo; em texto, + linha em branco). */
export const INTERRUPT_NOTICE = '[Interrompido manualmente pelo usuário]'

type Msg = Pick<StoredMessage, 'message' | 'meta'>

/**
 * O meta do marcador da parada antes de qualquer texto (§4.3.8). Junto com o `model`/tempo/raciocínio
 * da resposta que foi cortada, quando há.
 */
export const INTERRUPT_MARKER_META = {
  interrupted: true,
  kind: 'interrupt-notice'
} as const satisfies MessageMeta

/**
 * O marcador gravado: uma resposta do assistente cujo `content` é o próprio aviso — um app < 1.21.0
 * que hospede o chat a manda ao modelo (nunca vazia: alguns provedores recusam) e a mostra como texto.
 * O raciocínio que houve até a parada fica junto (só exibição).
 */
export function interruptMarkerMessage(reasoning?: string): ApiMessage {
  return {
    role: 'assistant',
    content: INTERRUPT_NOTICE,
    ...(reasoning?.trim() ? { reasoning } : {})
  }
}

/** O marcador da parada antes do texto (`kind: 'interrupt-notice'` numa resposta sem tool calls). */
export function isInterruptMarker(m: Msg): boolean {
  const a = m.message
  return a.role === 'assistant' && m.meta?.kind === 'interrupt-notice' && !a.tool_calls?.length
}

/**
 * Resposta interrompida sem nada próprio: o marcador, ou a resposta vazia (`interrupted`, sem texto,
 * sem tool calls, sem `native`) que escritores antigos poderiam ter gravado. Nunca vai na request; a
 * tela mostra só a marca "Interrompida pelo usuário" e o raciocínio, nunca o `content`.
 */
export function isEmptyInterrupted(m: Msg): boolean {
  if (isInterruptMarker(m)) return true
  const a = m.message
  if (a.role !== 'assistant' || !m.meta?.interrupted) return false
  if (a.tool_calls?.length || a.native) return false
  // `unknown`: o registro de outro app pode trazer parts
  const c: unknown = a.content
  return c == null || (typeof c === 'string' ? !c.trim() : Array.isArray(c) && !c.length)
}

/**
 * Fim de cada trecho interrompido (índices em `messages`): uma resposta do assistente e os
 * resultados de tool logo depois dela, quando a resposta tem `interrupted` ou algum resultado é
 * `tool-cancelled`. O aviso vale depois do último item do trecho.
 */
export function interruptEnds(messages: readonly Msg[]): number[] {
  const out: number[] = []
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].message.role !== 'assistant') continue
    let j = i + 1
    while (j < messages.length && messages[j].message.role === 'tool') j++
    const cut =
      !!messages[i].meta?.interrupted ||
      isInterruptMarker(messages[i]) ||
      messages.slice(i + 1, j).some((t) => t.meta?.kind === 'tool-cancelled')
    if (cut) out.push(j - 1)
    i = j - 1
  }
  return out
}

/** O aviso no começo do conteúdo de uma mensagem do usuário (cópia). */
function withNotice(m: StoredMessage): StoredMessage {
  const c = m.message.content
  const content: string | ContentPart[] =
    typeof c === 'string' || c == null
      ? c
        ? `${INTERRUPT_NOTICE}\n\n${c}`
        : INTERRUPT_NOTICE
      : [{ type: 'text', text: INTERRUPT_NOTICE }, ...c]
  return { ...m, message: { role: 'user', content } }
}

function apply(
  messages: StoredMessage[],
  carried: boolean
): { out: StoredMessage[]; pending: boolean } {
  const ends = new Set(interruptEnds(messages))
  let pending = carried
  let changed = false
  const out: StoredMessage[] = []
  messages.forEach((m, i) => {
    const role = m.message.role
    // a fronteira de compactação não leva o aviso: ele passa para a mensagem seguinte
    if (pending && role === 'user' && m.meta?.kind !== 'compaction') {
      out.push(withNotice(m))
      pending = false
      changed = true
    } else {
      // outra resposta antes de uma mensagem do usuário: o aviso não tem mais onde ficar
      if (role === 'assistant') pending = false
      if (isEmptyInterrupted(m)) changed = true
      else out.push(m)
    }
    if (ends.has(i)) pending = true
  })
  return { out: changed ? out : messages, pending }
}

/**
 * Histórico que vai ao modelo (fronteira em diante, sem as só de exibição) → a cópia com o aviso no
 * começo da 1ª mensagem do usuário depois de cada trecho interrompido, e sem o marcador (nem a
 * resposta vazia interrompida antiga — `isEmptyInterrupted`). `carried` = o trecho interrompido ficou logo antes da fronteira de compactação (o
 * aviso vai na 1ª mensagem do usuário depois dela). Trecho no fim, sem mensagem depois (a request
 * da chamada de voz que retoma o turno, a pré-visualização logo depois de parar): sem aviso — ele
 * entra na próxima mensagem. Nunca altera a entrada; mesma referência quando nada muda.
 */
export function withInterruptNotices(messages: StoredMessage[], carried = false): StoredMessage[] {
  return apply(messages, carried).out
}

/** O histórico termina num trecho interrompido cujo aviso ainda não tem mensagem onde ir. */
export function interruptPending(messages: StoredMessage[], carried = false): boolean {
  return apply(messages, carried).pending
}

/**
 * Parada manual no meio do turno sem nada gravado que a registre — a parada veio pensando, entre
 * uma chamada e outra (as tools já tinham terminado) ou compactando: o caminho (sem as só de
 * exibição) termina numa mensagem do usuário ou em resultados de tool de um trecho que não foi
 * cortado. Aí o host grava o marcador (`interruptMarkerMessage` + `INTERRUPT_MARKER_META`; o aviso
 * sai dele). Termina numa
 * resposta (interrompida ou completa) ou num trecho já cortado: nada a gravar.
 */
export function needsInterruptMark(sent: readonly Msg[]): boolean {
  const last = sent[sent.length - 1]
  if (!last) return false
  const role = last.message.role
  if (role === 'user') return true
  if (role !== 'tool') return false
  const ends = interruptEnds(sent)
  return ends[ends.length - 1] !== sent.length - 1
}
