// Sessões do Claude Code que sobram no disco (pedido do usuário 2026-12-08, item B): apagar o JSONL
// e a pasta `<id>/` de uma sessão e varrer as órfãs de uma pasta do app. Só fs, num HOME TEMPORÁRIO —
// nada em ~/.claude de verdade. Rodar: npm run test:unit
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeEnv, claudeProjectsDir } from '../src/main/engines/claudeCode.ts'
import {
  isClaudeSessionId,
  removeClaudeSession,
  sweepClaudeSessions,
  SWEEP_MIN_AGE_MS
} from '../src/main/engines/claudeSessions.ts'

const TMP = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-claude-sess-'))
after(() => rmSync(TMP, { recursive: true, force: true }))

const H = 3_600_000
const NOW = Date.now()
const U = (n: number): string =>
  `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-${String(n).padStart(12, '0')}`

/** Um HOME novo com a pasta do motor (a que `claudeProjectsDir` aponta) e a de outro projeto. */
function home(name: string): {
  home: string
  engineCwd: string
  dir: string
  other: string
  prompts: string
} {
  const h = join(TMP, name)
  const engineCwd = join(h, '.config', 'ClearChat', 'engines', 'claude-code')
  const dir = claudeProjectsDir(engineCwd, claudeEnv({ HOME: h }))
  const other = join(h, '.claude', 'projects', '-home-user-meu-projeto')
  const prompts = join(engineCwd, '.prompts')
  for (const d of [dir, other, prompts]) mkdirSync(d, { recursive: true })
  return { home: h, engineCwd, dir, other, prompts }
}

/** Escreve um arquivo (n bytes) com o mtime `ageMs` atrás. */
function file(path: string, bytes: number, ageMs: number): void {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, 'x'.repeat(bytes))
  const t = new Date(NOW - ageMs)
  utimesSync(path, t, t)
}
/** Pasta `<id>/tool-results/r.txt` com o mtime do arquivo e da pasta `ageMs` atrás. */
function toolResults(dir: string, id: string, bytes: number, ageMs: number): void {
  file(join(dir, id, 'tool-results', 'r.txt'), bytes, ageMs)
  const t = new Date(NOW - ageMs)
  for (const d of [join(dir, id, 'tool-results'), join(dir, id)]) utimesSync(d, t, t)
}

test('claude: a pasta das sessões é a do HOME + a pasta de trabalho do motor (HOME temporário)', () => {
  const h = home('paths')
  assert.equal(
    h.dir,
    join(h.home, '.claude', 'projects', h.engineCwd.replace(/[^A-Za-z0-9]/g, '-'))
  )
  assert.ok(h.dir.startsWith(TMP), 'nunca a pasta real do usuário')
})

test('sessão do Claude Code: só UUID conta como id (nada de caminho nem nome solto)', () => {
  assert.ok(isClaudeSessionId(U(1)))
  assert.ok(isClaudeSessionId(U(1).toUpperCase()))
  for (const bad of ['', 'abc', '../x', `${U(1)}/..`, `${U(1)}.jsonl`, '..', 42, null, undefined])
    assert.ok(!isClaudeSessionId(bad), String(bad))
})

test('exclusão: removeClaudeSession apaga o JSONL e a pasta <id>/ — e só os dessa sessão', () => {
  const h = home('remove')
  const a = U(1)
  const b = U(2)
  file(join(h.dir, `${a}.jsonl`), 1000, 5 * H)
  toolResults(h.dir, a, 500, 5 * H)
  file(join(h.dir, `${b}.jsonl`), 700, 5 * H)
  file(join(h.other, `${a}.jsonl`), 300, 5 * H) // mesmo id em OUTRO projeto: intocado
  const bytes = removeClaudeSession(h.dir, a)
  assert.equal(bytes, 1500)
  assert.ok(!existsSync(join(h.dir, `${a}.jsonl`)) && !existsSync(join(h.dir, a)))
  assert.ok(existsSync(join(h.dir, `${b}.jsonl`)), 'outra sessão fica')
  assert.ok(existsSync(join(h.other, `${a}.jsonl`)), 'outro projeto fica')
  // já apagada / inexistente: 0, sem lançar
  assert.equal(removeClaudeSession(h.dir, a), 0)
  assert.equal(removeClaudeSession(join(h.dir, 'nao-existe'), a), 0)
})

test('exclusão: id que não é UUID não apaga nada (nem sobe de pasta)', () => {
  const h = home('remove-bad')
  file(join(h.dir, 'notas.jsonl'), 50, 5 * H)
  file(join(h.home, 'segredo.jsonl'), 50, 5 * H)
  for (const id of ['notas', '../../segredo', '..', '', '*', `${U(3)}/../..`])
    assert.equal(removeClaudeSession(h.dir, id), 0, id)
  assert.ok(existsSync(join(h.dir, 'notas.jsonl')))
  assert.ok(existsSync(join(h.home, 'segredo.jsonl')))
})

