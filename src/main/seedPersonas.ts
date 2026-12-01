// Personas de uma instalação nova (pedido do usuário, 2026-12-01): a Diana (padrão) e o Vinci, com as
// coleções de memória "Padrão" que eles usam (vazias). Os dados vêm de `seedPersonas.data.ts`, gerado
// por `scripts/export-seed-personas.ts` a partir de uma cópia do banco do app, já sem o que depende do
// que cada um tem configurado (`portablePresetConfig`).
//
// Os ids são fixos e iguais em toda instalação (os do app de origem). Assim, no primeiro login de um
// aparelho novo, o sync reconhece a mesma persona/coleção pelo id, e as que ninguém alterou não contam
// como dados locais e seguem o online (SYNC_PROTOCOL §12). Sem Electron (testes e o script usam).
import type Database from 'better-sqlite3'
import { sanitizePresetConfig, type PresetConfig } from '@shared/presets'
import type { MemoryCategory } from '@shared/memory'
import { SEED_DATA } from './seedPersonas.data'

export interface SeedCollection {
  id: string
  category: MemoryCategory
  name: string
  description: string
  icon: string | null
}

export interface SeedPreset {
  id: string
  name: string
  description: string
  icon: string
  /** Config como exportada (JSON; normalizada por `sanitizePresetConfig` ao gravar e comparar). */
  config: Record<string, unknown>
}

export interface SeedData {
  /** Persona marcada como padrão no Novo chat. */
  defaultPresetId: string
  presets: SeedPreset[]
  collections: SeedCollection[]
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v)

/**
 * Config de persona sem o que depende do que o usuário tem configurado: provedor + modelo (do chat,
 * do juiz e da coleta do Smart-Approve, da extração de memória e da chamada de voz), a fala e a
 * transcrição da persona, os conectores MCP, o diretório raiz e a descrição da máquina do
 * Smart-Approve. Sem esses campos, cada um herda o padrão global de quem instala. O resto (prompts,
 * tools, aprovações, parâmetros, memória, skills, textos da chamada) vai como está.
 */
export function portablePresetConfig(cfg: unknown): PresetConfig {
  const c = sanitizePresetConfig(cfg) as Record<string, unknown>
  for (const k of ['cwd', 'providerId', 'model', 'mcpServers']) delete c[k]
  if (isObj(c.smartApprove)) {
    const sa: Record<string, unknown> = { ...c.smartApprove, providerId: null, model: null }
    delete sa.environment
    if (isObj(sa.capture)) {
      const cap = { ...sa.capture }
      // um par escolhido sai (herda o global); o "sem modelo" explícito (null/null) fica
      if (cap.providerId || cap.model) {
        delete cap.providerId
        delete cap.model
      }
      sa.capture = cap
    }
    c.smartApprove = sa
  }
  if (isObj(c.memory) && isObj(c.memory.extraction))
    c.memory = {
      ...c.memory,
      extraction: { ...c.memory.extraction, providerId: null, model: null }
    }
  if (isObj(c.voice)) {
    const v: Record<string, unknown> = { ...c.voice, model: null }
    delete v.tts
    delete v.stt
    c.voice = v
  }
  return sanitizePresetConfig(c)
}

/** JSON com as chaves ordenadas (comparar configs sem depender da ordem). */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`
  if (isObj(v))
    return `{${Object.keys(v)
      .filter((k) => v[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`
  return JSON.stringify(v ?? null)
}

const configKey = (cfg: unknown): string => {
  const c = sanitizePresetConfig(cfg)
  delete c.cwd
  return canonical(c)
}

/**
 * Cria as coleções e as personas da instalação nova e devolve o id da persona padrão. Não
 * sobrescreve nada que já exista com o mesmo id.
 */
export function seedPersonas(db: Database.Database, data: SeedData = SEED_DATA): string {
  const now = Date.now()
  const col = db.prepare(
    'INSERT OR IGNORE INTO memory_collections (id, category, name, description, icon, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
  for (const c of data.collections)
    col.run(c.id, c.category, c.name, c.description, c.icon, now, now)
  const preset = db.prepare(
    'INSERT OR IGNORE INTO presets (id, name, description, icon, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
  data.presets.forEach((p, i) =>
    preset.run(
      p.id,
      p.name,
      p.description,
      p.icon,
      JSON.stringify(sanitizePresetConfig(p.config)),
      now + i,
      now + i
    )
  )
  return data.defaultPresetId
}

/** Persona semeada que ninguém alterou (nome, descrição, ícone e config iguais aos da semente). */
export function untouchedSeedPreset(
  row: { id: string; name: string; description: string; icon: string; config_json: string },
  data: SeedData = SEED_DATA
): boolean {
  const s = data.presets.find((p) => p.id === row.id)
  if (!s || s.name !== row.name || s.description !== row.description || s.icon !== row.icon)
    return false
  try {
    return configKey(JSON.parse(row.config_json || '{}')) === configKey(s.config)
  } catch {
    return false
  }
}

/** Coleção semeada que ninguém alterou (as memórias dela contam à parte). */
export function untouchedSeedCollection(
  row: { id: string; category: string; name: string; description: string; icon: string | null },
  data: SeedData = SEED_DATA
): boolean {
  const s = data.collections.find((c) => c.id === row.id)
  return (
    !!s &&
    s.category === row.category &&
    s.name === row.name &&
    s.description === row.description &&
    (s.icon ?? null) === (row.icon ?? null)
  )
}
