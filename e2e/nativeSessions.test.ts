// Ao apagar uma sessão ou um chat do ClearChat, as sessões nativas dos motores (o JSONL do Claude
// Code, a conversa do Antigravity) saem junto — pedido do usuário 2026-12-08, item B1. Os ids são
// lidos ANTES do `ON DELETE CASCADE` (a linha de `engine_sessions` some com a sessão). Repositório
// real (db.ts/repo.ts) com o módulo `electron` trocado por um stub, banco e HOME num diretório
// temporário: nada em ~/.claude de verdade. Cobre os três caminhos de exclusão do banco — apagar
// sessão (`sessionsRepo.delete`, usado por apagar subagente/mensagem), apagar chat (`chatsRepo.delete`)
// e o tombstone do sync (`deleteLocal`) —, a ordem (depois do cascade), a árvore de subagentes, a falha
// do apagador sem quebrar a exclusão e a varredura de órfãs com o `engine_sessions` real.
// Rodar: npm run test:unit
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'

const TMP = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-native-'))
process.env.CLEARCHAT_TEST_USERDATA = TMP
const ELECTRON_STUB =
  'data:text/javascript,' +
  encodeURIComponent(`
export const app = { getPath: () => process.env.CLEARCHAT_TEST_USERDATA, getVersion: () => '0.0.0', isPackaged: false }
export default { app }
`)
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === 'electron') return { url: ELECTRON_STUB, shortCircuit: true }
    return next(spec, ctx)
  }
})

/** A pasta de sessões do "motor" deste teste (dentro do HOME temporário). */
const PROJECTS = join(TMP, 'home', '.claude', 'projects', '-tmp-engine')
const OTHER = join(TMP, 'home', '.claude', 'projects', '-tmp-outro-projeto')
const U = (n: number): string =>
  `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`

type Mods = {
  repo: typeof import('../src/main/repo.ts')
  cursors: typeof import('../src/main/engines/cursorRepo.ts')
  native: typeof import('../src/main/engines/nativeSessions.ts')
  sessions: typeof import('../src/main/engines/claudeSessions.ts')
  records: typeof import('../src/main/sync/records.ts')
  db: typeof import('../src/main/db.ts')
}
let m: Mods
before(async () => {
  m = {
    repo: await import('../src/main/repo.ts'),
    cursors: await import('../src/main/engines/cursorRepo.ts'),
    native: await import('../src/main/engines/nativeSessions.ts'),
    sessions: await import('../src/main/engines/claudeSessions.ts'),
    records: await import('../src/main/sync/records.ts'),
    db: await import('../src/main/db.ts')
  }
  mkdirSync(PROJECTS, { recursive: true })
  mkdirSync(OTHER, { recursive: true })
})
after(() => {
  m?.native.setNativeSessionRemover(null)
  m?.db.closeDb()
  rmSync(TMP, { recursive: true, force: true })
})

/** O apagador do app (janitor.ts), sem o Electron: o JSONL do Claude Code; o resto só é anotado. */
const removed: { engine: string; id: string; rowsLeft: number }[][] = []
function installRemover(): void {
  m.native.setNativeSessionRemover((refs) => {
    // chamado DEPOIS da exclusão: as linhas de engine_sessions dessas sessões já foram
    const left = m.db
      .getDb()
      .prepare('SELECT COUNT(*) AS n FROM engine_sessions WHERE native_session_id = ?')
    removed.push(refs.map((r) => ({ ...r, rowsLeft: (left.get(r.id) as { n: number }).n })))
    const used = m.native.usedNativeIds(m.db.getDb())
    for (const r of refs)
      if (r.engine === 'claude-code' && !used.has(r.id))
        m.sessions.removeClaudeSession(PROJECTS, r.id)
  })
}

/** A entrega ao apagador roda no ciclo seguinte (depois da transação em que o DELETE aconteceu). */
const tick = (): Promise<void> => new Promise((r) => setImmediate(r))

/** JSONL + pasta `<id>/tool-results` da sessão nativa. */
function nativeFiles(id: string): void {
  writeFileSync(join(PROJECTS, `${id}.jsonl`), '{"type":"user"}\n')
  mkdirSync(join(PROJECTS, id, 'tool-results'), { recursive: true })
  writeFileSync(join(PROJECTS, id, 'tool-results', 'r.txt'), 'resultado')
}
const hasNative = (id: string): boolean =>
  existsSync(join(PROJECTS, `${id}.jsonl`)) || existsSync(join(PROJECTS, id))

