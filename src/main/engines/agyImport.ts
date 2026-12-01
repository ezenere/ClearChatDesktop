// Importação NATIVA do histórico no Antigravity (pedido do usuário, 2026-12-01). O `agy` não tem
// import de fora; as conversas dele são SQLite (`~/.gemini/antigravity-cli/conversations/<id>.db`)
// com os passos em protobuf. Formato inferido de conversas reais (agy 1.5.20) e conferido carregando
// conversas montadas aqui (o modelo viu texto, imagens e PDF do usuário, tool calls de outro modelo
// — inclusive duas na mesma resposta — e imagem em resultado de tool):
//   - passo 14 (usuário): 19 { 2: texto, 3 { 1: texto }, 9* { 1: mime, 2: bytes } }
//   - passo 15 (modelo):  20 { 1: texto, 8: texto, 7* { 1: id, 2: mcp_tools_<tool>, 3: args } }
//   - passo 132 (tool MCP): 5 { 4 { a chamada: id, nome, args } } — é o que liga o resultado à
//     chamada (sem ele o agy ignora o passo) —, 133 { a tool: mcp + tools/<tool> },
//     140 { 1* { 1: chave, 2: valor }, 2 { 1: resultado, 4* { 1: mime, 2: bytes } } }
//   - tabelas: o esquema e a `trajectory_metadata_blob` (o agente: nome, system prompt…) vêm de um
//     MOLDE — a conversa de aquecimento do mesmo processo/workspace —, com os ids trocados; sem ela
//     o agy volta ao agente padrão (o prompt dele inteiro).
// Assinaturas de raciocínio, metadados de renderização e permissões não são necessários.
import Database from 'better-sqlite3'
import { renameSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import type { ApiMessage, ContentPart } from '@shared/types'
import { BRIDGE_SERVER } from './claudeCode'

// ---------------- protobuf (escrita) ----------------

function varint(n: number): Buffer {
  const out: number[] = []
  let v = n
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80)
    v = Math.floor(v / 128)
  }
  out.push(v)
  return Buffer.from(out)
}
const key = (f: number, t: number): Buffer => varint(f * 8 + t)
/** Campo inteiro (varint). */
export const pbInt = (f: number, n: number): Buffer => Buffer.concat([key(f, 0), varint(n)])
/** Campo bytes/texto. */
export const pbBytes = (f: number, v: string | Uint8Array): Buffer => {
  const b = typeof v === 'string' ? Buffer.from(v, 'utf8') : Buffer.from(v)
  return Buffer.concat([key(f, 2), varint(b.length), b])
}
/** Campo mensagem (os campos já codificados). */
export const pbMsg = (f: number, ...fields: Buffer[]): Buffer => pbBytes(f, Buffer.concat(fields))

// ---------------- passos ----------------

export interface AgyStep {
  type: number
  payload: Buffer
}

const DATA_URL = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/s

