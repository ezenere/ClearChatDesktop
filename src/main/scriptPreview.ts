// Prévia de script no card de aprovação (main): lê o começo dos arquivos que os sub-comandos
// executam (`python3 x.py`, `./run.sh`…), relativo ao diretório em que o comando vai rodar (o cwd
// do shell da sessão; `cd dir && …` no começo da linha é seguido). Leitura limitada a 64 KiB, só
// arquivo regular; binário/inexistente viram um aviso. A detecção é pura (@shared/scriptPreview).
import { createHash } from 'node:crypto'
import { open, readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { isInsideRoot, writeTargets } from '@shared/approvalSafety'
import { dirsAfter, looksBinary, SCRIPT_PREVIEW, scriptHead } from '@shared/scriptPreview'
import { analyzeShell } from '@shared/shellParse'
import type { ApprovalCheck, ApprovalScript } from '@shared/types'
import { realpathDeep } from './tools/util'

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
      const sha = hashOf(buf)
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

const isDir = (p: string): Promise<boolean> =>
  stat(p).then(
    (st) => st.isDirectory(),
    () => false
  )

/**
 * Preenche as prévias pendentes de um card (cópia). `dir` = onde o comando roda; um `cd <dir>` literal
 * no nível de cima muda o diretório dos seguintes (`cd app && python x.py`). `command` = o comando
 * inteiro (os itens de `check` são os sub-comandos dele): um script que ele mesmo grava com
 * `cat > x <<'E'` é mostrado pelo texto do comando.
 */
export async function fillScriptPreviews(
  check: ApprovalCheck,
  dir: string,
  full = false,
  command = ''
): Promise<ApprovalCheck> {
  if (!check.items.some((i) => i.script?.status === 'pending')) return check
  const cmds = analyzeShell(command).commands
  const gone = cmds.flatMap((c) =>
    writeTargets(c).flatMap((w) => (w.op === 'delete' || w.op === 'move' ? w.target : []))
  )
  const created = new Map<string, string>()
  let dirs = [dir]
  const items: ApprovalCheck['items'] = []
  for (const [i, it] of check.items.entries()) {
    const c = cmds[i] ?? {
      text: it.text,
      tokens: it.text.split(' '),
      depth: it.depth,
      group: it.group
    }
    const to = dirsAfter(c, dirs, resolveScriptPath, true)
    if (to && to !== dirs) {
      const sure =
        !('maybe' in c) &&
        !gone.some((g) => to.some((t) => isInsideRoot(resolveScriptPath(g, dirs[0]), t))) &&
        (await Promise.all(to.map(isDir))).every(Boolean)
      dirs = dirsAfter(c, dirs, resolveScriptPath, sure) ?? dirs
    }
    const creates = 'creates' in c ? c.creates : undefined
    if (creates)
      for (const d of dirs) {
        const p = resolveScriptPath(creates.path, d)
        created.set(p, creates.text).set(await realpathDeep(p).catch(() => p), creates.text)
      }
    if (it.script?.status !== 'pending' || !it.script.path) {
      items.push(it)
      continue
    }
    const at = [...new Set(dirs.map((d) => resolveScriptPath(it.script!.path!, d)))]
    // `..` depois de um link: o sistema sobe a partir do alvo, não do nome
    if (it.script.path.includes('..'))
      for (const d of dirs) {
        const real = await realpath(
          isAbsolute(it.script.path) ? it.script.path : `${d}/${it.script.path}`
        ).catch(() => null)
        if (real && !(await sameFile(real, at))) at.push(real)
      }
    // o script pode ser um link para o arquivo que o comando grava
    const text = created.size
      ? (created.get(at[0]) ?? created.get(await realpathDeep(at[0]).catch(() => at[0])))
      : undefined
    const script =
      text === undefined
        ? await readScriptPreview(it.script, dirs[0], full)
        : createdPreview(it.script, at[0], text, full)
    const others = full ? await otherVersions(script, at, new Set(created.values())) : []
    items.push({ ...it, script: { ...script, ...(others.length ? { others } : {}) } })
  }
  return { ...check, items }
}

const hashOf = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')

async function sameFile(real: string, paths: readonly string[]): Promise<boolean> {
  for (const p of paths) if ((await realpath(p).catch(() => null)) === real) return true
  return false
}

/** Prévia de um script que o próprio comando grava. */
function createdPreview(
  script: ApprovalScript,
  resolved: string,
  text: string,
  full: boolean
): ApprovalScript {
  const h = full
    ? scriptHead(text, SCRIPT_PREVIEW.fullLines, SCRIPT_PREVIEW.fullChars)
    : scriptHead(text, SCRIPT_PREVIEW.cardLines, SCRIPT_PREVIEW.cardChars)
  return {
    ...script,
    resolved,
    created: true,
    status: 'ok',
    content: h.head,
    lines: h.lines,
    ...(h.truncated ? { truncated: true } : {}),
    ...(full ? { full: true, sha: hashOf(text) } : {})
  }
}

/** O que mais existe em `at` (onde o script pode estar) e não é o que foi mostrado nem está no comando. */
async function otherVersions(
  script: ApprovalScript,
  at: string[],
  texts: ReadonlySet<string>
): Promise<string[]> {
  const shown = new Set([script.sha, ...[...texts].map(hashOf)])
  const out = new Set<string>()
  for (const path of script.created ? at : at.slice(1)) {
    const v = await readScriptPreview(
      { interpreter: script.interpreter, path, status: 'pending' },
      '/',
      true
    )
    // um programa compilado no lugar de outro: não há texto a ver em nenhum
    if (v.status !== 'missing' && !shown.has(v.sha) && !(v.exe && script.exe))
      out.add(v.sha ?? v.status)
  }
  return [...out]
}

/** Os scripts de `command` ainda são os que o juiz ou você viram (`seen`, lido com `full`)? */
export async function sameScripts(
  seen: ApprovalCheck,
  dir: string,
  command: string
): Promise<boolean> {
  const again = await fillScriptPreviews(
    {
      ...seen,
      items: seen.items.map((it) =>
        it.script?.resolved
          ? {
              ...it,
              script: {
                interpreter: it.script.interpreter,
                path: it.script.path,
                status: 'pending' as const
              }
            }
          : it
      )
    },
    dir,
    true,
    command
  )
  const key = (s: ApprovalScript | undefined): string =>
    JSON.stringify([s?.resolved, s?.sha, s?.status, s?.others])
  return again.items.every((it, i) => key(it.script) === key(seen.items[i].script))
}