/** Chat com a principal, um subagente e um neto, cada um com a sua sessão nativa. */
function tree(base: number): {
  chatId: string
  main: string
  sub: string
  grand: string
  ids: { main: string; sub: string; grand: string }
} {
  const { chat, session } = m.repo.chatsRepo.create({ title: `chat ${base}` })
  const mk = (parent: string, depth: 1 | 2): string =>
    m.repo.sessionsRepo.create({
      chatId: chat.id,
      parentSessionId: parent,
      parentToolCallId: `call_${base}_${depth}`,
      depth,
      model: 'm',
      title: `sub ${depth}`,
      task: 't',
      status: 'idle'
    }).id
  const sub = mk(session.id, 1)
  const grand = mk(sub, 2)
  const ids = { main: U(base), sub: U(base + 1), grand: U(base + 2) }
  for (const [sid, nid] of [
    [session.id, ids.main],
    [sub, ids.sub],
    [grand, ids.grand]
  ] as const) {
    m.cursors.engineCursors.set(sid, {
      engine: 'claude-code',
      nativeSessionId: nid,
      lastMessageId: 'x'
    })
    nativeFiles(nid)
  }
  return { chatId: chat.id, main: session.id, sub, grand, ids }
}

test('apagar uma sessão (subagente): o JSONL e a pasta dela e dos descendentes saem; os do resto ficam', async () => {
  installRemover()
  const t = tree(100)
  const other = tree(200)
  removed.length = 0
  m.repo.sessionsRepo.delete(t.sub)
  await tick()
  assert.equal(removed.length, 1)
  assert.deepEqual(removed[0].map((r) => r.id).sort(), [t.ids.sub, t.ids.grand].sort())
  assert.ok(
    removed[0].every((r) => r.rowsLeft === 0),
    'chamado depois do cascade (as linhas já tinham sumido: os ids foram lidos antes)'
  )
  assert.ok(!hasNative(t.ids.sub) && !hasNative(t.ids.grand))
  assert.ok(hasNative(t.ids.main), 'a principal fica')
  assert.ok(hasNative(other.ids.main) && hasNative(other.ids.sub), 'outro chat fica')
  assert.equal(m.repo.sessionsRepo.get(t.grand), null, 'o cascade levou o neto')
})

test('apagar um chat: as sessões nativas de TODAS as sessões dele saem', async () => {
  installRemover()
  const t = tree(300)
  const other = tree(400)
  removed.length = 0
  m.repo.chatsRepo.delete(t.chatId)
  await tick()
  assert.deepEqual(
    removed
      .flat()
      .map((r) => r.id)
      .sort(),
    [t.ids.main, t.ids.sub, t.ids.grand].sort()
  )
  for (const id of Object.values(t.ids)) assert.ok(!hasNative(id), id)
  for (const id of Object.values(other.ids)) assert.ok(hasNative(id), `outro chat: ${id}`)
})

test('tombstone do sync (deleteLocal): sessão e chat apagados também levam o JSONL', async () => {
  installRemover()
  const t = tree(500)
  const u = tree(600)
  removed.length = 0
  m.records.deleteLocal(m.db.getDb(), 'session', t.sub)
  await tick()
  assert.ok(!hasNative(t.ids.sub) && !hasNative(t.ids.grand))
  assert.ok(hasNative(t.ids.main))
  m.records.deleteLocal(m.db.getDb(), 'chat', u.chatId)
  await tick()
  for (const id of Object.values(u.ids)) assert.ok(!hasNative(id), id)
  // chat que não existe: nada a apagar, nada chamado
  const n = removed.length
  m.records.deleteLocal(m.db.getDb(), 'chat', 'nao-existe')
  m.records.deleteLocal(m.db.getDb(), 'session', 'nao-existe')
  await tick()
  assert.equal(removed.length, n)
})

test('melhor esforço: o apagador que lança (ou rejeita) não quebra a exclusão', async () => {
  const t = tree(700)
  const errors: unknown[][] = []
  const orig = console.error
  console.error = (...a: unknown[]): void => void errors.push(a)
  try {
    m.native.setNativeSessionRemover(() => {
      throw new Error('disco cheio')
    })
    m.repo.sessionsRepo.delete(t.sub) // não lança
    assert.equal(m.repo.sessionsRepo.get(t.sub), null)
    m.native.setNativeSessionRemover(() => Promise.reject(new Error('negado')))
    m.repo.chatsRepo.delete(t.chatId) // não lança
    assert.equal(m.repo.chatsRepo.get(t.chatId), null)
    await new Promise((r) => setTimeout(r, 20))
  } finally {
    console.error = orig
  }
  assert.ok(errors.length >= 2, 'o erro foi registrado, não engolido em silêncio')
  // sem apagador ligado: exclusão normal, nada apagado
  m.native.setNativeSessionRemover(null)
  const t2 = tree(800)
  m.repo.chatsRepo.delete(t2.chatId)
  assert.equal(m.repo.chatsRepo.get(t2.chatId), null)
  assert.ok(hasNative(t2.ids.main), 'sem apagador, o arquivo fica (a varredura pega depois)')
})

