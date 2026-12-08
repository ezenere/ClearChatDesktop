// Sessões do Claude Code que o ClearChat deixa no disco do usuário (só fs — sem Electron nem banco,
// testado em e2e/claudeSessions.test.ts com um HOME temporário). O CLI grava cada sessão em
// `claudeProjectsDir(cwd, env)` (`~/.claude/projects/<pasta de trabalho do motor>/`): um
// `<id>.jsonl` com a conversa inteira em texto puro, às vezes com uma pasta `<id>/` (ex.:
// `tool-results/`). Quem apaga: a exclusão de uma sessão/chat (`removeClaudeSession`, pelos ids
// lidos antes do cascade — `nativeSessions.ts`) e a varredura do início do app (`sweepClaudeSessions`:
// o que nenhuma linha de `engine_sessions` usa mais). NUNCA mexem em outra pasta de
// `~/.claude/projects` (as do usuário, em outros projetos): o chamador passa a pasta do motor e
// só entram aqui nomes que são um UUID.
import { lstatSync, readdirSync, rmSync, statSync } from 'fs'
import { join } from 'path'

/** Id de sessão do Claude Code: um UUID (o mesmo formato de `--session-id`). */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isClaudeSessionId = (id: unknown): id is string =>
  typeof id === 'string' && SESSION_ID.test(id)

/** Uma hora: nada mais novo que isso é varrido (turno em andamento, resposta ainda sendo gravada). */
export const SWEEP_MIN_AGE_MS = 3_600_000

export interface Freed {
  /** Sessões (ou sobras do `.prompts`) apagadas. */
  files: number
  bytes: number
}

/** Tamanho em bytes de um arquivo ou pasta (sem seguir links simbólicos). 0 se sumiu. */
function sizeOf(path: string, depth = 0): number {
  try {
    const st = lstatSync(path)
    if (!st.isDirectory()) return st.size
    if (depth > 8) return 0
    let n = 0
    for (const e of readdirSync(path)) n += sizeOf(join(path, e), depth + 1)
    return n
  } catch {
    return 0
  }
}

/** Mais recente mtime de um arquivo ou pasta (e do que há dentro, até 3 níveis). 0 se sumiu. */
function newestMtime(path: string, depth = 0): number {
  try {
    const st = lstatSync(path)
    let t = st.mtimeMs
    if (st.isDirectory() && depth < 3)
      for (const e of readdirSync(path)) t = Math.max(t, newestMtime(join(path, e), depth + 1))
    return t
  } catch {
    return 0
  }
}

/**
 * Apaga a sessão `id` de `projectsDir`: o `<id>.jsonl` e a pasta `<id>/`. Melhor esforço: nunca lança.
 * Retorna os bytes liberados (0 = nada havia). Id que não é um UUID não faz nada.
 */
export function removeClaudeSession(projectsDir: string, id: string): number {
  if (!isClaudeSessionId(id)) return 0
  let bytes = 0
  for (const name of [`${id}.jsonl`, id]) {
    const path = join(projectsDir, name)
    try {
      const n = sizeOf(path)
      rmSync(path, { recursive: true, force: true })
      bytes += n
    } catch {
      /* melhor esforço: a varredura do próximo início tenta de novo */
    }
  }
  return bytes
}

export interface SweepOptions {
  /** A pasta de sessões DO MOTOR (`claudeProjectsDir(cwd, env)`) — nunca a raiz de `projects`. */
  projectsDir: string
  /** `<pasta de trabalho do motor>/.prompts` (system prompts por turno; sobram se o app cai no meio). */
  promptsDir?: string
  /** Ids de sessão nativa que alguma linha de `engine_sessions` usa (não se apagam). */
  keep: ReadonlySet<string>
  /** Turnos em andamento neste processo (não se apagam). */
  active?: ReadonlySet<string>
  now?: number
  minAgeMs?: number
}

/**
 * Apaga as sessões órfãs do motor: `<uuid>.jsonl` (e a pasta `<uuid>/`) que ninguém usa e que não
 * mudaram na última hora (nem o arquivo, nem a pasta, nem o que há dentro dela), e as sobras do
 * `.prompts` com mais de 1 h. Só olha UUIDs nesta pasta; o resto (outros arquivos, pastas) fica.
 * Melhor esforço: erro num item não para os outros.
 */
export function sweepClaudeSessions(o: SweepOptions): Freed {
  const now = o.now ?? Date.now()
  const minAge = o.minAgeMs ?? SWEEP_MIN_AGE_MS
  const freed: Freed = { files: 0, bytes: 0 }

  let names: string[] = []
  try {
    names = readdirSync(o.projectsDir)
  } catch {
    /* pasta inexistente: nada a varrer */
  }
  const ids = new Set<string>()
  for (const name of names) {
    const id = name.endsWith('.jsonl') ? name.slice(0, -'.jsonl'.length) : name
    if (isClaudeSessionId(id)) ids.add(id)
  }
  const lc = (set?: ReadonlySet<string>): Set<string> =>
    new Set([...(set ?? [])].map((x) => String(x).toLowerCase()))
  const keep = lc(o.keep)
  const active = lc(o.active)
  for (const id of ids) {
    if (keep.has(id.toLowerCase()) || active.has(id.toLowerCase())) continue
    const jsonl = join(o.projectsDir, `${id}.jsonl`)
    const dir = join(o.projectsDir, id)
    // o mais novo entre o arquivo e a pasta: um turno ainda grava num deles
    const newest = Math.max(newestMtime(jsonl), newestMtime(dir))
    if (newest > now - minAge) continue
    const bytes = removeClaudeSession(o.projectsDir, id)
    if (bytes > 0 || newest > 0) {
      freed.files++
      freed.bytes += bytes
    }
  }

  if (o.promptsDir) {
    let prompts: string[] = []
    try {
      prompts = readdirSync(o.promptsDir)
    } catch {
      /* sem pasta */
    }
    for (const name of prompts) {
      const path = join(o.promptsDir, name)
      try {
        const st = statSync(path)
        if (!st.isFile() || st.mtimeMs > now - minAge) continue
        rmSync(path, { force: true })
        freed.files++
        freed.bytes += st.size
      } catch {
        /* melhor esforço */
      }
    }
  }
  return freed
}
