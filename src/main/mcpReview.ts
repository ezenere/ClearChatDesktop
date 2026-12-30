// Ambiente MCP (@shared/mcpEnvironment): os arquivos que o assistente externo gravou (write_file,
// edit_file) e que ninguém viu ainda. Um comando pode executar qualquer um deles sem citá-lo (Makefile,
// package.json, hook, cópia renomeada…), então o conteúdo vai junto do próximo comando que não seja só
// de leitura, para o juiz ou para você; liberado, aquela versão conta como vista.
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { relative } from 'node:path'
import type { ApprovalCheck, StoredMessage } from '@shared/types'
import { settingsRepo } from './repo'
import { resolvePath } from './tools/util'

const SETTING = 'mcpReviewed'
const MAX_BYTES = 4 * 1024 * 1024
/** Acima disto, de um arquivo só EDITADO vão os trechos editados. */
const FILE_CHARS = 16_000
/** Acima disto no total, o juiz não vê tudo: pergunta a você. */
const TOTAL_CHARS = 60_000
const MAX_SHAS = 3000

interface Reviewed {
  shas: string[]
  /** Quando cada arquivo foi visto pela última vez (ms). */
  at: Record<string, number>
}
export interface UnseenFile {
  abs: string
  /** Relativo à raiz (o que o juiz e o card mostram). */
  path: string
  sha: string
  content: string
}

const all = (): Record<string, Reviewed> =>
  settingsRepo.get<Record<string, Reviewed>>(SETTING) ?? {}
const reviewed = (chatId: string): Reviewed => all()[chatId] ?? { shas: [], at: {} }

export const wasSeen = (chatId: string, sha: string): boolean => reviewed(chatId).shas.includes(sha)

/** O juiz ou você liberaram um comando vendo estes arquivos e scripts. */
export function markSeen(
  chatId: string,
  files: readonly UnseenFile[],
  check: ApprovalCheck | undefined
): void {
  const shas = [
    ...files.map((f) => f.sha),
    ...(check?.items ?? []).flatMap((i) => i.script?.sha ?? [])
  ]
  if (!shas.length) return
  const r = reviewed(chatId)
  const now = Date.now()
  settingsRepo.set(SETTING, {
    ...all(),
    [chatId]: {
      shas: [...new Set([...r.shas, ...shas])].slice(-MAX_SHAS),
      at: { ...r.at, ...Object.fromEntries(files.map((f) => [f.abs, now])) }
    }
  })
}

/** Ambiente apagado. */
export function forgetSeen(chatId: string): void {
  const { [chatId]: gone, ...rest } = all()
  if (gone) settingsRepo.set(SETTING, rest)
}

const shaOf = async (abs: string): Promise<{ sha: string; buf: Buffer | null } | null> => {
  try {
    const st = await stat(abs)
    if (!st.isFile()) return null
    if (st.size > MAX_BYTES) return { sha: `${st.size}:${st.mtimeMs}:${st.ino}`, buf: null }
    const buf = await readFile(abs)
    return { sha: createHash('sha256').update(buf).digest('hex'), buf }
  } catch {
    return null
  }
}

/** Continuam como foram mostrados? */
export async function sameFiles(files: readonly UnseenFile[]): Promise<boolean> {
  for (const f of files) if ((await shaOf(f.abs))?.sha !== f.sha) return false
  return true
}

interface Write {
  /** Último `write_file` (o conteúdo inteiro é dele). */
  full: number
  edits: { at: number; from: string; to: string }[]
}

function writesOf(root: string, history: readonly StoredMessage[]): Map<string, Write> {
  const calls = new Map<string, { name: string; args: Record<string, unknown> }>()
  const out = new Map<string, Write>()
  for (const { message: m, meta, createdAt } of history) {
    if (m.role === 'assistant')
      for (const c of m.tool_calls ?? []) {
        const name = c.function.name
        if (name !== 'write_file' && name !== 'edit_file') continue
        try {
          calls.set(c.id, { name, args: JSON.parse(c.function.arguments) as never })
        } catch {
          /* argumentos inválidos: não gravou */
        }
      }
    else if (m.role === 'tool' && (meta.toolStatus ?? 'ok') === 'ok') {
      const c = calls.get(m.tool_call_id)
      if (typeof c?.args.path !== 'string') continue
      const abs = resolvePath(root, c.args.path)
      const w = out.get(abs) ?? { full: 0, edits: [] }
      if (c.name === 'write_file') w.full = createdAt
      else
        w.edits.push({
          at: createdAt,
          from: String(c.args.old_string ?? ''),
          to: String(c.args.new_string ?? '')
        })
      out.set(abs, w)
    }
  }
  return out
}

/** `tooBig`: não cabe tudo no pedido ao juiz (o card lista os arquivos). */
export async function unseenFiles(
  chatId: string,
  root: string,
  history: readonly StoredMessage[]
): Promise<{ files: UnseenFile[]; tooBig: boolean }> {
  const r = reviewed(chatId)
  const seen = new Set(r.shas)
  const files: UnseenFile[] = []
  let total = 0
  let tooBig = false
  for (const [abs, w] of writesOf(root, history)) {
    const now = await shaOf(abs)
    if (!now || seen.has(now.sha)) continue
    let content = now.buf?.toString('utf8') ?? ''
    const since = r.at[abs] ?? 0
    const edits = w.edits.filter((e) => e.at >= since)
    if ((!now.buf || content.length > FILE_CHARS) && w.full <= since && edits.length)
      content = `(large file; only what the assistant edited)\n${edits
        .map((e) => `--- replaced:\n${e.from}\n+++ with:\n${e.to}`)
        .join('\n')}`
    else if (!now.buf) tooBig = true
    total += content.length
    files.push({ abs, path: relative(root, abs) || abs, sha: now.sha, content })
  }
  return { files, tooBig: tooBig || total > TOTAL_CHARS }
}