test('varredura: apaga só os órfãos com mais de 1 h da pasta do app; o resto fica', () => {
  const h = home('sweep')
  const orphanBoth = U(10) // jsonl + pasta, parado há 3 h
  const orphanJsonl = U(11) // só jsonl, 2 h
  const used = U(12) // em engine_sessions (keep)
  const recent = U(13) // órfão, mas mexido há 10 min (turno em andamento)
  const recentDir = U(14) // jsonl velho, mas algo na pasta mexido há 5 min
  const active = U(15) // turno em andamento neste processo
  const edge59 = U(16) // 59 min: ainda dentro da hora
  const edge61 = U(17) // 61 min: já fora
  const upper = U(18) // maiúsculas no nome; keep em minúsculas
  file(join(h.dir, `${orphanBoth}.jsonl`), 1000, 3 * H)
  toolResults(h.dir, orphanBoth, 400, 3 * H)
  file(join(h.dir, `${orphanJsonl}.jsonl`), 800, 2 * H)
  file(join(h.dir, `${used}.jsonl`), 600, 9 * H)
  toolResults(h.dir, used, 100, 9 * H)
  file(join(h.dir, `${recent}.jsonl`), 500, 10 * 60_000)
  file(join(h.dir, `${recentDir}.jsonl`), 500, 9 * H)
  toolResults(h.dir, recentDir, 50, 5 * 60_000)
  file(join(h.dir, `${active}.jsonl`), 500, 9 * H)
  file(join(h.dir, `${edge59}.jsonl`), 100, 59 * 60_000)
  file(join(h.dir, `${edge61}.jsonl`), 100, 61 * 60_000)
  file(join(h.dir, `${upper.toUpperCase()}.jsonl`), 100, 9 * H)
  // o que não é sessão nossa: nome que não é UUID (arquivo e pasta) fica sempre
  file(join(h.dir, 'config.json'), 10, 30 * H)
  file(join(h.dir, 'memory', 'nota.md'), 10, 30 * H)
  file(join(h.dir, 'solto.jsonl'), 10, 30 * H)
  // OUTRO projeto do usuário: a varredura nunca olha para ele
  file(join(h.other, `${U(20)}.jsonl`), 9999, 90 * H)
  toolResults(h.other, U(20), 99, 90 * H)

  const freed = sweepClaudeSessions({
    projectsDir: h.dir,
    keep: new Set([used, upper.toLowerCase()]),
    active: new Set([active]),
    now: NOW
  })
  // apagados: orphanBoth (1400), orphanJsonl (800), edge61 (100) = 3 sessões, 2300 bytes
  assert.deepEqual(freed, { files: 3, bytes: 2300 })
  const has = (id: string): boolean =>
    existsSync(join(h.dir, `${id}.jsonl`)) || existsSync(join(h.dir, id))
  assert.ok(!has(orphanBoth) && !has(orphanJsonl) && !has(edge61))
  for (const id of [used, recent, recentDir, active, edge59]) assert.ok(has(id), `fica: ${id}`)
  assert.ok(existsSync(join(h.dir, `${upper.toUpperCase()}.jsonl`)), 'keep sem diferenciar caixa')
  assert.ok(existsSync(join(h.dir, 'config.json')))
  assert.ok(existsSync(join(h.dir, 'memory', 'nota.md')))
  assert.ok(existsSync(join(h.dir, 'solto.jsonl')))
  assert.ok(existsSync(join(h.other, `${U(20)}.jsonl`)), 'outro projeto intocado')
  assert.ok(existsSync(join(h.other, U(20), 'tool-results', 'r.txt')))
  // de novo: nada mais a apagar
  assert.deepEqual(
    sweepClaudeSessions({
      projectsDir: h.dir,
      keep: new Set([used]),
      active: new Set([active]),
      now: NOW
    }),
    { files: 1, bytes: 100 }, // só o `upper` (agora sem o keep) — o resto é recente/ativo/usado
    'a 2ª rodada acha só o que mudou'
  )
})

test('varredura: sobras do .prompts com mais de 1 h saem; as novas e as pastas ficam', () => {
  const h = home('prompts')
  file(join(h.prompts, 'velho.txt'), 200, 3 * H)
  file(join(h.prompts, 'novo.txt'), 200, 10 * 60_000)
  file(join(h.prompts, 'limite-60.txt'), 200, SWEEP_MIN_AGE_MS + 1000)
  mkdirSync(join(h.prompts, 'pasta'), { recursive: true })
  const t = new Date(NOW - 9 * H)
  utimesSync(join(h.prompts, 'pasta'), t, t)
  const freed = sweepClaudeSessions({
    projectsDir: h.dir,
    promptsDir: h.prompts,
    keep: new Set(),
    now: NOW
  })
  assert.deepEqual(freed, { files: 2, bytes: 400 })
  assert.ok(!existsSync(join(h.prompts, 'velho.txt')))
  assert.ok(!existsSync(join(h.prompts, 'limite-60.txt')))
  assert.ok(existsSync(join(h.prompts, 'novo.txt')))
  assert.ok(existsSync(join(h.prompts, 'pasta')), 'só arquivos')
})

test('varredura: pasta inexistente ou vazia não dá erro nem apaga nada', () => {
  assert.deepEqual(
    sweepClaudeSessions({
      projectsDir: join(TMP, 'nao-existe', 'projects'),
      promptsDir: join(TMP, 'nao-existe', '.prompts'),
      keep: new Set(),
      now: NOW
    }),
    { files: 0, bytes: 0 }
  )
  const h = home('vazia')
  assert.deepEqual(sweepClaudeSessions({ projectsDir: h.dir, keep: new Set(), now: NOW }), {
    files: 0,
    bytes: 0
  })
})

test('varredura: a mesma pasta com `minAgeMs` menor apaga mais cedo (parâmetro, não regra fixa)', () => {
  const h = home('minage')
  file(join(h.dir, `${U(30)}.jsonl`), 10, 30 * 60_000)
  assert.equal(
    sweepClaudeSessions({ projectsDir: h.dir, keep: new Set(), now: NOW }).files,
    0,
    'padrão: 1 h'
  )
  assert.equal(
    sweepClaudeSessions({ projectsDir: h.dir, keep: new Set(), now: NOW, minAgeMs: 10 * 60_000 })
      .files,
    1
  )
})
