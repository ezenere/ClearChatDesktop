// Gera src/main/seedPersonas.data.ts — as personas de uma instalação nova (src/main/seedPersonas.ts) —
// a partir de uma CÓPIA do banco do app (nunca o banco em uso: copie `clearchat.db*` antes). Sai o que
// depende do que cada um tem configurado (`portablePresetConfig`); vão junto as coleções de memória que
// as personas usam (sem as memórias). Recusa se algum texto parecer uma chave.
// Rodar: node --import ./e2e/ts-hooks.mjs scripts/export-seed-personas.ts <cópia/clearchat.db> [Persona…]
// Padrão: Diana e Vinci; a padrão do Novo chat = a `defaultPresetId` do banco, se for uma delas
// (senão a primeira).
import { DatabaseSync } from 'node:sqlite'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { portablePresetConfig, type SeedData } from '../src/main/seedPersonas'
import { normalizeMemoryConfig } from '../src/shared/memory'

const [dbArg, ...names] = process.argv.slice(2)
if (!dbArg) {
  console.error('uso: export-seed-personas.ts <cópia/clearchat.db> [Persona…]')
  process.exit(2)
}
const dbPath = resolve(dbArg)
const real = ['ClearChat', 'CleartChat'].flatMap((n) => [
  join(homedir(), '.config', n),
  join(homedir(), 'Library', 'Application Support', n)
])
if (real.some((r) => dbPath === r || dbPath.startsWith(r + sep))) {
  console.error(
    'Esse é o banco em uso pelo app: copie clearchat.db* para outra pasta e use a cópia.'
  )
  process.exit(2)
}
const wanted = names.length ? names : ['Diana', 'Vinci']

const db = new DatabaseSync(dbPath, { readOnly: true })
const rows = db
  .prepare('SELECT id, name, description, icon, config_json FROM presets ORDER BY created_at')
  .all() as { id: string; name: string; description: string; icon: string; config_json: string }[]
const presets = wanted.map((n) => {
  const r = rows.find((x) => x.name === n)
  if (!r) throw new Error(`persona não encontrada: ${n}`)
  return {
    id: r.id,
    name: r.name,
    description: r.description,
    icon: r.icon,
    config: portablePresetConfig(JSON.parse(r.config_json || '{}')) as Record<string, unknown>
  }
})
const defRow = db.prepare("SELECT value FROM settings WHERE key = 'defaultPresetId'").get() as
  { value: string } | undefined
const def = defRow ? (JSON.parse(defRow.value) as string | null) : null
const used = new Set<string>()
for (const p of presets) {
  const m = normalizeMemoryConfig(p.config.memory)
  for (const id of [...m.collections, ...Object.values(m.writeTo)]) if (id) used.add(id)
}
const collections = (
  db
    .prepare(
      'SELECT id, category, name, description, icon FROM memory_collections ORDER BY created_at'
    )
    .all() as SeedData['collections']
).filter((c) => used.has(c.id))
db.close()

const data: SeedData = {
  defaultPresetId: presets.some((p) => p.id === def) ? def! : presets[0].id,
  presets,
  collections: collections.map((c) => ({ ...c, icon: c.icon ?? null }))
}

const KEY =
  /sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|xai-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY/
const leaks: string[] = []
const walk = (v: unknown, path: string): void => {
  if (typeof v === 'string') {
    if (KEY.test(v)) leaks.push(path)
  } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`))
  else if (v && typeof v === 'object')
    for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`)
}
walk(data, 'seed')
if (leaks.length) {
  console.error(`Algo parecido com uma chave em: ${leaks.join(', ')} — nada foi gravado.`)
  process.exit(1)
}

const out = resolve(import.meta.dirname, '../src/main/seedPersonas.data.ts')
writeFileSync(
  out,
  `// GERADO por scripts/export-seed-personas.ts — não edite à mão (edite as personas no app e exporte\n` +
    `// de novo). Sem provedor/modelo, áudio, conectores MCP e descrição da máquina (portablePresetConfig).\n` +
    `import type { SeedData } from './seedPersonas'\n\n` +
    `export const SEED_DATA: SeedData = ${JSON.stringify(data, null, 2)}\n`
)
execFileSync('npx', ['prettier', '--write', out], { stdio: 'ignore' })
console.log(
  `${out}: ${presets.map((p) => p.name).join(', ')} (padrão: ${presets.find((p) => p.id === data.defaultPresetId)?.name}); ${collections.length} coleções`
)
