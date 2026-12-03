// Janela de mensagens da conversa (src/renderer/src/lib/messageWindow.ts): o que fica montado ao
// abrir, ao rolar para cima/baixo, o teto e o deslocamento quando as compactadas são ocultadas.
// Rodar: node --import ./e2e/ts-hooks.mjs --test e2e/messageWindow.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  initialWindow,
  newerWindow,
  olderWindow,
  resolveWindow,
  trimToEnd,
  WINDOW_MAX,
  WINDOW_PAGE
} from '../src/renderer/src/lib/messageWindow.ts'

test('janela: abre com a última página, presa ao fim (as novas entram sozinhas)', () => {
  assert.deepEqual([WINDOW_PAGE, WINDOW_MAX], [40, 120])
  const w = initialWindow(220, 0)
  assert.deepEqual(resolveWindow(w, 220, 0), { start: 180, end: 220, attached: true })
  assert.deepEqual(resolveWindow(w, 225, 0), { start: 180, end: 225, attached: true })
  assert.deepEqual(resolveWindow(initialWindow(10, 0), 10, 0), {
    start: 0,
    end: 10,
    attached: true
  })
})

test('janela: subir monta de 40 em 40; passando de 120 solta do fim e desmonta as de baixo', () => {
  let w = initialWindow(220, 0)
  w = olderWindow(w, 220, 0)
  assert.deepEqual(resolveWindow(w, 220, 0), { start: 140, end: 220, attached: true })
  w = olderWindow(w, 220, 0)
  assert.deepEqual(resolveWindow(w, 220, 0), { start: 100, end: 220, attached: true })
  w = olderWindow(w, 220, 0)
  assert.deepEqual(resolveWindow(w, 220, 0), { start: 60, end: 180, attached: false })
  w = olderWindow(olderWindow(w, 220, 0), 220, 0)
  assert.deepEqual(resolveWindow(w, 220, 0), { start: 0, end: 120, attached: false })
  // descer volta: monta abaixo, desmonta acima, prende no fim ao chegar
  w = newerWindow(w, 220, 0)
  assert.deepEqual(resolveWindow(w, 220, 0), { start: 40, end: 160, attached: false })
  w = newerWindow(newerWindow(w, 220, 0), 220, 0)
  assert.deepEqual(resolveWindow(w, 220, 0), { start: 100, end: 220, attached: true })
  assert.equal(w.end, null, 'presa ao fim')
  // lá embaixo e grande: volta à última página (mesma referência quando não há o que tirar)
  const t = trimToEnd(w, 220, 0)
  assert.deepEqual(resolveWindow(t, 220, 0), { start: 180, end: 220, attached: true })
  assert.equal(trimToEnd(t, 220, 0), t)
  assert.equal(trimToEnd(olderWindow(initialWindow(220, 0), 220, 0), 300, 0).end, null)
})

test('janela: ocultar/mostrar as compactadas desloca os índices (as mesmas mensagens na tela)', () => {
  // 50 compactadas + 100 ativas; mostrando tudo, janela em [90, 150)
  const w = { start: 90, end: null, hidden: 0 }
  // ocultou as 50 antigas: a lista passa a ter 100 linhas — continua nas mesmas mensagens
  assert.deepEqual(resolveWindow(w, 100, 50), { start: 40, end: 100, attached: true })
  const detached = { start: 10, end: 60, hidden: 0 }
  assert.deepEqual(resolveWindow(detached, 100, 50), { start: 0, end: 10, attached: false })
  // mensagens apagadas: limites ajustados
  assert.deepEqual(resolveWindow({ start: 90, end: 140, hidden: 0 }, 20, 0), {
    start: 19,
    end: 20,
    attached: true
  })
})
