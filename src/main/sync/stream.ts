// Streaming ao vivo (docs/SYNC_PROTOCOL.md §11): diferenças de draft no host e aplicação no
// controle remoto. Funções puras (testáveis).
import { randomUUID } from 'node:crypto'
import type { ApiMessage, StreamDraft } from '@shared/types'

export interface DraftState extends StreamDraft {
  streamId: string
}

export interface DraftDelta {
  sessionId: string
  streamId: string
  off: { content: number; reasoning: number }
  append: { content?: string; reasoning?: string }
  toolCalls?: { index: number; id?: string; name?: string; argsAppend?: string }[]
  /** Estado do bloco de raciocínio quando muda (desde 1.28.0) — ver `draftThinking`. */
  thinking?: 'open' | 'closed'
}

/**
 * Estado do bloco de raciocínio que vai no stream (`thinking`, desde 1.28.0): pelas marcas do
 * runner local (`reasoningStartedAt`/`reasoningEndedAt` — markReasoning, que conta o bloco sem
 * texto do `display: "omitted"`) ou o que já veio do stream. undefined = sem raciocínio.
 */
export function draftThinking(d: StreamDraft): 'open' | 'closed' | undefined {
  if (d.reasoningStartedAt != null) return d.reasoningEndedAt != null ? 'closed' : 'open'
  return d.thinking === 'open' || d.thinking === 'closed' ? d.thinking : undefined
}

/** `next` continua `prev` (a mesma resposta, só com mais texto/argumentos)? */
export function continuesDraft(prev: StreamDraft, next: StreamDraft): boolean {
  return (
    next.content.startsWith(prev.content) &&
    next.reasoning.startsWith(prev.reasoning) &&
    prev.toolCalls.every(
      (t, i) =>
        next.toolCalls[i] &&
        next.toolCalls[i].id === t.id &&
        next.toolCalls[i].arguments.startsWith(t.arguments)
    )
  )
}

/**
 * Diferença entre o último draft enviado e o atual. Se o atual não continua o anterior (nova
 * resposta do assistente), começa um `streamId` novo com off 0. `thinking` vai quando o estado do
 * bloco de raciocínio muda (o relógio do "Pensando…" no receptor é o dele).
 */
export function diffDraft(
  sessionId: string,
  prev: DraftState | null,
  next: StreamDraft
): { delta: DraftDelta | null; state: DraftState } {
  const continues = !!prev && continuesDraft(prev, next)
  const base: DraftState = continues
    ? prev!
    : { streamId: randomUUID(), content: '', reasoning: '', toolCalls: [] }
  const delta: DraftDelta = {
    sessionId,
    streamId: base.streamId,
    off: { content: base.content.length, reasoning: base.reasoning.length },
    append: {}
  }
  if (next.content.length > base.content.length)
    delta.append.content = next.content.slice(base.content.length)
  if (next.reasoning.length > base.reasoning.length)
    delta.append.reasoning = next.reasoning.slice(base.reasoning.length)
  const tcs: NonNullable<DraftDelta['toolCalls']> = []
  next.toolCalls.forEach((t, index) => {
    const old = base.toolCalls[index]
    if (!old) tcs.push({ index, id: t.id, name: t.name, argsAppend: t.arguments })
    else if (t.arguments.length > old.arguments.length || t.name !== old.name)
      tcs.push({
        index,
        ...(t.name !== old.name ? { name: t.name } : {}),
        argsAppend: t.arguments.slice(old.arguments.length)
      })
  })
  if (tcs.length) delta.toolCalls = tcs
  const thinking = draftThinking(next)
  if (thinking && thinking !== base.thinking) delta.thinking = thinking
  const state: DraftState = {
    streamId: base.streamId,
    content: next.content,
    reasoning: next.reasoning,
    toolCalls: next.toolCalls.map((t) => ({ ...t })),
    ...(thinking ? { thinking } : {})
  }
  const empty = !delta.append.content && !delta.append.reasoning && !tcs.length && !delta.thinking
  return { delta: empty && continues ? null : delta, state }
}

