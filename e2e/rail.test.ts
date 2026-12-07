// Trilho do agente (src/renderer/src/lib/rail.ts): bolinhas (cheia no raciocínio e nas tools, vazada na
// chamada que começa com texto/arquivos), linha só entre a primeira e a última bolinha do trecho, faixa
// entre chamadas (tracejada quando a linha passa) e o rodapé do fim.
// Rodar: node --import ./e2e/ts-hooks.mjs --test e2e/rail.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  callLines,
  planRail,
  type BlockKind,
  type RailEntry
} from '../src/renderer/src/lib/rail.ts'

const call = (id: string, blocks: BlockKind[], extra: Partial<RailEntry> = {}): RailEntry => ({
  id,
  blocks,
  tools: blocks.some((k) => k === 'tool' || k === 'files'),
  ...extra
})
const brk = (id: string): RailEntry => ({ id, blocks: null, tools: false })
/** Desenho compacto: `•` bolinha, `○` vazada, `|` linha inteira, `^`/`v` meia linha, `.` nada. */
const draw = (kinds: BlockKind[], e: ReturnType<typeof planRail>, id: string): string => {
  const { lines, dashed } = callLines(kinds, e.get(id)!)
  const s = lines
    .map((l) =>
      l.dot ? `${l.up ? '^' : ''}${l.hollow ? '○' : '•'}${l.down ? 'v' : ''}` : l.up ? '|' : '.'
    )
    .join(' ')
  const after = e.get(id)!.after
  return after === 'gap' ? `${s} ${dashed ? '┊' : '_'}` : after === 'end' ? `${s} =` : s
}

test('turno com tools: linha da 1ª à última bolinha, faixa tracejada entre chamadas, resposta final sem linha', () => {
  const a: BlockKind[] = ['reasoning', 'text', 'tool', 'tool']
  const b: BlockKind[] = ['reasoning', 'tool']
  const c: BlockKind[] = ['reasoning', 'text']
  const p = planRail([brk('u'), call('a', a), call('b', b), call('c', c)], false)
  assert.equal(draw(a, p, 'a'), '•v | ^•v ^•v ┊')
  assert.equal(draw(b, p, 'b'), '^•v ^•v ┊')
  // o raciocínio da última chamada tem bolinha (a linha termina nele); o texto final fica sem linha
  assert.equal(draw(c, p, 'c'), '^• . =')
})

test('última chamada sem raciocínio: a resposta final abre com a bolinha vazada (a linha termina nela)', () => {
  const a: BlockKind[] = ['tool']
  const b: BlockKind[] = ['text']
  const p = planRail([call('a', a), call('b', b)], false)
  assert.equal(draw(a, p, 'a'), '•v ┊')
  assert.equal(draw(b, p, 'b'), '^○ =')
})

test('sem tool nenhuma: o raciocínio fica sem bolinha e sem linha', () => {
  const a: BlockKind[] = ['reasoning', 'text']
  const p = planRail([brk('u'), call('a', a)], false)
  assert.equal(p.get('a')!.marked, false)
  assert.equal(draw(a, p, 'a'), '. . =')
})

test('arquivos (present_file) no meio: sem bolinha, com a linha ao lado entre duas tools', () => {
  const a: BlockKind[] = ['tool', 'files', 'tool']
  const p = planRail([call('a', a), call('b', ['text'])], false)
  assert.equal(draw(a, p, 'a'), '•v | ^•v ┊')
  // chamada que começa com os arquivos: a vazada fica neles
  const f: BlockKind[] = ['files', 'tool']
  const q = planRail([call('x', ['tool']), call('f', f), call('y', ['text'])], false)
  assert.equal(draw(f, q, 'f'), '^○v ^•v ┊')
})

test('chamada que começa com texto: vazada no texto, a linha começa nele; texto depois do raciocínio sem bolinha', () => {
  const a: BlockKind[] = ['text', 'tool']
  const p = planRail([call('a', a), call('b', ['reasoning', 'text'])], false)
  assert.equal(draw(a, p, 'a'), '○v ^•v ┊')
  assert.equal(draw(['reasoning', 'text'], p, 'b'), '^• . =')
})

test('rodando: a faixa da última chamada já aparece, sem linha nem tracejado até a próxima chegar', () => {
  const a: BlockKind[] = ['reasoning', 'tool']
  const p = planRail([brk('u'), call('a', a)], true)
  assert.equal(draw(a, p, 'a'), '•v ^• _')
  // a próxima chamada começou (rascunho): a linha desce da tool e a faixa vira tracejada
  const d = planRail([brk('u'), call('a', a), call('draft', ['reasoning'], { draft: true })], false)
  assert.equal(draw(a, d, 'a'), '•v ^•v ┊')
  // parado / turno terminou sem resposta final: rodapé do fim, a linha termina na última tool
  const q = planRail([brk('u'), call('a', a)], false)
  assert.equal(draw(a, q, 'a'), '•v ^• =')
})

test('rascunho: liga com a chamada de cima e não tem faixa; o texto chegando já abre com a vazada', () => {
  const a: BlockKind[] = ['tool']
  const d1: BlockKind[] = ['text']
  const p1 = planRail([call('a', a), call('draft', d1, { draft: true, tools: false })], false)
  assert.equal(draw(a, p1, 'a'), '•v ┊')
  assert.equal(draw(d1, p1, 'draft'), '^○')
  // chegou uma tool no rascunho: a linha passa a seguir da vazada até a tool
  const d2: BlockKind[] = ['text', 'tool']
  const p2 = planRail([call('a', a), call('draft', d2, { draft: true })], false)
  assert.equal(draw(d2, p2, 'draft'), '^○v ^•')
  // 1ª chamada do turno ainda só com texto (sem tool no trecho): sem bolinha até a tool chegar
  const p3 = planRail([brk('u'), call('draft', d1, { draft: true, tools: false })], false)
  assert.equal(draw(d1, p3, 'draft'), '.')
})

test('mensagem sua no meio (fila) fecha o trecho: rodapé do fim antes dela', () => {
  const a: BlockKind[] = ['reasoning', 'tool']
  const p = planRail([call('a', a), brk('u2'), call('b', ['tool']), call('c', ['text'])], false)
  assert.equal(draw(a, p, 'a'), '•v ^• =')
  assert.equal(draw(['tool'], p, 'b'), '•v ┊')
  assert.equal(draw(['text'], p, 'c'), '^○ =')
})

test('chamada sem tools fecha o trecho mesmo sem nada entre ela e a próxima', () => {
  const p = planRail([call('a', ['text']), call('b', ['tool']), call('c', ['text'])], false)
  assert.equal(p.get('a')!.after, 'end')
  assert.equal(p.get('b')!.into, false)
})
