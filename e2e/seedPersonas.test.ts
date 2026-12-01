// Personas de uma instalação nova (src/main/seedPersonas.ts + seedPersonas.data.ts): o que sai da
// config exportada (o que depende do que cada um configurou), a semente gerada e a primeira execução
// (presetsRepo.seed) num banco temporário — userData isolado, `electron` substituído por stub (padrão
// de e2e/chatInheritRepo.test.ts). O merge do sync com a semente: e2e/syncEngine.test.ts.
// Rodar: npm run test:unit
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  portablePresetConfig,
  untouchedSeedCollection,
  untouchedSeedPreset
} from '../src/main/seedPersonas.ts'
import { SEED_DATA } from '../src/main/seedPersonas.data.ts'
import { normalizeMemoryConfig } from '../src/shared/memory.ts'

const TMP = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-seed-'))
after(() => rmSync(TMP, { recursive: true, force: true }))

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

test('semente: sai o que depende do que o usuário configurou; prompts, tools e o resto ficam', () => {
  const out = portablePresetConfig({
    providerId: 'p1',
    model: 'm/1',
    cwd: '/home/x',
    systemPrompt: 'Você é X.',
    params: { reasoning_effort: 'high' },
    toolsFull: ['read_file', 'shell'],
    approvalModes: { pages: 'always' },
    mcpServers: { srv1: 'on' },
    smartApprove: {
      providerId: 'p2',
      model: 'juiz',
      prompt: 'julgue',
      environment: 'meu servidor em 10.0.0.1',
      capture: { providerId: 'p3', model: 'coleta', lookback: 4 }
    },
    memory: {
      enabled: true,
      collections: ['c1'],
      writeTo: { people: 'c1' },
      extraction: { auto: true, providerId: 'p4', model: 'ext', prompt: 'extraia' }
    },
    voice: {
      model: { providerId: 'p5', model: 'voz' },
      voicePrompt: 'fale curto',
      audioTags: true,
      tts: { backend: 'api', api: { providerId: 'p6', model: 'tts', voice: 'v' } },
      stt: { backend: 'api', api: { providerId: 'p7', model: 'stt' } }
    }
  }) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
  for (const k of ['providerId', 'model', 'cwd', 'mcpServers']) assert.equal(out[k], undefined, k)
  assert.equal(out.systemPrompt, 'Você é X.')
  assert.deepEqual(out.params, { reasoning_effort: 'high' })
  assert.deepEqual(out.toolsFull, ['read_file', 'shell'])
  assert.deepEqual(out.approvalModes, { pages: 'always' })
  assert.equal(out.smartApprove.providerId, null)
  assert.equal(out.smartApprove.model, null)
  assert.equal(out.smartApprove.prompt, 'julgue')
  assert.equal(out.smartApprove.environment, undefined, 'a descrição da máquina não vai')
  assert.deepEqual(out.smartApprove.capture, { lookback: 4 })
  assert.deepEqual(out.memory.collections, ['c1'])
  assert.equal(out.memory.extraction.providerId, null)
  assert.equal(out.memory.extraction.prompt, 'extraia')
  assert.equal(out.voice.model, null)
  assert.equal(out.voice.tts, undefined)
  assert.equal(out.voice.stt, undefined)
  assert.equal(out.voice.voicePrompt, 'fale curto')
  // "sem modelo" explícito na coleta é escolha, não dependência
  const off = portablePresetConfig({
    smartApprove: { capture: { providerId: null, model: null } }
  }) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.deepEqual(off.smartApprove.capture, { providerId: null, model: null })
})