const textOf = (c: ApiMessage['content']): string =>
  typeof c === 'string'
    ? c
    : (c ?? [])
        .filter((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text')
        .map((p) => p.text)
        .join('\n')

/** Imagens e PDFs (data URLs — anexos já expandidos) → itens de mídia. */
function mediaItems(f: number, c: ApiMessage['content']): Buffer[] {
  if (!Array.isArray(c)) return []
  const out: Buffer[] = []
  for (const p of c) {
    const url = p.type === 'image_url' ? p.image_url.url : p.type === 'file' ? p.file.file_data : ''
    const m = DATA_URL.exec(url)
    if (m) out.push(pbMsg(f, pbBytes(1, m[1]), pbBytes(2, Buffer.from(m[2], 'base64'))))
  }
  return out
}

const toolName = (name: string): string => `mcp_${BRIDGE_SERVER}_${name}`

/** Pares chave/valor dos argumentos (o agy guarda assim; valores não-texto vão em JSON). */
function argPairs(args: string): Buffer[] {
  let o: unknown
  try {
    o = JSON.parse(args || '{}')
  } catch {
    return []
  }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return []
  return Object.entries(o as Record<string, unknown>).map(([k, v]) =>
    pbMsg(1, pbBytes(1, k), pbBytes(2, typeof v === 'string' ? v : JSON.stringify(v)))
  )
}

/**
 * Histórico do ClearChat (Chat Completions, anexos expandidos) → passos do agy. System sai (o
 * agente leva o prompt); raciocínio sai; resultado de tool sem a chamada (órfão) sai.
 */
export function agySteps(history: ApiMessage[]): AgyStep[] {
  const steps: AgyStep[] = []
  const calls = new Map<string, { name: string; args: string }>()
  for (const m of history) {
    if (m.role === 'user') {
      const text = textOf(m.content) || ' '
      steps.push({
        type: 14,
        payload: Buffer.concat([
          pbInt(1, 14),
          pbInt(4, 3),
          pbMsg(19, pbBytes(2, text), pbMsg(3, pbBytes(1, text)), ...mediaItems(9, m.content))
        ])
      })
    } else if (m.role === 'assistant') {
      const text = textOf(m.content)
      const tcs = m.tool_calls ?? []
      if (!text && !tcs.length) continue
      for (const c of tcs) calls.set(c.id, { name: c.function.name, args: c.function.arguments })
      steps.push({
        type: 15,
        payload: Buffer.concat([
          pbInt(1, 15),
          pbInt(4, 3),
          pbMsg(
            20,
            ...(text ? [pbBytes(1, text), pbBytes(8, text)] : []),
            ...tcs.map((c) =>
              pbMsg(
                7,
                pbBytes(1, c.id),
                pbBytes(2, toolName(c.function.name)),
                pbBytes(3, c.function.arguments || '{}')
              )
            )
          )
        ])
      })
    } else if (m.role === 'tool') {
      const call = calls.get(m.tool_call_id)
      if (!call) continue
      const name = toolName(call.name)
      steps.push({
        type: 132,
        payload: Buffer.concat([
          pbInt(1, 132),
          pbInt(4, 3),
          pbMsg(
            5,
            pbMsg(4, pbBytes(1, m.tool_call_id), pbBytes(2, name), pbBytes(3, call.args || '{}'))
          ),
          pbMsg(
            133,
            pbMsg(
              2,
              pbMsg(1, pbBytes(1, 'mcp'), pbBytes(2, `${BRIDGE_SERVER}/${call.name}`)),
              pbInt(2, 1),
              pbBytes(5, 'mcp'),
              pbBytes(6, `${BRIDGE_SERVER}/${call.name}`)
            )
          ),
          pbMsg(
            140,
            ...argPairs(call.args),
            pbMsg(2, pbBytes(1, textOf(m.content) || '(sem saída)'), ...mediaItems(4, m.content))
          )
        ])
      })
    }
  }
  return steps
}

// ---------------- molde e escrita da conversa ----------------

/** Molde de uma conversa do agy (capturado da conversa de aquecimento do processo). */
export interface AgyTemplate {
  schema: string[]
  userVersion: number
  cascadeId: string
  trajectoryId: string
  metaId: string
  metaBlob: Buffer
}

export const agyConversationsDir = (home: string): string =>
  join(home, '.gemini', 'antigravity-cli', 'conversations')

/** Lê o molde de uma conversa existente (só leitura). null = não deu (formato mudou?). */
export function readAgyTemplate(dbPath: string): AgyTemplate | null {
  let db: Database.Database | null = null
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true })
    const schema = (
      db.prepare('SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid').all() as {
        sql: string
      }[]
    ).map((r) => r.sql)
    const userVersion = Number(db.pragma('user_version', { simple: true }) ?? 0)
    const meta = db.prepare('SELECT cascade_id, trajectory_id FROM trajectory_meta').get() as
      { cascade_id: string; trajectory_id: string } | undefined
    const blob = db.prepare('SELECT id, data FROM trajectory_metadata_blob').get() as
      { id: string; data: Buffer } | undefined
    if (!meta || !blob?.data || !schema.some((s) => /CREATE TABLE\s+`?steps`?/i.test(s)))
      return null
    return {
      schema,
      userVersion,
      cascadeId: meta.cascade_id,
      trajectoryId: meta.trajectory_id,
      metaId: blob.id,
      metaBlob: Buffer.from(blob.data)
    }
  } catch {
    return null
  } finally {
    db?.close()
  }
}

function replaceAll(b: Buffer, from: string, to: string): Buffer {
  const f = Buffer.from(from)
  const t = Buffer.from(to)
  const parts: Buffer[] = []
  let i = 0
  let j: number
  while ((j = b.indexOf(f, i)) >= 0) {
    parts.push(b.subarray(i, j), t)
    i = j + f.length
  }
  parts.push(b.subarray(i))
  return Buffer.concat(parts)
}

/**
 * Escreve uma conversa nova do agy com estes passos (arquivo temporário + rename — o agy nunca vê
 * meio arquivo). Devolve o id da conversa (o `sessionId` do `session/load`).
 */
export function writeAgyConversation(t: AgyTemplate, steps: AgyStep[], dir: string): string {
  const id = randomUUID()
  const traj = randomUUID()
  const tmp = join(dir, `.${id}.tmp`)
  const db = new Database(tmp)
  try {
    for (const sql of t.schema) db.exec(sql)
    db.pragma(`user_version = ${Math.floor(t.userVersion)}`)
    db.prepare(
      'INSERT INTO trajectory_meta (trajectory_id, cascade_id, trajectory_type, source) VALUES (?, ?, 4, 17)'
    ).run(traj, id)
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
      t.metaId,
      replaceAll(replaceAll(t.metaBlob, t.cascadeId, id), t.trajectoryId, traj)
    )
    const ins = db.prepare(
      'INSERT INTO steps (idx, step_type, status, step_payload, step_format) VALUES (?, ?, 3, ?, 0)'
    )
    db.transaction(() => steps.forEach((s, i) => ins.run(i, s.type, s.payload)))()
  } finally {
    db.close()
  }
  renameSync(tmp, join(dir, `${id}.db`))
  return id
}