/** Aplica um delta; 'resync' = buraco (pedir snapshot). */
export function applyDraftDelta(cur: DraftState | null, d: DraftDelta): DraftState | 'resync' {
  let base: DraftState
  if (!cur || cur.streamId !== d.streamId) {
    if (d.off.content !== 0 || d.off.reasoning !== 0) return 'resync'
    base = { streamId: d.streamId, content: '', reasoning: '', toolCalls: [] }
  } else base = cur
  if (base.content.length !== d.off.content || base.reasoning.length !== d.off.reasoning)
    return 'resync'
  const toolCalls = base.toolCalls.map((t) => ({ ...t }))
  for (const t of d.toolCalls ?? []) {
    const old = toolCalls[t.index]
    if (!old) {
      if (t.index !== toolCalls.length) return 'resync'
      toolCalls.push({ id: t.id ?? '', name: t.name ?? '', arguments: t.argsAppend ?? '' })
    } else {
      if (t.id) old.id = t.id
      if (t.name) old.name = t.name
      old.arguments += t.argsAppend ?? ''
    }
  }
  // host < 1.28.0 não manda `thinking`; um valor desconhecido é ignorado
  const thinking = d.thinking === 'open' || d.thinking === 'closed' ? d.thinking : base.thinking
  return {
    streamId: d.streamId,
    content: base.content + (d.append.content ?? ''),
    reasoning: base.reasoning + (d.append.reasoning ?? ''),
    toolCalls,
    ...(thinking ? { thinking } : {})
  }
}

/** O draft como a tela (ou o `snapshot`) o vê: sem o `streamId` e sem as marcas do runner local. */
export const toStreamDraft = (d: DraftState): StreamDraft => ({
  content: d.content,
  reasoning: d.reasoning,
  toolCalls: d.toolCalls.map((t) => ({ ...t })),
  ...(d.thinking ? { thinking: d.thinking } : {})
})

/**
 * O draft de uma sessão do `snapshot` recebido, só com os campos do protocolo (§11): texto,
 * raciocínio, tool calls e `thinking` (desde 1.28.0). Marcas de relógio do host nunca passam — o
 * relógio do "Pensando…" é o de quem recebe. null = sem draft (ou ilegível).
 */
export function snapshotDraft(x: unknown): StreamDraft | null {
  if (!x || typeof x !== 'object') return null
  const d = x as Record<string, unknown>
  const str = (v: unknown): string => (typeof v === 'string' ? v : '')
  const toolCalls = (Array.isArray(d.toolCalls) ? d.toolCalls : [])
    .filter((t): t is Record<string, unknown> => !!t && typeof t === 'object')
    .map((t) => ({ id: str(t.id), name: str(t.name), arguments: str(t.arguments) }))
  const thinking = d.thinking === 'open' || d.thinking === 'closed' ? d.thinking : undefined
  return {
    content: str(d.content),
    reasoning: str(d.reasoning),
    toolCalls,
    ...(thinking ? { thinking } : {})
  }
}

/**
 * A mensagem `assistant` persistida é a resposta que este draft transmitia? (o texto gravado
 * continua o do draft — o último pedaço pode não ter ido pelo stream — e as tool calls batem).
 * Usado pelo controle remoto para trocar o draft encerrado pela mensagem sem buraco na tela.
 */
export function draftMatchesMessage(d: StreamDraft, m: ApiMessage): boolean {
  if (m.role !== 'assistant') return false
  if (!(m.content ?? '').startsWith(d.content)) return false
  const calls = m.tool_calls ?? []
  if (calls.length < d.toolCalls.length) return false
  return d.toolCalls.every((t, i) => !t.id || !calls[i].id || calls[i].id === t.id)
}

/**
 * Mensagem `assistant` gravada que o controle remoto já mostra (`at`: relógio do espelho;
 * `claimed`: ela trocou um draft quando chegou).
 */
export interface ShownMessage {
  message: ApiMessage
  at: number
  claimed?: boolean
}

/**
 * O draft é a resposta de uma mensagem que JÁ está na tela (chegou antes do `draft.end`, ou um
 * `snapshot` atrasado trouxe o draft de volta)? Mais estrito que `draftMatchesMessage` — que basta
 * para trocar o draft encerrado pela mensagem que chega —, porque aqui o draft some sem nada no
 * lugar: sem texto nem tool call, nunca; com tool calls, os ids precisam bater; só texto, só uma
 * mensagem que não trocou outro draft (a resposta seguinte pode repetir o texto da anterior) e com
 * o mesmo texto — ou um começo dele, se a mensagem chegou depois que o stream do draft começou
 * (`since`, no relógio de `at`).
 */
export function draftAlreadyShown(
  d: StreamDraft,
  shown: readonly ShownMessage[],
  since?: number
): boolean {
  if (!d.content.trim() && !d.toolCalls.length) return false
  return shown.some((s) => {
    if (!draftMatchesMessage(d, s.message)) return false
    if (d.toolCalls.length && d.toolCalls.every((t) => t.id)) return true
    if (s.claimed) return false
    if ((s.message.content ?? '') === d.content) return true
    return since != null && s.at >= since
  })
}
