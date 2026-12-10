// Cabeçalho do raciocínio (MessageList → Reasoning): relógio do "Pensando… N s" guardado no store
// (sobrevive a remontagens e funciona no controle remoto, onde o draft não traz o relógio) e a
// formatação pt-BR de "Raciocínio · 12 s · 1,2 mil tokens". Puro — testes em e2e/chatUi.test.ts.
import type { StreamDraft } from '@shared/types'

/** Relógio do raciocínio de uma sessão enquanto o rascunho existe. */
export interface ReasoningClock {
  /** 1º delta de raciocínio ou abertura do bloco de raciocínio (epoch ms). */
  start: number
  /** 1º delta de conteúdo/tool call depois dele ou o fechamento do bloco ("Pensando…" acabou). */
  end?: number
}

/**
 * O rascunho tem raciocínio? O texto dele OU, sem texto (bloco de raciocínio da Messages API aberto
 * sem texto — `display: "omitted"` dos Claude ≥ 4.7), a marca de início do processo que roda o
 * stream ou o estado do bloco vindo do stream ao vivo (`thinking`, controle remoto — §11 1.28.0).
 */
export function draftHasReasoning(d: StreamDraft): boolean {
  return !!d.reasoning || d.reasoningStartedAt != null || d.thinking != null
}

/** A resposta já começou (texto, tool call) ou o bloco de raciocínio fechou: o "Pensando…" acabou. */
export function draftAnswering(d: StreamDraft): boolean {
  return (
    !!d.content || d.toolCalls.length > 0 || d.reasoningEndedAt != null || d.thinking === 'closed'
  )
}

/**
 * Próximo relógio a cada evento `draft`. Prefere as marcas do processo que roda o stream (o draft
 * local traz `reasoningStartedAt`/`reasoningEndedAt`); sem elas (controle remoto, ou rascunho de
 * antes de recarregar), usa `now` — a hora em que o raciocínio (ou o `thinking` do stream) apareceu
 * aqui e a hora em que ele acabou. Devolve o MESMO objeto quando nada muda (o store não
 * re-renderiza à toa).
 */
export function nextReasoningClock(
  prev: ReasoningClock | undefined,
  draft: StreamDraft | null,
  now: number
): ReasoningClock | undefined {
  if (!draft || !draftHasReasoning(draft)) return undefined
  const start = draft.reasoningStartedAt ?? prev?.start ?? now
  const end = draftAnswering(draft)
    ? (draft.reasoningEndedAt ?? prev?.end ?? Math.max(now, start))
    : undefined
  if (prev && prev.start === start && prev.end === end) return prev
  return end != null ? { start, end } : { start }
}

/**
 * `next` continua o rascunho `prev` (a mesma resposta, só com mais texto/argumentos)? A mesma regra
 * do `continuesDraft` do sync (main/sync/stream.ts, que o renderer não importa).
 */
export function draftContinues(prev: StreamDraft, next: StreamDraft): boolean {
  return (
    next.content.startsWith(prev.content) &&
    next.reasoning.startsWith(prev.reasoning) &&
    prev.toolCalls.every(
      (t, i) =>
        !!next.toolCalls[i] &&
        next.toolCalls[i].id === t.id &&
        next.toolCalls[i].arguments.startsWith(t.arguments)
    )
  )
}

/**
 * Relógio a cada evento `draft` da sessão (store). O guardado só continua na MESMA resposta: depois
 * de um fim de stream (o rascunho já saiu da tela, ou veio `draft: null` e ele está segurado —
 * `ended`) ou de um rascunho que não continua o da tela (outra resposta: o controle remoto troca um
 * encerrado pelo seguinte sem `null` no meio), começa de novo. O draft remoto não traz marcas: o
 * relógio guardado era o único início, e o "Pensando…" de uma resposta herdava o de uma anterior.
 */
export function draftEventClock(input: {
  /** Relógio guardado da sessão. */
  clock: ReasoningClock | undefined
  /** Rascunho na tela antes do evento. */
  shown: StreamDraft | null | undefined
  /** O rascunho da tela é um encerrado segurado (o `draft: null` dele já veio). */
  ended: boolean
  draft: StreamDraft | null
  now: number
}): ReasoningClock | undefined {
  const { shown, draft } = input
  const same = !input.ended && !!shown && !!draft && draftContinues(shown, draft)
  return nextReasoningClock(same ? input.clock : undefined, draft, input.now)
}

const trimZero = (s: string): string => s.replace(/,0$/, '')

/** Contagem compacta pt-BR: 850 · 1,2 mil · 12,3 mil · 123 mil · 1,2 mi. */
export function formatCountPt(n: number): string {
  const v = Math.max(0, Math.round(n))
  if (v < 1000) return String(v)
  if (v < 100_000) return `${trimZero((v / 1000).toFixed(1).replace('.', ','))} mil`
  if (v < 1_000_000) return `${Math.round(v / 1000)} mil`
  return `${trimZero((v / 1_000_000).toFixed(1).replace('.', ','))} mi`
}

/** Duração curta pt-BR: <1 s · 8 s · 1 min 5 s · 2 min. */
export function formatSecondsPt(ms: number): string {
  if (ms < 1000) return '<1 s'
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  const r = s % 60
  return r ? `${m} min ${r} s` : `${m} min`
}

/**
 * Partes do cabeçalho do raciocínio.
 *  - pensando (`live`): "Pensando…" + "8 s" (a partir de 1 s);
 *  - concluído: "Raciocínio" + duração (se conhecida) + "1,2 mil tokens" (se o provedor informou).
 */
export function reasoningHeader(opts: {
  live?: boolean
  elapsedMs?: number
  durationMs?: number
  tokens?: number
}): { label: string; details: string[] } {
  if (opts.live) {
    const e = opts.elapsedMs
    return { label: 'Pensando…', details: e != null && e >= 1000 ? [formatSecondsPt(e)] : [] }
  }
  const details: string[] = []
  if (opts.durationMs != null && opts.durationMs > 0) details.push(formatSecondsPt(opts.durationMs))
  if (opts.tokens != null && opts.tokens > 0)
    details.push(`${formatCountPt(opts.tokens)} ${opts.tokens === 1 ? 'token' : 'tokens'}`)
  return { label: 'Raciocínio', details }
}
