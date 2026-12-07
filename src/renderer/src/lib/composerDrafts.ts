// Rascunho do composer por sessão (só nesta execução, em memória). Ver SPEC.md → "Composer".
// Trocar de chat (ou de sessão: cada subagente tem o seu composer) desmonta o composer — o
// `ChatView` tem `key` = sessão — e o texto, que é estado local dele, sumiria. O composer guarda o
// rascunho ao desmontar e lê ao montar; anexos e skills escolhidas já ficam no store por sessão
// (`pendingAttachments`/`pendingSkills`). Funções puras sobre um Map do módulo (sem React/store).

/** Texto do campo e o que acompanha ele. */
export interface ComposerDraft {
  text: string
  /** O texto tem trecho ditado: a mensagem enviada leva `meta.voice` (mic no balão). */
  dictated: boolean
  /** Cursor/seleção ao sair (ausente: o cursor volta no fim; seleção volta como cursor — draftSelection). */
  selection?: { start: number; end: number; direction: 'forward' | 'backward' | 'none' }
  /** Rolagem do campo (texto maior que o máximo de linhas). */
  scrollTop?: number
}

const drafts = new Map<string, ComposerDraft>()

/** Rascunho guardado da sessão (não tira: o composer regrava ao desmontar). */
export function composerDraft(sessionId: string): ComposerDraft | undefined {
  return drafts.get(sessionId)
}

/** Guarda o rascunho da sessão; campo vazio (ex.: acabou de enviar) apaga o guardado. */
export function saveComposerDraft(sessionId: string, draft: ComposerDraft): void {
  if (!draft.text) drafts.delete(sessionId)
  else drafts.set(sessionId, { ...draft, dictated: draft.dictated && !!draft.text.trim() })
}

/** Sessões apagadas (chat apagado, subagente removido): os rascunhos saem junto. */
export function dropComposerDrafts(sessionIds: Iterable<string>): void {
  for (const id of sessionIds) drafts.delete(id)
}

/**
 * Cursor a pôr de volta no campo (`null`: fica no fim). Uma SELEÇÃO guardada volta como cursor na
 * ponta onde ele estava (o fim; o início numa seleção feita para trás) — nunca como seleção: no
 * Linux com IME (fcitx5/IBus), o campo novo ganha o foco e o IME manda um preedit vazio, que o
 * Chromium aplica apagando o texto selecionado (InputMethodAuraLinux → SetCompositionText(''); o
 * `beforeinput` dele não é cancelável de fato). O texto voltava sem o trecho selecionado.
 */
export function draftSelection(
  draft: ComposerDraft | undefined,
  text: string
): ComposerDraft['selection'] | null {
  const sel = draft?.selection
  if (!sel || draft.text !== text) return null
  const clamp = (n: number): number =>
    Math.max(0, Math.min(Number.isFinite(n) ? n : 0, text.length))
  const start = clamp(sel.start)
  const end = Math.max(start, clamp(sel.end))
  const caret = sel.direction === 'backward' ? start : end
  return { start: caret, end: caret, direction: 'none' }
}