test('semente gerada: Diana (padrão) e Vinci, portáteis, com as coleções que usam e sem chaves', () => {
  assert.deepEqual(
    SEED_DATA.presets.map((p) => p.name),
    ['Diana', 'Vinci']
  )
  assert.equal(SEED_DATA.presets.find((p) => p.id === SEED_DATA.defaultPresetId)?.name, 'Diana')
  const ids = new Set(SEED_DATA.collections.map((c) => c.id))
  for (const p of SEED_DATA.presets) {
    assert.ok(String(p.config.systemPrompt ?? '').length > 1000, `${p.name}: prompt`)
    assert.deepEqual(
      portablePresetConfig(p.config),
      portablePresetConfig(portablePresetConfig(p.config)),
      'já portátil'
    )
    assert.equal(JSON.stringify(portablePresetConfig(p.config)), JSON.stringify(p.config))
    const m = normalizeMemoryConfig(p.config.memory)
    for (const id of [...m.collections, ...Object.values(m.writeTo)])
      if (id) assert.ok(ids.has(id), `${p.name}: coleção ${id} na semente`)
  }
  assert.doesNotMatch(
    JSON.stringify(SEED_DATA),
    /sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|gh[pousr]_[A-Za-z0-9]{20,}|PRIVATE KEY/
  )
})

test('primeira execução: cria Diana (padrão), Vinci e as coleções com ids fixos; não recria; modo dos testes da interface', async () => {
  process.env.CLEARCHAT_TEST_USERDATA = mkdtempSync(join(TMP, 'a-'))
  delete process.env.CLEARCHAT_E2E_SEED
  const r = await import('../src/main/repo.ts')
  const { closeDb, getDb } = await import('../src/main/db.ts')
  try {
    r.presetsRepo.seed()
    const presets = r.presetsRepo.list()
    assert.deepEqual(presets.map((p) => p.id).sort(), SEED_DATA.presets.map((p) => p.id).sort())
    assert.equal(r.settingsRepo.get('defaultPresetId'), SEED_DATA.defaultPresetId)
    const db = getDb()
    const cols = db
      .prepare('SELECT id, category, name, description, icon FROM memory_collections')
      .all() as Parameters<typeof untouchedSeedCollection>[0][]
    assert.equal(cols.length, SEED_DATA.collections.length)
    assert.ok(cols.every((c) => untouchedSeedCollection(c)))
    const rows = db
      .prepare('SELECT id, name, description, icon, config_json FROM presets')
      .all() as Parameters<typeof untouchedSeedPreset>[0][]
    assert.ok(
      rows.every((p) => untouchedSeedPreset(p)),
      'recém-semeadas = intactas'
    )
    const diana = presets.find((p) => p.id === SEED_DATA.defaultPresetId)!
    assert.equal(diana.config.providerId, undefined, 'sem provedor: herda o par padrão')
    assert.ok(diana.config.memory?.enabled)
    // alterar tira o "intacta"; apagar e rodar de novo não recria
    const edited = r.presetsRepo.update(diana.id, { name: 'Diana 2' })
    assert.equal(
      untouchedSeedPreset({ ...edited, config_json: JSON.stringify(edited.config) }),
      false
    )
    const other = presets.find((p) => p.id !== diana.id)!
    r.presetsRepo.delete(other.id)
    r.presetsRepo.seed()
    assert.equal(r.presetsRepo.get(other.id), null)
  } finally {
    closeDb()
  }
  // testes da interface (e2e/launch.ts): a "Padrão" vazia de antes
  process.env.CLEARCHAT_TEST_USERDATA = mkdtempSync(join(TMP, 'b-'))
  process.env.CLEARCHAT_E2E_SEED = 'plain'
  try {
    r.presetsRepo.seed()
    const presets = r.presetsRepo.list()
    assert.deepEqual(
      presets.map((p) => [p.name, p.config]),
      [['Padrão', {}]]
    )
    assert.equal(r.settingsRepo.get('defaultPresetId'), presets[0].id)
    assert.equal(
      (getDb().prepare('SELECT COUNT(*) AS n FROM memory_collections').get() as { n: number }).n,
      0
    )
  } finally {
    delete process.env.CLEARCHAT_E2E_SEED
    closeDb()
  }
})
