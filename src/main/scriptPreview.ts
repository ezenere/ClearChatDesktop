// Prévia de script no card de aprovação (main): lê o começo dos arquivos que os sub-comandos
// executam (`python3 x.py`, `./run.sh`…), relativo ao diretório em que o comando vai rodar (o cwd
// do shell da sessão; `cd dir && …` no começo da linha é seguido). Leitura limitada a 64 KiB, só
// arquivo regular; binário/inexistente viram um aviso. A detecção é pura (@shared/scriptPreview).
import { createHash } from 'node:crypto'
import { open, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { looksBinary, SCRIPT_PREVIEW, scriptHead } from '@shared/scriptPreview'
import type { ApprovalCheck, ApprovalScript } from '@shared/types'

const unquote = (t: string): string => t.replace(/^(['"])(.*)\1$/, '$2')

/** Caminho como o shell resolveria (`~` → home; relativo → `dir`). */
export function resolveScriptPath(p: string, dir: string): string {
  const t = unquote(p.trim())
  if (t === '~' || t.startsWith('~/')) return resolve(homedir(), t.slice(2))
  return isAbsolute(t) ? t : resolve(dir, t)
}

/** Ambiente MCP: acima disto o script não é lido inteiro (e o card pergunta). */
const FULL_MAX_BYTES = 4 * 1024 * 1024

/**
 * Programa compilado deste sistema, pelo cabeçalho inteiro: só os primeiros bytes não bastam, porque o
 * shell executa como script um arquivo de texto que finja ser um.
 */
export function isCompiled(head: Buffer, platform: NodeJS.Platform = process.platform): boolean {
  if (head.length < 64) return false
  if (platform === 'win32') return head.toString('latin1', 0, 2) === 'MZ' && head.includes(0)
  if (platform === 'darwin')
    return ['cffaedfe', 'cafebabe'].includes(head.toString('hex', 0, 4)) && head.includes(0)
  return (
    head.toString('latin1', 0, 4) === '\x7fELF' &&
    [1, 2].includes(head[4]) &&
    [1, 2].includes(head[5]) &&
    head[6] === 1 &&
    [0, 3].includes(head[7]) &&
    head.subarray(8, 16).every((b) => b === 0)
  )
}

async function readHead(path: string): Promise<Buffer> {
  const fh = await open(path, 'r')
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(64), 0, 64, 0)
    return buffer.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

/**
 * Lê o começo de um arquivo de script (≤ 64 KiB) e monta a prévia. Nunca lança. `full` (ambiente MCP):
 * o arquivo inteiro, com o hash do que foi lido (`sameScripts` o reconfere antes de executar).
 */
export async function readScriptPreview(
  script: ApprovalScript,
  dir: string,
  full = false
): Promise<ApprovalScript> {
  if (script.status !== 'pending' || !script.path) return script
  const resolved = resolveScriptPath(script.path, dir)
  const out: ApprovalScript = { ...script, resolved, ...(full ? { full: true } : {}) }
  try {
    const st = await stat(resolved)
    if (!st.isFile()) return { ...out, status: 'notfile' }
    if (full) {
      const exe = isCompiled(await readHead(resolved))
        ? { exe: { bytes: st.size, at: st.mtimeMs } }
        : {}
      if (st.size > FULL_MAX_BYTES)
        return {
          ...out,
          ...exe,
          status: exe.exe ? 'binary' : 'error',
          sha: `${st.size}:${st.ctimeMs}:${st.ino}`
        }
      const buf = await readFile(resolved)
      const sha = createHash('sha256').update(buf).digest('hex')
      const text = buf.toString('utf8')
      if (exe.exe || looksBinary(text)) return { ...out, ...exe, status: 'binary', sha }
      const h = scriptHead(text, SCRIPT_PREVIEW.fullLines, SCRIPT_PREVIEW.fullChars)
      return {
        ...out,
        status: 'ok',
        sha,
        content: h.head,
        lines: h.lines,
        ...(h.truncated ? { truncated: true } : {})
      }
    }
    const fh = await open(resolved, 'r')
    try {
      const len = Math.min(st.size, SCRIPT_PREVIEW.readBytes)
      const buf = Buffer.alloc(len)
      const { bytesRead } = await fh.read(buf, 0, len, 0)
      const text = buf.subarray(0, bytesRead).toString('utf8')
      if (looksBinary(text)) return { ...out, status: 'binary' }
      const h = scriptHead(text, SCRIPT_PREVIEW.cardLines, SCRIPT_PREVIEW.cardChars)
      return {
        ...out,
        status: 'ok',
        content: h.head,
        lines: h.lines,
        ...(st.size > SCRIPT_PREVIEW.readBytes ? { partial: true } : {}),
        ...(h.truncated || st.size > SCRIPT_PREVIEW.readBytes ? { truncated: true } : {})
      }
    } finally {
      await fh.close()
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    return { ...out, status: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'error' }
  }
}

/**
 * Preenche as prévias pendentes de um card (cópia). `dir` = onde o comando roda; um `cd <dir>`
 * literal no nível de cima, antes do item, muda o diretório dos seguintes (`cd app && python x.py`).
 */
export async function fillScriptPreviews(
  check: ApprovalCheck,
  dir: string,
  full = false
): Promise<ApprovalCheck> {
  if (!check.items.some((i) => i.script?.status === 'pending')) return check
  let cur = dir
  const items = []
  for (const it of check.items) {
    const cd = !it.depth && !it.group ? /^cd\s+(\S+)$/.exec(it.text) : null
    if (cd) cur = resolveScriptPath(cd[1], cur)
    items.push(
      it.script?.status === 'pending'
        ? { ...it, script: await readScriptPreview(it.script, cur, full) }
        : it
    )
  }
  return { ...check, items }
}

/** Os scripts do comando ainda são os que o juiz ou você viram (`seen`, lido com `full`)? */
export async function sameScripts(seen: ApprovalCheck, dir: string): Promise<boolean> {
  const again = await fillScriptPreviews(
    {
      ...seen,
      items: seen.items.map((it) =>
        it.script?.resolved ? { ...it, script: { ...it.script, status: 'pending' as const } } : it
      )
    },
    dir,
    true
  )
  return again.items.every((it, i) => {
    const old = seen.items[i].script
    return (
      it.script?.resolved === old?.resolved &&
      it.script?.sha === old?.sha &&
      it.script?.status === old?.status
    )
  })
}