test('o id de uma sessão nativa que outra sessão ainda usa fica (compartilhado)', async () => {
  installRemover()
  const t = tree(900)
  const u = tree(950)
  // a principal do outro chat aponta para a mesma sessão nativa do subagente
  m.cursors.engineCursors.set(u.main, {
    engine: 'claude-code',
    nativeSessionId: t.ids.sub,
    lastMessageId: 'x'
  })
  m.repo.sessionsRepo.delete(t.sub)
  await tick()
  assert.ok(hasNative(t.ids.sub), 'ainda em uso: fica')
  assert.ok(!hasNative(t.ids.grand))
})

test('transação que volta atrás (o aplicador do sync apaga dentro de uma): nada é apagado do disco', async () => {
  installRemover()
  const t = tree(1300)
  const db = m.db.getDb()
  assert.throws(
    () =>
      db.transaction(() => {
        m.records.deleteLocal(db, 'session', t.sub)
        throw new Error('lote desfeito')
      })(),
    /lote desfeito/
  )
  await tick()
  assert.ok(m.repo.sessionsRepo.get(t.sub), 'a sessão voltou')
  assert.ok(hasNative(t.ids.sub) && hasNative(t.ids.grand), 'os arquivos ficam: as linhas voltaram')
  // e, confirmada, apaga
  m.records.deleteLocal(db, 'session', t.sub)
  await tick()
  assert.ok(!hasNative(t.ids.sub) && !hasNative(t.ids.grand))
})

test('varredura de início com o engine_sessions real: órfãos velhos saem; os usados, os novos e outros projetos ficam', async () => {
  const { utimesSync } = await import('node:fs')
  const t = tree(1000)
  const old = new Date(Date.now() - 5 * 3_600_000)
  const orphanOld = U(1100)
  const orphanNew = U(1101)
  nativeFiles(orphanOld)
  nativeFiles(orphanNew)
  for (const p of [
    join(PROJECTS, `${orphanOld}.jsonl`),
    join(PROJECTS, orphanOld, 'tool-results', 'r.txt'),
    join(PROJECTS, orphanOld, 'tool-results'),
    join(PROJECTS, orphanOld),
    // as da árvore (usadas) também são velhas: só o engine_sessions as protege
    ...Object.values(t.ids).map((id) => join(PROJECTS, `${id}.jsonl`))
  ])
    utimesSync(p, old, old)
  writeFileSync(join(OTHER, `${U(1200)}.jsonl`), 'projeto do usuário')
  utimesSync(join(OTHER, `${U(1200)}.jsonl`), old, old)

  const freed = m.sessions.sweepClaudeSessions({
    projectsDir: PROJECTS,
    keep: m.native.usedNativeIds(m.db.getDb())
  })
  assert.ok(freed.files >= 1)
  assert.ok(!hasNative(orphanOld), 'órfão velho saiu (jsonl e pasta)')
  assert.ok(hasNative(orphanNew), 'órfão de agora fica (turno em andamento)')
  for (const id of Object.values(t.ids)) assert.ok(hasNative(id), `em uso: ${id}`)
  assert.ok(existsSync(join(OTHER, `${U(1200)}.jsonl`)), 'outro projeto intocado')
})

test('nativeRefs*: banco sem a tabela engine_sessions (esquema antigo) = nada a apagar, sem lançar', () => {
  const db = new Database(':memory:')
  const orig = console.error
  console.error = (): void => {}
  try {
    assert.deepEqual(m.native.nativeRefsOfSessions(db, ['x']), [])
    assert.deepEqual(m.native.nativeRefsOfChat(db, 'x'), [])
  } finally {
    console.error = orig
    db.close()
  }
})

test('releaseNativeSessions: lista vazia não chama o apagador; sem apagador, não faz nada', async () => {
  let calls = 0
  m.native.setNativeSessionRemover(() => void calls++)
  m.native.releaseNativeSessions([])
  await tick()
  assert.equal(calls, 0)
  m.native.releaseNativeSessions([{ engine: 'claude-code', id: U(1) }])
  assert.equal(calls, 0, 'não é síncrono: roda depois da transação')
  await tick()
  assert.equal(calls, 1)
  m.native.setNativeSessionRemover(null)
  m.native.releaseNativeSessions([{ engine: 'claude-code', id: U(1) }])
  await tick()
  assert.equal(calls, 1)
})
