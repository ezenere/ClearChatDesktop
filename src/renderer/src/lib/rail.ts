// Trilho do trabalho do agente (DESIGN §6 "Trilho") — a parte pura, sem React (o celular usa a mesma,
// vendorada). Cada resposta do agente é uma CHAMADA ao modelo: raciocínio · texto · tools, nessa ordem,
// cada parte opcional. As chamadas seguidas de um turno formam um TRECHO (uma chamada sem tools, ou
// qualquer outra coisa na conversa — mensagem sua, cartão, erro —, fecha o trecho).
//
// Regras (pedido do usuário 2026-12-06):
// - bolinha cheia no raciocínio e nas tools; toda chamada começa numa bolinha: a que começa com texto
//   ou arquivos (sem raciocínio) ganha uma bolinha VAZADA nesse primeiro bloco — inclusive a resposta
//   final. Tudo isso só quando o trecho tem alguma tool (raciocínio + resposta, sem tool nenhuma,
//   fica sem trilho);
// - a linha vai da primeira à última bolinha do trecho: o texto e os arquivos entre elas ficam com a
//   linha ao lado; o que vem depois da última (o resto da resposta final) fica sem linha;
// - depois de cada chamada que não fecha o trecho, uma faixa com as informações dela (modelo · tokens ·
//   custo · tempo · hora) — tracejada quando a linha passa por ali; a última chamada do trecho tem o
//   rodapé de sempre.

export type BlockKind = 'reasoning' | 'tool' | 'text' | 'files' | 'note' | 'error'

/** Uma linha da conversa, na ordem em que aparece. */
export interface RailEntry {
  id: string
  /** Blocos da chamada (na ordem do desenho); `null` = não é uma chamada: fecha o trecho. */
  blocks: readonly BlockKind[] | null
  /** A chamada pediu tools (o agente segue depois dos resultados). */
  tools: boolean
  /** Rascunho (resposta ainda chegando): sem faixa nem rodapé depois. */
  draft?: boolean
}

/** O lugar de uma chamada no trilho. */
export interface CallRail {
  /** O trecho tem alguma tool: raciocínio e o 1º texto/arquivos de cada chamada ganham bolinha. */
  marked: boolean
  /** Há bolinha antes desta chamada no trecho: a linha chega de cima. */
  into: boolean
  /**
   * Há bolinha depois desta chamada no trecho: a linha segue. Só o que já está na tela conta — com o
   * agente rodando e nada ainda abaixo da última tool, a linha não desce (pedido do usuário 2026-12-06).
   */
  out: boolean
  /**
   * Depois da chamada: `gap` = faixa entre ela e a próxima do trecho (informações da chamada);
   * `end` = rodapé do fim do trecho; `none` = rascunho.
   */
  after: 'gap' | 'end' | 'none'
}

/** Chamada fora de qualquer trecho conhecido (sem plano): sem linha, rodapé no fim. */
export const SOLO_RAIL: CallRail = { marked: false, into: false, out: false, after: 'end' }

/** Bloco que abre a chamada com a fala (texto ou arquivos): bolinha vazada num trecho com tools. */
const SPEECH: ReadonlySet<BlockKind> = new Set<BlockKind>(['text', 'files'])

/**
 * Bolinha do bloco `i` de uma chamada: `full` (tool, raciocínio), `hollow` (o 1º bloco, texto ou
 * arquivos) ou nenhuma. Raciocínio e fala só num trecho com tools (`marked`).
 */
export function dotOf(
  kinds: readonly BlockKind[],
  i: number,
  marked: boolean
): 'full' | 'hollow' | null {
  const k = kinds[i]
  if (k === 'tool') return 'full'
  if (!marked) return null
  if (k === 'reasoning') return 'full'
  return i === 0 && SPEECH.has(k) ? 'hollow' : null
}

const hasDot = (kinds: readonly BlockKind[], marked: boolean): boolean =>
  kinds.some((_, i) => dotOf(kinds, i, marked) !== null)

/**
 * Plano do trilho de uma conversa. `pending` = o agente segue depois da última chamada gravada (a
 * sessão está rodando e ainda não há rascunho): a faixa dela (hora, informações) já aparece — nada
 * pula depois —, mas sem linha nem tracejado até a próxima chamada chegar.
 */
export function planRail(entries: readonly RailEntry[], pending: boolean): Map<string, CallRail> {
  const out = new Map<string, CallRail>()
  let run: RailEntry[] = []
  const flush = (tail: boolean): void => {
    if (!run.length) return
    const last = run[run.length - 1]
    const goesOn = pending && tail && last.tools && !last.draft
    const marked = run.some((c) => c.blocks!.includes('tool'))
    const dots = run.map((c) => hasDot(c.blocks!, marked))
    run.forEach((c, i) => {
      const lastOne = i === run.length - 1
      out.set(c.id, {
        marked,
        into: dots.slice(0, i).some(Boolean),
        out: dots.slice(i + 1).some(Boolean),
        after: c.draft ? 'none' : !lastOne || goesOn ? 'gap' : 'end'
      })
    })
    run = []
  }
  entries.forEach((e, i) => {
    if (!e.blocks) {
      flush(false)
      return
    }
    run.push(e)
    // chamada sem tools (ou o rascunho) fecha o trecho
    if (!e.tools || e.draft) flush(i === entries.length - 1)
  })
  flush(true)
  return out
}

/** A linha de um bloco: do topo até a bolinha (`up`) e da bolinha até o fim (`down`). */
export interface BlockLine {
  dot: boolean
  /** Bolinha vazada (a chamada começa com a fala: texto ou arquivos). */
  hollow: boolean
  /** Bloco sem bolinha: `up` e `down` andam juntos (a linha passa inteira ao lado dele). */
  up: boolean
  down: boolean
}

/** As linhas dos blocos de uma chamada e se a faixa depois dela é tracejada. */
export function callLines(
  kinds: readonly BlockKind[],
  rail: CallRail
): { lines: BlockLine[]; dashed: boolean } {
  const kind = kinds.map((_, i) => dotOf(kinds, i, rail.marked))
  const dot = kind.map((d) => d !== null)
  // há bolinha depois do bloco i (nesta chamada ou adiante no trecho)
  const after: boolean[] = []
  let later = rail.out
  for (let i = kinds.length - 1; i >= 0; i--) {
    after[i] = later
    later = later || dot[i]
  }
  let before = rail.into
  const lines = kinds.map((_, i) => {
    const line: BlockLine = dot[i]
      ? { dot: true, hollow: kind[i] === 'hollow', up: before, down: after[i] }
      : { dot: false, hollow: false, up: before && after[i], down: before && after[i] }
    before = before || dot[i]
    return line
  })
  return { lines, dashed: rail.after === 'gap' && before && rail.out }
}
