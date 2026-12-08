// Subagente isolado num worktree (protocolo 1.25.0, SYNC_PROTOCOL §4.3.6 — "Subagente isolado num
// worktree"; SPEC → "Subagente isolado num worktree"). Sem Electron (testável no Node puro).
//
// `delegate_task.worktree` = repositórios git (caminhos relativos à raiz do chat; "." = a própria
// raiz) em que o subagente trabalha numa cópia própria (`git worktree add --detach`), em
// `<userData>/worktrees/<id do subagente>/<caminho do repo>`. A pasta do subagente é a RAIZ da sessão
// dele (o shell começa nela, as tools resolvem nela, a confinação vale nela).
//
// Base = o estado atual do repositório, inclusive o que não foi commitado: um commit "base" feito
// com um ÍNDICE TEMPORÁRIO (cópia do índice do usuário + `git add -u` + os arquivos novos não
// ignorados) — o índice, o HEAD, os refs e a árvore de trabalho do original nunca são tocados (só
// objetos novos no banco de objetos e o registro do worktree em `.git/worktrees`). É o que o
// `git stash create` + cópia dos arquivos novos faria, só que o commit já inclui os arquivos novos
// (o patch final não os devolve como "novos") e não trava com um merge em andamento.
//
// Fim da execução (concluído, erro ou cancelado): o PRÓPRIO índice do worktree (`git add -A`) gera,
// por repositório, `<repo-sanitizado>.patch` (diff binário contra a base, arquivos novos inclusos)
// e a linha de resultado do pai. `subagent_changes`: show / apply / discard.
//
// apply = merge de 3 vias POR ARQUIVO feito aqui (base × árvore original × resultado do subagente,
// com `git merge-file`): só escreve arquivos da árvore de trabalho. Nunca usa o índice do usuário
// (não há o que restaurar: `git apply --3way` implica `--index` e exige o índice batendo com os
// arquivos), nunca commita e não perde o que mudou na árvore original desde a base; conflito deixa
// os marcadores de conflito no arquivo e entra na lista.
import { spawn } from 'child_process'
import { randomUUID } from 'crypto'
import { createWriteStream, mkdirSync, promises as fs, readFileSync, writeFileSync } from 'fs'
import { renameSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'

// ---------------- pasta e registro ----------------

const HOOKS_DIR = '.nohooks'
const TMP_DIR = '.tmp'
/** Pontas de dependência ignoradas (na raiz do repo) ligadas por link simbólico ao original. */
export const DEP_DIRS = ['node_modules', '.venv']
/** Worktree pendente (com mudanças que ninguém aplicou nem descartou) há mais que isto: só vai ao log. */
export const PENDING_LOG_DAYS = 7

let baseDir: string | null = null
/** index.ts: userData/worktrees; testes: pasta temporária. */
export function setWorktreeDir(d: string | null): void {
  baseDir = d ? resolve(d) : null
  cache.clear()
}
export function worktreeDir(): string {
  return baseDir ?? join(tmpdir(), 'clearchat-worktrees')
}

export interface WtRepo {
  /** Caminho relativo à raiz do chat (do delegate), com "/" ("." = a própria raiz). */
  rel: string
  /** Repositório original (absoluto, a raiz do repo). */
  repo: string
  /** Cópia isolada deste repo (absoluto). */
  path: string
  /** Commit base: o estado do repo no lançamento (inclusive o não commitado). */
  base: string
  /** HEAD do repo no lançamento. */
  head: string
  /** Nome do arquivo do patch, dentro da pasta do subagente (`<repo-sanitizado>.patch`). */
  patch: string
  /** Dependências ligadas por link simbólico (nomes dentro do repo). */
  links: string[]
}

export interface ChangeFile {
  status: 'A' | 'M' | 'D' | 'R' | 'T'
  path: string
  oldPath?: string
  /** null = binário. */
  added: number | null
  deleted: number | null
}

export interface RepoChanges {
  rel: string
  files: ChangeFile[]
  added: number
  deleted: number
  binary: number
  /** Caminho do .patch (null = sem mudanças). */
  patch: string | null
}

export interface WtManifest {
  version: 1
  sessionId: string
  chatId: string
  parentSessionId: string | null
  /** Raiz da sessão que lançou o subagente (a "árvore original" do apply). */
  originalRoot: string
  /** Pasta do subagente = raiz da sessão dele. */
  root: string
  createdAt: number
  /** `active`: a cópia existe; `gone`: removida (aplicada, descartada ou sem mudanças) — refeita se ele for retomado. */
  state: 'active' | 'gone'
  /** O que o delegate pediu (para refazer a cópia ao retomar). */
  specs: string[]
  repos: WtRepo[]
  /** Último resultado (instantâneo do patch). */
  last?: { at: number; repos: RepoChanges[] }
}

const cache = new Map<string, WtManifest | null>()
const SAFE_ID = /^[\w-]{1,100}$/

const manifestFile = (sessionId: string): string => join(worktreeDir(), `${sessionId}.json`)
export const worktreeRootOf = (sessionId: string): string => join(worktreeDir(), sessionId)

function parseManifest(raw: unknown): WtManifest | null {
  if (!raw || typeof raw !== 'object') return null
  const m = raw as Partial<WtManifest>
  if (m.version !== 1 || typeof m.sessionId !== 'string' || !SAFE_ID.test(m.sessionId)) return null
  if (typeof m.chatId !== 'string' || typeof m.root !== 'string' || !Array.isArray(m.repos))
    return null
  return {
    version: 1,
    sessionId: m.sessionId,
    chatId: m.chatId,
    parentSessionId: typeof m.parentSessionId === 'string' ? m.parentSessionId : null,
    originalRoot: String(m.originalRoot ?? ''),
    root: m.root,
    createdAt: typeof m.createdAt === 'number' ? m.createdAt : Date.now(),
    state: m.state === 'gone' ? 'gone' : 'active',
    specs: Array.isArray(m.specs) ? m.specs.filter((x): x is string => typeof x === 'string') : [],
    repos: m.repos as WtRepo[],
    ...(m.last ? { last: m.last } : {})
  }
}

/** Registro do subagente (null = nunca teve worktree). Lido do disco uma vez (cache em memória). */
export function loadManifest(sessionId: string): WtManifest | null {
  if (!SAFE_ID.test(sessionId)) return null
  if (cache.has(sessionId)) return cache.get(sessionId) ?? null
  let m: WtManifest | null
  try {
    m = parseManifest(JSON.parse(readFileSync(manifestFile(sessionId), 'utf8')))
  } catch {
    m = null
  }
  cache.set(sessionId, m)
  return m
}

function saveManifest(m: WtManifest): void {
  mkdirSync(worktreeDir(), { recursive: true })
  const file = manifestFile(m.sessionId)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(m, null, 1))
  renameSync(tmp, file)
  cache.set(m.sessionId, m)
}

function dropManifest(sessionId: string): void {
  cache.set(sessionId, null)
  rmSync(manifestFile(sessionId), { force: true })
}

/** O subagente foi lançado com worktree (tem registro)? */
export const hasWorktree = (sessionId: string): boolean => loadManifest(sessionId) !== null

/** Raiz da sessão do subagente com a cópia ativa; null = sem worktree ou cópia removida. */
export function activeRoot(sessionId: string): string | null {
  const m = loadManifest(sessionId)
  return m && m.state === 'active' ? m.root : null
}

// ---------------- git ----------------

// sem parâmetros-propriedade (`readonly x` no constructor): os testes rodam o main em modo
// strip-only do Node, que não aceita essa sintaxe
export class GitError extends Error {
  readonly code: number
  readonly stderr: string
  constructor(message: string, code: number, stderr: string) {
    super(message)
    this.name = 'GitError'
    this.code = code
    this.stderr = stderr
  }
}

interface GitRun {
  code: number
  out: Buffer
  err: string
}
interface GitOpts {
  env?: Record<string, string>
  input?: string | Buffer
  signal?: AbortSignal
  /** Grava o stdout neste arquivo (patches grandes) em vez de guardar na memória. */
  toFile?: string
  timeoutMs?: number
}

function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_EDITOR: 'true',
    GIT_PAGER: 'cat',
    ...extra
  }
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY'])
    if (!(k in extra)) delete env[k]
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

function gitPrefix(): string[] {
  return [
    // hooks do repo (husky, post-checkout…) não rodam nas operações do app
    '-c',
    `core.hooksPath=${join(worktreeDir(), HOOKS_DIR)}`,
    '-c',
    'core.quotepath=false',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'commit.gpgsign=false',
    '-c',
    'gc.auto=0'
  ]
}

/** Roda o git (sem shell). Não lança por código de saída ≠ 0 (só se não achar o git). */
function runGit(cwd: string, args: string[], o: GitOpts = {}): Promise<GitRun> {
  return new Promise((resolveP, rejectP) => {
    try {
      mkdirSync(join(worktreeDir(), HOOKS_DIR), { recursive: true })
    } catch {
      /* sem a pasta o git só usa os hooks do repo */
    }
    if (o.signal?.aborted) return rejectP(new Error('Cancelado.'))
    const child = spawn('git', [...gitPrefix(), ...args], {
      cwd,
      env: gitEnv(o.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    const chunks: Buffer[] = []
    let err = ''
    let sink: ReturnType<typeof createWriteStream> | null = null
    let sinkDone: Promise<void> = Promise.resolve()
    if (o.toFile) {
      sink = createWriteStream(o.toFile)
      sinkDone = new Promise((r) => {
        sink!.on('close', () => r())
        sink!.on('error', () => r())
      })
      child.stdout.pipe(sink)
    } else child.stdout.on('data', (d: Buffer) => chunks.push(d))
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < 20_000) err += d.toString('utf8')
    })
    const onAbort = (): void => {
      child.kill('SIGKILL')
    }
    o.signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(onAbort, o.timeoutMs ?? 10 * 60_000)
    child.on('error', (e) => {
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      rejectP(
        (e as NodeJS.ErrnoException).code === 'ENOENT'
          ? new Error('git não encontrado no PATH (o isolamento em worktree precisa do git).')
          : e
      )
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      o.signal?.removeEventListener('abort', onAbort)
      void sinkDone.then(() => {
        if (o.signal?.aborted) return rejectP(new Error('Cancelado.'))
        resolveP({ code: code ?? -1, out: Buffer.concat(chunks), err })
      })
    })
    if (o.input !== undefined) child.stdin.end(o.input)
    else child.stdin.end()
  })
}

const firstLines = (s: string, n = 4): string =>
  s
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, n)
    .join(' · ')

/** Como runGit, mas lança GitError se o código de saída não for 0; devolve o stdout. */
async function gitOk(cwd: string, args: string[], o: GitOpts = {}): Promise<Buffer> {
  const r = await runGit(cwd, args, o)
  if (r.code !== 0)
    throw new GitError(`git ${args[0]}: ${firstLines(r.err) || `código ${r.code}`}`, r.code, r.err)
  return r.out
}
const gitText = async (cwd: string, args: string[], o: GitOpts = {}): Promise<string> =>
  (await gitOk(cwd, args, o)).toString('utf8').trim()

// ---------------- caminhos ----------------

const toPosix = (p: string): string => p.split(sep).join('/')

/** `p` está DENTRO de `dir` (não é o próprio `dir`). */
function strictlyInside(dir: string, p: string): boolean {
  const rel = relative(dir, p)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}
const insideOrSame = (dir: string, p: string): boolean =>
  resolve(dir) === resolve(p) || strictlyInside(dir, p)

/** `<repo-sanitizado>`: o nome do .patch ("." → "raiz"). */
export function patchName(rel: string, taken: Set<string> = new Set()): string {
  let base =
    rel === '.'
      ? 'raiz'
      : rel
          .replace(/[\\/]+/g, '__')
          .replace(/[^\w.@+-]/g, '_')
          .replace(/^\.+/, '_')
  if (!base) base = 'repo'
  let name = `${base}.patch`
  for (let i = 2; taken.has(name); i++) name = `${base}-${i}.patch`
  return name
}

// ---------------- validação dos repositórios ----------------

export interface RepoSpec {
  /** Relativo à raiz, com "/" ("." = a raiz). */
  rel: string
  /** Absoluto (real). */
  repo: string
}

/**
 * `worktree` do delegate_task → repositórios válidos (cada caminho: dentro da raiz, a RAIZ de um
 * repositório git, com ao menos um commit). Ausente/vazio → `{ ok: [] }` (sem isolamento). Qualquer
 * problema → `{ error }` claro (nada é criado).
 */
export async function resolveRepos(
  root: string,
  input: unknown
): Promise<{ ok: RepoSpec[] } | { error: string }> {
  if (input === undefined || input === null || input === '') return { ok: [] }
  const list = typeof input === 'string' ? [input] : input
  if (!Array.isArray(list) || list.some((p) => typeof p !== 'string' || !p.trim()))
    return {
      error:
        'Erro: "worktree" deve ser uma lista de caminhos de repositórios git (relativos à raiz; "." = a própria raiz).'
    }
  if (!list.length) return { ok: [] }
  let rootReal: string
  try {
    rootReal = await fs.realpath(root)
  } catch {
    return { error: `Erro: a raiz desta sessão não existe: ${root}` }
  }
  const out: RepoSpec[] = []
  for (const raw of list as string[]) {
    const abs = resolve(root, raw.trim())
    if (!insideOrSame(root, abs))
      return {
        error: `Erro: worktree "${raw}" fica fora da raiz desta sessão (${root}); só repositórios dentro dela.`
      }
    let real: string
    try {
      real = await fs.realpath(abs)
      if (!(await fs.stat(real)).isDirectory()) throw new Error('não é pasta')
    } catch {
      return { error: `Erro: worktree "${raw}": a pasta não existe (raiz: ${root}).` }
    }
    if (!insideOrSame(rootReal, real))
      return {
        error: `Erro: worktree "${raw}" aponta (link) para fora da raiz desta sessão (${root}).`
      }
    let top: string
    try {
      top = await gitText(real, ['rev-parse', '--show-toplevel'])
    } catch {
      return {
        error: `Erro: worktree "${raw}" não é um repositório git (nem está dentro de um). Liste a pasta onde fica o .git de cada repositório (relativa à raiz: ${root}).`
      }
    }
    let topReal: string
    try {
      topReal = await fs.realpath(top)
    } catch {
      topReal = top
    }
    if (resolve(topReal) !== resolve(real)) {
      const rel = toPosix(relative(rootReal, topReal)) || '.'
      return {
        error: `Erro: worktree "${raw}" fica dentro do repositório git "${rel}" mas não é a raiz dele — liste a raiz do repositório ("${rel}").`
      }
    }
    const headR = await runGit(real, ['rev-parse', '--verify', '-q', 'HEAD^{commit}'])
    if (headR.code !== 0)
      return {
        error: `Erro: worktree "${raw}": o repositório ainda não tem nenhum commit (o worktree parte do HEAD).`
      }
    const rel = toPosix(relative(rootReal, real)) || '.'
    if (!out.some((o) => o.rel === rel)) out.push({ rel, repo: real })
  }
  // mais rasos primeiro: "." antes dos aninhados
  out.sort((a, b) => depthOf(a.rel) - depthOf(b.rel) || a.rel.localeCompare(b.rel))
  return { ok: out }
}
const depthOf = (rel: string): number => (rel === '.' ? 0 : rel.split('/').length)

// ---------------- criação ----------------

const AUTHOR = {
  GIT_AUTHOR_NAME: 'ClearChat',
  GIT_AUTHOR_EMAIL: 'clearchat@localhost',
  GIT_COMMITTER_NAME: 'ClearChat',
  GIT_COMMITTER_EMAIL: 'clearchat@localhost'
}

/**
 * Commit base do repositório: o estado atual (HEAD + modificações rastreadas + arquivos novos não
 * ignorados), montado num ÍNDICE TEMPORÁRIO — o índice do usuário só é lido (copiado).
 */
async function makeBase(repo: string, head: string, signal?: AbortSignal): Promise<string> {
  const tmpDir = join(worktreeDir(), TMP_DIR)
  await fs.mkdir(tmpDir, { recursive: true })
  const idx = join(tmpDir, `${randomUUID()}.index`)
  try {
    const gitIndex = resolve(repo, await gitText(repo, ['rev-parse', '--git-path', 'index']))
    try {
      await fs.copyFile(gitIndex, idx)
    } catch {
      // sem índice (clone sem checkout): parte do HEAD
      await gitOk(repo, ['read-tree', 'HEAD'], { env: { GIT_INDEX_FILE: idx }, signal })
    }
    const env = { GIT_INDEX_FILE: idx }
    // modificações rastreadas (e remoções), inclusive o que está no índice do usuário
    await gitOk(repo, ['add', '-u'], { env, signal })
    // arquivos novos não ignorados; pastas (repositórios aninhados) ficam de fora
    const others = await gitOk(repo, ['ls-files', '--others', '--exclude-standard', '-z'], {
      signal
    })
    // dependências (node_modules, .venv) não vão na base nem mesmo se o repo não as ignora: viram
    // link para as do original (um .venv/node_modules sem .gitignore teria milhares de arquivos)
    const isDep = (p: string): boolean => DEP_DIRS.some((d) => p === d || p.startsWith(`${d}/`))
    const files = others
      .toString('utf8')
      .split('\0')
      .filter((p) => p && !p.endsWith('/') && !isDep(p))
    if (files.length)
      await gitOk(repo, ['update-index', '--add', '-z', '--stdin'], {
        env,
        signal,
        input: files.join('\0') + '\0'
      })
    const tree = await gitText(repo, ['write-tree'], { env, signal })
    const headTree = await gitText(repo, ['rev-parse', 'HEAD^{tree}'], { signal })
    if (tree === headTree) return head
    return await gitText(
      repo,
      ['commit-tree', tree, '-p', head, '-m', 'ClearChat: estado de partida do subagente'],
      { env: AUTHOR, signal }
    )
  } finally {
    await fs.rm(idx, { force: true })
  }
}

async function addRepoWorktree(
  root: string,
  spec: RepoSpec,
  taken: Set<string>,
  signal?: AbortSignal
): Promise<WtRepo> {
  const head = await gitText(spec.repo, ['rev-parse', '--verify', 'HEAD^{commit}'], { signal })
  const base = await makeBase(spec.repo, head, signal)
  const path = spec.rel === '.' ? root : join(root, ...spec.rel.split('/'))
  await fs.mkdir(dirname(path), { recursive: true })
  await gitOk(spec.repo, ['worktree', 'add', '--detach', path, base], { signal })
  const links: string[] = []
  for (const dep of DEP_DIRS) {
    const src = join(spec.repo, dep)
    const dst = join(path, dep)
    try {
      if (!(await fs.stat(src)).isDirectory()) continue
    } catch {
      continue
    }
    // versionada no repo: já veio no checkout
    const exists = await fs.lstat(dst).then(
      () => true,
      () => false
    )
    if (exists) continue
    try {
      await fs.symlink(src, dst, process.platform === 'win32' ? 'junction' : 'dir')
      links.push(dep)
    } catch {
      /* sem permissão para link: o subagente roda sem as dependências */
    }
  }
  const patch = patchName(spec.rel, taken)
  taken.add(patch)
  return { rel: spec.rel, repo: spec.repo, path, base, head, patch, links }
}

export interface CreateOpts {
  sessionId: string
  chatId: string
  parentSessionId: string | null
  /** Raiz da sessão que lança o subagente. */
  originalRoot: string
  repos: RepoSpec[]
  /** O que o delegate pediu (guardado para refazer a cópia). */
  specs?: string[]
  signal?: AbortSignal
}

/** Cria a pasta do subagente e um worktree por repositório. Falhou → desfaz tudo e `{ error }`. */
export async function createWorktree(
  o: CreateOpts
): Promise<{ manifest: WtManifest } | { error: string }> {
  if (!SAFE_ID.test(o.sessionId)) return { error: 'Erro: id de subagente inválido.' }
  const root = worktreeRootOf(o.sessionId)
  const m: WtManifest = {
    version: 1,
    sessionId: o.sessionId,
    chatId: o.chatId,
    parentSessionId: o.parentSessionId,
    originalRoot: resolve(o.originalRoot),
    root,
    createdAt: Date.now(),
    state: 'active',
    specs: o.specs ?? o.repos.map((r) => r.rel),
    repos: []
  }
  try {
    await fs.mkdir(worktreeDir(), { recursive: true })
    await fs.rm(root, { recursive: true, force: true }) // sobra de uma tentativa anterior
    await fs.mkdir(root, { recursive: true })
    const taken = new Set<string>()
    for (const spec of o.repos) m.repos.push(await addRepoWorktree(root, spec, taken, o.signal))
    saveManifest(m)
    return { manifest: m }
  } catch (e) {
    await teardown(m).catch(() => {})
    // o repositório da tentativa que falhou no meio ainda pode ter o registro do worktree
    for (const spec of o.repos) await runGit(spec.repo, ['worktree', 'prune']).catch(() => null)
    dropManifest(o.sessionId)
    const msg = e instanceof Error ? e.message : String(e)
    return { error: `Erro: não foi possível criar a cópia isolada (worktree): ${msg}` }
  }
}

/**
 * Antes de rodar um turno do subagente: a cópia precisa existir. Removida (aplicada, descartada ou
 * sem mudanças) e ele foi retomado → refaz a partir do estado ATUAL da árvore original.
 */
export async function ensureWorktree(
  sessionId: string,
  signal?: AbortSignal
): Promise<{ root: string } | { error: string }> {
  if (!loadManifest(sessionId)) return { error: 'Erro: este subagente não tem worktree.' }
  // sempre sob a trava: o fim da execução anterior (patch, remoção sem mudanças) pode estar rodando
  return locked(sessionId, async () => {
    const cur = loadManifest(sessionId)
    if (!cur) return { error: 'Erro: este subagente não tem worktree.' }
    if (cur.state === 'active') {
      const alive = await fs.stat(cur.root).then(
        (s) => s.isDirectory(),
        () => false
      )
      if (alive) return { root: cur.root }
      // a pasta sumiu por fora: tira o registro dos worktrees no git e refaz
      await teardown(cur).catch(() => {})
    }
    const r = await resolveRepos(cur.originalRoot, cur.specs)
    if ('error' in r) return { error: r.error }
    const created = await createWorktree({
      sessionId,
      chatId: cur.chatId,
      parentSessionId: cur.parentSessionId,
      originalRoot: cur.originalRoot,
      repos: r.ok,
      specs: cur.specs,
      signal
    })
    if ('error' in created) {
      // continua com registro (cópia removida): nunca cai para a árvore original sem aviso
      saveManifest({ ...cur, state: 'gone', repos: [] })
      return { error: created.error }
    }
    return { root: created.manifest.root }
  })
}

// ---------------- remoção ----------------

/** A pasta do subagente é mesmo uma pasta nossa (nunca apaga fora de userData/worktrees/<id>). */
function ownFolder(m: Pick<WtManifest, 'root' | 'sessionId'>): boolean {
  return (
    resolve(m.root) === resolve(worktreeRootOf(m.sessionId)) &&
    strictlyInside(worktreeDir(), m.root) &&
    SAFE_ID.test(m.sessionId)
  )
}

/**
 * A cópia de um repo é mesmo nossa: dentro de `userData/worktrees` e nunca o repo original (nem algo
 * que o contenha). Um registro corrompido nunca leva a um `rm -rf` fora da pasta das cópias.
 */
function ownCopy(r: Pick<WtRepo, 'path' | 'repo'>): boolean {
  return (
    strictlyInside(worktreeDir(), r.path) &&
    !insideOrSame(r.path, r.repo) &&
    !insideOrSame(r.repo, r.path)
  )
}

async function removeRepo(r: WtRepo): Promise<void> {
  if (!ownCopy(r)) {
    console.error('[clearchat] worktree: caminho fora da pasta das cópias, não removido', r.path)
    return
  }
  // links das dependências primeiro: nenhuma remoção recursiva passa por eles
  for (const dep of r.links) {
    const l = join(r.path, dep)
    try {
      if ((await fs.lstat(l)).isSymbolicLink()) await fs.unlink(l)
    } catch {
      /* já saiu */
    }
  }
  const repoAlive = await fs.stat(r.repo).then(
    () => true,
    () => false
  )
  if (repoAlive) {
    await runGit(r.repo, ['worktree', 'remove', '--force', '--force', r.path]).catch(() => null)
  }
  await fs.rm(r.path, { recursive: true, force: true }).catch(() => {})
  if (repoAlive) await runGit(r.repo, ['worktree', 'prune']).catch(() => null)
}

/** Remove as cópias (repos aninhados antes dos que os contêm), os patches e a pasta. */
async function teardown(m: WtManifest, only?: Set<string>): Promise<void> {
  const repos = [...m.repos].sort((a, b) => depthOf(b.rel) - depthOf(a.rel))
  for (const r of repos) if (!only || only.has(r.rel)) await removeRepo(r)
  const left = m.repos.filter((r) => only && !only.has(r.rel))
  if (!left.length && ownFolder(m)) {
    // não segue links: o que sobrou de symlink é só desvinculado
    await fs.rm(m.root, { recursive: true, force: true }).catch(() => {})
  } else {
    for (const r of m.repos)
      if (!left.includes(r)) await fs.rm(join(m.root, r.patch), { force: true }).catch(() => {})
  }
}

/** Marca como removida (a pasta já saiu) e guarda o registro para uma retomada. */
function markGone(m: WtManifest, rels?: Set<string>): void {
  m.repos = rels ? m.repos.filter((r) => !rels.has(r.rel)) : []
  if (!m.repos.length) {
    m.state = 'gone'
    delete m.last
  } else if (m.last)
    m.last = { at: m.last.at, repos: m.last.repos.filter((c) => !rels?.has(c.rel)) }
  saveManifest(m)
}

// ---------------- travas por subagente ----------------

const chains = new Map<string, Promise<unknown>>()
function locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(id) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.then(
    () => undefined,
    () => undefined
  )
  chains.set(id, tail)
  void tail.then(() => {
    if (chains.get(id) === tail) chains.delete(id)
  })
  return next
}

// ---------------- instantâneo / patch ----------------

/** Caminhos (relativos ao repo) que o `git add -A` do worktree NÃO pode pegar. */
function excludesFor(m: WtManifest, r: WtRepo): string[] {
  const ex = new Set<string>(r.links)
  for (const o of m.repos) {
    const patch = join(m.root, o.patch)
    if (strictlyInside(r.path, patch)) ex.add(toPosix(relative(r.path, patch)))
    if (o !== r && strictlyInside(r.path, o.path)) ex.add(toPosix(relative(r.path, o.path)))
  }
  return [...ex]
}

interface Snapshot extends RepoChanges {
  /** Árvore do resultado do subagente (índice do worktree). */
  tree: string
}

function parseNumstat(buf: Buffer): Map<string, { a: number | null; d: number | null }> {
  const out = new Map<string, { a: number | null; d: number | null }>()
  const t = buf.toString('utf8').split('\0')
  for (let i = 0; i < t.length; i++) {
    const m = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(t[i])
    if (!m) continue
    const a = m[1] === '-' ? null : Number(m[1])
    const d = m[2] === '-' ? null : Number(m[2])
    if (m[3] === '') {
      out.set(t[i + 2] ?? '', { a, d }) // renomeado: "old\0new\0"
      i += 2
    } else out.set(m[3], { a, d })
  }
  return out
}

function parseNameStatus(buf: Buffer): { status: string; path: string; oldPath?: string }[] {
  const out: { status: string; path: string; oldPath?: string }[] = []
  const t = buf.toString('utf8').split('\0')
  for (let i = 0; i < t.length; i++) {
    const s = t[i]
    if (!s) continue
    if (s[0] === 'R' || s[0] === 'C') {
      out.push({ status: 'R', oldPath: t[i + 1], path: t[i + 2] ?? '' })
      i += 2
    } else {
      out.push({ status: s[0], path: t[i + 1] ?? '' })
      i += 1
    }
  }
  return out
}

const DIFF_ARGS = [
  'diff',
  '--cached',
  '-M',
  '--no-ext-diff',
  '--no-color',
  '--src-prefix=a/',
  '--dst-prefix=b/'
]

/**
 * Registra o worktree no PRÓPRIO índice dele (`git add -A`), lista as mudanças contra a base e, com
 * `patch`, grava `<pasta>/<repo-sanitizado>.patch` (diff binário completo). O índice do original não
 * é tocado.
 */
async function snapshot(
  m: WtManifest,
  r: WtRepo,
  o: { patch: boolean; signal?: AbortSignal }
): Promise<Snapshot> {
  const ex = excludesFor(m, r).map((e) => `:(exclude,top,literal)${e}`)
  await gitOk(r.path, ['add', '-A', '--', '.', ...ex], { signal: o.signal })
  const tree = await gitText(r.path, ['write-tree'], { signal: o.signal })
  const stat = await gitOk(r.path, [...DIFF_ARGS, '--numstat', '-z', r.base], { signal: o.signal })
  const names = await gitOk(r.path, [...DIFF_ARGS, '--name-status', '-z', r.base], {
    signal: o.signal
  })
  const nums = parseNumstat(stat)
  const files: ChangeFile[] = parseNameStatus(names).map((f) => {
    const n = nums.get(f.path)
    return {
      status: (['A', 'M', 'D', 'R', 'T'].includes(f.status)
        ? f.status
        : 'M') as ChangeFile['status'],
      path: f.path,
      ...(f.oldPath ? { oldPath: f.oldPath } : {}),
      added: n ? n.a : 0,
      deleted: n ? n.d : 0
    }
  })
  const patchFile = join(m.root, r.patch)
  let patch: string | null = null
  if (files.length) {
    if (o.patch) {
      const tmp = `${patchFile}.${process.pid}.tmp`
      await gitOk(r.path, [...DIFF_ARGS, '--binary', '--full-index', r.base], {
        toFile: tmp,
        signal: o.signal
      })
      await fs.rename(tmp, patchFile)
    }
    patch = patchFile
  } else await fs.rm(patchFile, { force: true })
  return {
    rel: r.rel,
    files,
    added: files.reduce((s, f) => s + (f.added ?? 0), 0),
    deleted: files.reduce((s, f) => s + (f.deleted ?? 0), 0),
    binary: files.filter((f) => f.added === null).length,
    patch,
    tree
  }
}

const strip = (s: Snapshot): RepoChanges => ({
  rel: s.rel,
  files: s.files,
  added: s.added,
  deleted: s.deleted,
  binary: s.binary,
  patch: s.patch
})

// ---------------- texto do resultado ----------------

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** "3 arquivos (+120 −8)" / "2 arquivos (+10 −0, 1 binário)". */
export function formatStat(c: Pick<RepoChanges, 'files' | 'added' | 'deleted' | 'binary'>): string {
  const lines = `+${c.added} −${c.deleted}`
  const bin = c.binary ? `, ${plural(c.binary, 'binário', 'binários')}` : ''
  return `${plural(c.files.length, 'arquivo', 'arquivos')} (${lines}${bin})`
}

/** Uma linha por repositório + como agir (vai no resultado do delegate / no callback). */
export function changesNote(
  sessionId: string,
  repos: RepoChanges[],
  o: { removed?: boolean; error?: string; root?: string } = {}
): string {
  if (o.error)
    return `[Cópia isolada (worktree): não foi possível gerar o patch (${o.error}). A cópia continua em ${o.root ?? worktreeRootOf(sessionId)}; veja com subagent_changes id=${sessionId} action=show.]`
  const changed = repos.filter((c) => c.files.length)
  if (!changed.length)
    return o.removed
      ? '[Cópia isolada (worktree): o subagente não deixou mudanças em nenhum repositório; a cópia foi removida.]'
      : '[Cópia isolada (worktree): o subagente não deixou mudanças.]'
  const lines = repos.map((c) =>
    c.files.length ? `- ${c.rel}: ${formatStat(c)} · patch: ${c.patch}` : `- ${c.rel}: sem mudanças`
  )
  return [
    '[Mudanças do subagente numa cópia isolada (worktree) — nada foi commitado nem aplicado na árvore original]',
    ...lines,
    `Veja/aplique/descarte com subagent_changes id=${sessionId} (action: show | apply | discard).`
  ].join('\n')
}

// Nota da última execução de cada subagente (o runner a junta ao resultado/callback).
const notes = new Map<string, string>()
export const worktreeNote = (sessionId: string): string => notes.get(sessionId) ?? ''

/**
 * Fim de uma execução do subagente: gera os patches, guarda a nota ("uma linha por repo") e, sem
 * mudança nenhuma, remove a cópia. Nunca lança.
 */
export async function finalizeWorktree(sessionId: string, signal?: AbortSignal): Promise<string> {
  const m0 = loadManifest(sessionId)
  if (!m0 || m0.state !== 'active') return ''
  return locked(sessionId, async () => {
    const m = loadManifest(sessionId)
    if (!m || m.state !== 'active') return ''
    let note: string
    try {
      const snaps: RepoChanges[] = []
      for (const r of m.repos) snaps.push(strip(await snapshot(m, r, { patch: true, signal })))
      m.last = { at: Date.now(), repos: snaps }
      if (snaps.every((c) => !c.files.length)) {
        await teardown(m)
        markGone(m)
        note = changesNote(sessionId, snaps, { removed: true })
      } else {
        saveManifest(m)
        note = changesNote(sessionId, snaps)
      }
    } catch (e) {
      note = changesNote(sessionId, [], {
        error: e instanceof Error ? e.message : String(e),
        root: m.root
      })
    }
    notes.set(sessionId, note)
    return note
  })
}

// ---------------- subagent_changes ----------------

export type ChangesAction = 'show' | 'apply' | 'discard'
export interface ChangesResult {
  content: string
  status: 'ok' | 'error'
}

const err = (content: string): ChangesResult => ({ content, status: 'error' })

/** Filtro `repos` do subagent_changes → conjunto de `rel` (erro se algum não existir). */
function pickRepos(m: WtManifest, filter: unknown): { rels: Set<string> } | { error: string } {
  const all = m.repos.map((r) => r.rel)
  if (filter === undefined || filter === null) return { rels: new Set(all) }
  const list = typeof filter === 'string' ? [filter] : filter
  if (!Array.isArray(list) || list.some((x) => typeof x !== 'string'))
    return { error: 'Erro: "repos" deve ser uma lista de caminhos de repositórios.' }
  if (!list.length) return { rels: new Set(all) }
  const rels = new Set<string>()
  for (const raw of list as string[]) {
    const norm = toPosix(raw.trim().replace(/^\.\//, '').replace(/\/+$/, '')) || '.'
    const hit = m.repos.find((r) => r.rel === norm || r.patch === raw.trim())
    if (!hit)
      return {
        error: `Erro: "${raw}" não é um repositório deste subagente. Repositórios: ${all.join(', ') || '(nenhum)'}.`
      }
    rels.add(hit.rel)
  }
  return { rels }
}

function gone(m: WtManifest): ChangesResult {
  return {
    content: `O subagente ${m.sessionId} não tem mudanças pendentes: a cópia isolada já foi removida (aplicada, descartada ou sem mudanças).`,
    status: 'ok'
  }
}

const STATUS_LABEL: Record<ChangeFile['status'], string> = {
  A: 'novo',
  M: 'modificado',
  D: 'removido',
  R: 'renomeado',
  T: 'tipo mudou'
}

function formatShow(m: WtManifest, repos: RepoChanges[], running: boolean): string {
  const lines: string[] = [
    `Mudanças do subagente ${m.sessionId} (cópia isolada em ${m.root}; árvore original: ${m.originalRoot})${running ? ' — o subagente ainda está rodando: isto é um instantâneo' : ''}:`
  ]
  for (const c of repos) {
    if (!c.files.length) {
      lines.push(`\n${c.rel}: sem mudanças`)
      continue
    }
    lines.push(`\n${c.rel}: ${formatStat(c)}`)
    lines.push(`  patch: ${c.patch} (leia com read_file)`)
    for (const f of c.files) {
      const stat = f.added === null ? 'binário' : `+${f.added} −${f.deleted}`
      const name = f.status === 'R' ? `${f.oldPath} → ${f.path}` : f.path
      lines.push(`  ${f.status} ${name}  (${STATUS_LABEL[f.status]}, ${stat})`)
    }
  }
  lines.push(
    `\nAplique na árvore original com subagent_changes id=${m.sessionId} action=apply (nada é commitado; o índice do git não é tocado; conflitos ficam marcados nos arquivos) ou descarte com action=discard.`
  )
  return lines.join('\n')
}

/** `show`: lista os arquivos por repositório (+/−) e o caminho do .patch (regerado agora). */
export async function showChanges(
  sessionId: string,
  filter?: unknown,
  o: { running?: boolean; signal?: AbortSignal } = {}
): Promise<ChangesResult> {
  const m0 = loadManifest(sessionId)
  if (!m0) return err('Erro: este subagente não foi lançado com worktree.')
  if (m0.state !== 'active') return gone(m0)
  return locked(sessionId, async () => {
    const m = loadManifest(sessionId)!
    if (m.state !== 'active') return gone(m)
    const picked = pickRepos(m, filter)
    if ('error' in picked) return err(picked.error)
    try {
      const out: RepoChanges[] = []
      for (const r of m.repos) {
        if (!picked.rels.has(r.rel)) continue
        out.push(strip(await snapshot(m, r, { patch: true, signal: o.signal })))
      }
      m.last = { at: Date.now(), repos: out }
      saveManifest(m)
      return { content: formatShow(m, out, !!o.running), status: 'ok' }
    } catch (e) {
      return err(`Erro: não foi possível ler as mudanças: ${e instanceof Error ? e.message : e}`)
    }
  })
}

export interface PendingFile {
  repo: string
  status: ChangeFile['status']
  /** Caminho no repositório (com "/"). */
  path: string
  /** Absoluto, na árvore ORIGINAL (o que o apply gravaria/removeria). */
  abs: string
  /** Relativo à raiz da árvore original (para mostrar). */
  display: string
}

/**
 * O que o `apply` mexeria na árvore original (para o gate de aprovação e o juiz): os arquivos de
 * cada repositório (caminhos absolutos de lá) e um resumo curto. Só lê (o índice do worktree, não o
 * do original); não grava o patch.
 */
export async function pendingChanges(
  sessionId: string,
  filter?: unknown,
  signal?: AbortSignal
): Promise<{ files: PendingFile[]; summary: string } | { error: string }> {
  const m0 = loadManifest(sessionId)
  if (!m0) return { error: 'Erro: este subagente não foi lançado com worktree.' }
  if (m0.state !== 'active') return { error: 'Erro: a cópia isolada já foi removida.' }
  return locked(sessionId, async () => {
    const m = loadManifest(sessionId)
    if (!m || m.state !== 'active') return { error: 'Erro: a cópia isolada já foi removida.' }
    const picked = pickRepos(m, filter)
    if ('error' in picked) return { error: picked.error }
    try {
      const files: PendingFile[] = []
      const lines: string[] = []
      for (const r of m.repos) {
        if (!picked.rels.has(r.rel)) continue
        const c = await snapshot(m, r, { patch: false, signal })
        const at = (p: string): string => (r.rel === '.' ? p : `${r.rel}/${p}`)
        for (const f of c.files) {
          files.push({
            repo: r.rel,
            status: f.status,
            path: f.path,
            abs: join(r.repo, ...f.path.split('/')),
            display: at(f.path)
          })
          if (f.status === 'R' && f.oldPath)
            files.push({
              repo: r.rel,
              status: 'D',
              path: f.oldPath,
              abs: join(r.repo, ...f.oldPath.split('/')),
              display: at(f.oldPath)
            })
        }
        lines.push(
          c.files.length
            ? `${r.rel}: ${formatStat(c)} — ${c.files
                .slice(0, 12)
                .map((f) => `${f.status} ${f.path}`)
                .join(', ')}${c.files.length > 12 ? ', …' : ''}`
            : `${r.rel}: sem mudanças`
        )
      }
      return {
        files,
        summary: `Aplica na árvore original (${m.originalRoot}) as mudanças do subagente ${sessionId}, sem commit:\n${lines.join('\n')}`
      }
    } catch (e) {
      return {
        error: `Erro: não foi possível ler as mudanças: ${e instanceof Error ? e.message : e}`
      }
    }
  })
}

/** `discard`: remove a cópia (e o patch). */
export async function discardChanges(sessionId: string, filter?: unknown): Promise<ChangesResult> {
  const m0 = loadManifest(sessionId)
  if (!m0) return err('Erro: este subagente não foi lançado com worktree.')
  if (m0.state !== 'active') return gone(m0)
  return locked(sessionId, async () => {
    const m = loadManifest(sessionId)!
    if (m.state !== 'active') return gone(m)
    const picked = pickRepos(m, filter)
    if ('error' in picked) return err(picked.error)
    const blocked = nestedBlock(m, picked.rels)
    if (blocked) return err(blocked)
    const names = [...picked.rels]
    await teardown(m, picked.rels.size === m.repos.length ? undefined : picked.rels)
    markGone(m, picked.rels.size === m.repos.length ? undefined : picked.rels)
    notes.delete(sessionId)
    return {
      content: `Mudanças descartadas (${names.join(', ')}): a cópia isolada e o patch foram removidos. Nada foi alterado na árvore original.`,
      status: 'ok'
    }
  })
}

/** "." é a pasta do subagente: não dá para tirá-lo deixando os repositórios que moram dentro dele. */
function nestedBlock(m: WtManifest, rels: Set<string>): string | null {
  if (!rels.has('.') || rels.size === m.repos.length) return null
  return 'Erro: o repositório "." contém os outros repositórios desta cópia — inclua todos em "repos" (ou omita "repos").'
}

// ---------------- apply ----------------

interface RawEntry {
  oldMode: string
  newMode: string
  oldSha: string
  newSha: string
  status: string
  path: string
}

function parseRaw(buf: Buffer): RawEntry[] {
  const t = buf.toString('utf8').split('\0')
  const out: RawEntry[] = []
  for (let i = 0; i + 1 < t.length; i += 2) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(t[i])
    if (!m) continue
    out.push({
      oldMode: m[1],
      newMode: m[2],
      oldSha: m[3],
      newSha: m[4],
      status: m[5],
      path: t[i + 1]
    })
  }
  return out
}

const ZERO = /^0+$/
const isBinary = (b: Buffer): boolean => b.subarray(0, 8000).includes(0)
const hasCRLF = (b: Buffer): boolean => b.includes('\r\n')
const sameBytes = (a: Buffer, b: Buffer): boolean => a.length === b.length && a.equals(b)
const lfOf = (b: Buffer): Buffer =>
  Buffer.from(b.toString('latin1').replace(/\r\n/g, '\n'), 'latin1')
const crlfOf = (b: Buffer): Buffer =>
  Buffer.from(b.toString('latin1').replace(/\r?\n/g, '\r\n'), 'latin1')

interface Conflict {
  path: string
  detail: string
}
interface RepoApply {
  rel: string
  created: number
  modified: number
  removed: number
  same: number
  merged: number
  conflicts: Conflict[]
  errors: string[]
}

type Ours =
  | { kind: 'none' }
  | { kind: 'file'; data: Buffer; mode: number }
  | { kind: 'link'; target: string }
  | { kind: 'dir' }

async function readOurs(abs: string): Promise<Ours> {
  let st
  try {
    st = await fs.lstat(abs)
  } catch {
    return { kind: 'none' }
  }
  if (st.isSymbolicLink()) return { kind: 'link', target: await fs.readlink(abs) }
  if (st.isDirectory()) return { kind: 'dir' }
  return { kind: 'file', data: await fs.readFile(abs), mode: st.mode }
}

/** O pai do caminho (já existente) fica de fato dentro do repositório (sem link que escape). */
async function parentInside(repoReal: string, abs: string): Promise<boolean> {
  let cur = dirname(abs)
  for (;;) {
    try {
      const real = await fs.realpath(cur)
      return insideOrSame(repoReal, real)
    } catch {
      const up = dirname(cur)
      if (up === cur) return false
      cur = up
    }
  }
}

async function cleanEmptyDirs(repo: string, from: string): Promise<void> {
  let dir = dirname(from)
  while (strictlyInside(repo, dir)) {
    try {
      await fs.rmdir(dir)
    } catch {
      return
    }
    dir = dirname(dir)
  }
}

async function mergeFile(
  wt: string,
  tmpDir: string,
  ours: Buffer,
  base: Buffer,
  theirs: Buffer,
  labels: [string, string, string]
): Promise<{ data: Buffer; conflicts: number } | null> {
  const id = randomUUID()
  const files = ['ours', 'base', 'theirs'].map((n) => join(tmpDir, `${id}.${n}`))
  await fs.mkdir(tmpDir, { recursive: true })
  try {
    await Promise.all([ours, base, theirs].map((b, i) => fs.writeFile(files[i], b)))
    const r = await runGit(wt, [
      'merge-file',
      '-p',
      '-L',
      labels[0],
      '-L',
      labels[1],
      '-L',
      labels[2],
      files[0],
      files[1],
      files[2]
    ])
    // 0..127 = nº de conflitos; ≥ 128 / negativo = erro (binário, etc.)
    if (r.code < 0 || r.code > 127) return null
    return { data: r.out, conflicts: r.code }
  } finally {
    await Promise.all(files.map((f) => fs.rm(f, { force: true })))
  }
}

async function applyRepo(m: WtManifest, r: WtRepo, snap: Snapshot): Promise<RepoApply> {
  const res: RepoApply = {
    rel: r.rel,
    created: 0,
    modified: 0,
    removed: 0,
    same: 0,
    merged: 0,
    conflicts: [],
    errors: []
  }
  const baseTree = await gitText(r.path, ['rev-parse', `${r.base}^{tree}`])
  const raw = await gitOk(r.path, [
    'diff-tree',
    '-r',
    '-z',
    '--raw',
    '--no-renames',
    '--no-abbrev',
    baseTree,
    snap.tree
  ])
  const entries = parseRaw(raw)
  const repoReal = await fs.realpath(r.repo)
  const label = (p: string): string => (r.rel === '.' ? p : `${r.rel}/${p}`)
  const tmpDir = join(worktreeDir(), TMP_DIR)
  const short = m.sessionId.slice(0, 8)
  const blob = (sha: string): Promise<Buffer> => gitOk(r.path, ['cat-file', 'blob', sha])
  for (const e of entries) {
    const rel = e.path
    try {
      if (!rel || rel === '.git' || rel.startsWith('.git/') || rel.split('/').includes('..')) {
        res.conflicts.push({ path: label(rel), detail: 'caminho ignorado (dentro de .git)' })
        continue
      }
      if (e.oldMode === '160000' || e.newMode === '160000') {
        res.conflicts.push({
          path: label(rel),
          detail: 'submódulo: não aplicado (faça à mão)'
        })
        continue
      }
      const abs = resolve(r.repo, rel)
      if (!strictlyInside(r.repo, abs) || !(await parentInside(repoReal, abs))) {
        res.conflicts.push({
          path: label(rel),
          detail: 'caminho fora do repositório: não aplicado'
        })
        continue
      }
      const wasLink = e.oldMode === '120000'
      const isLink = e.newMode === '120000'
      if (e.status !== 'A' && e.status !== 'D' && wasLink !== isLink) {
        res.conflicts.push({
          path: label(rel),
          detail: 'o tipo mudou (arquivo ↔ link): não aplicado, faça à mão'
        })
        continue
      }
      const ours = await readOurs(abs)
      if (ours.kind === 'dir') {
        res.conflicts.push({
          path: label(rel),
          detail: 'na árvore original é uma pasta: não aplicado'
        })
        continue
      }
      const theirsMode = e.newMode
      const exec = theirsMode === '100755'
      const setMode = async (): Promise<void> => {
        if (process.platform !== 'win32' && theirsMode !== '120000')
          await fs.chmod(abs, exec ? 0o755 : 0o644)
      }

      // ---- remoção ----
      if (e.status === 'D') {
        const base = await blob(e.oldSha)
        if (ours.kind === 'none') res.same++
        else if (wasLink) {
          if (ours.kind === 'link' && ours.target === base.toString('utf8')) {
            await fs.unlink(abs)
            await cleanEmptyDirs(r.repo, abs)
            res.removed++
          } else
            res.conflicts.push({
              path: label(rel),
              detail: 'removido pelo subagente, mas mudou aqui: mantido o seu'
            })
        } else if (
          ours.kind === 'file' &&
          (sameBytes(ours.data, base) || sameBytes(lfOf(ours.data), base))
        ) {
          await fs.unlink(abs)
          await cleanEmptyDirs(r.repo, abs)
          res.removed++
        } else
          res.conflicts.push({
            path: label(rel),
            detail: 'removido pelo subagente, mas você mudou o arquivo: mantido o seu'
          })
        continue
      }

      const theirs = await blob(e.newSha)
      // ---- links ----
      if (isLink) {
        const target = theirs.toString('utf8')
        if (ours.kind === 'none') {
          await fs.mkdir(dirname(abs), { recursive: true })
          await fs.symlink(target, abs)
          res.created++
        } else if (ours.kind === 'link' && ours.target === target) res.same++
        else if (e.status === 'M' && ours.kind === 'link') {
          const base = (await blob(e.oldSha)).toString('utf8')
          if (ours.target === base) {
            await fs.unlink(abs)
            await fs.symlink(target, abs)
            res.modified++
          } else
            res.conflicts.push({
              path: label(rel),
              detail: 'link diferente nos dois lados: mantido o seu'
            })
        } else
          res.conflicts.push({
            path: label(rel),
            detail: 'já existe aqui e é diferente: mantido o seu'
          })
        continue
      }
      if (ours.kind === 'link') {
        res.conflicts.push({ path: label(rel), detail: 'aqui é um link: não aplicado' })
        continue
      }

      // ---- novo ----
      if (e.status === 'A' || ZERO.test(e.oldSha)) {
        if (ours.kind === 'none') {
          await fs.mkdir(dirname(abs), { recursive: true })
          await fs.writeFile(abs, theirs)
          await setMode()
          res.created++
        } else if (sameBytes(ours.data, theirs) || sameBytes(lfOf(ours.data), theirs)) res.same++
        else if (isBinary(ours.data) || isBinary(theirs)) {
          const side = `${abs}.subagente-${short}`
          await fs.writeFile(side, theirs)
          res.conflicts.push({
            path: label(rel),
            detail: `arquivo binário diferente já existe aqui: mantido o seu; a versão do subagente ficou em ${label(rel)}.subagente-${short}`
          })
        } else {
          // os dois criaram o arquivo: sem ancestral comum
          const crlf = hasCRLF(ours.data) && !hasCRLF(theirs)
          const merged = await mergeFile(
            r.path,
            tmpDir,
            crlf ? lfOf(ours.data) : ours.data,
            Buffer.alloc(0),
            theirs,
            ['árvore original', 'vazio', `subagente ${short}`]
          )
          if (!merged) res.errors.push(`${label(rel)}: não foi possível mesclar`)
          else {
            await fs.writeFile(abs, crlf ? crlfOf(merged.data) : merged.data)
            if (merged.conflicts)
              res.conflicts.push({
                path: label(rel),
                detail: `${plural(merged.conflicts, 'conflito', 'conflitos')} (os dois criaram o arquivo)`
              })
            else res.merged++
          }
        }
        continue
      }

      // ---- modificado ----
      const base = await blob(e.oldSha)
      if (ours.kind === 'none') {
        // removido aqui, modificado lá: o arquivo volta com a versão do subagente
        await fs.mkdir(dirname(abs), { recursive: true })
        await fs.writeFile(abs, theirs)
        await setMode()
        res.conflicts.push({
          path: label(rel),
          detail:
            'você removeu o arquivo e o subagente o modificou: restaurado com a versão do subagente (apague de novo se não quiser)'
        })
        continue
      }
      const oursLf =
        hasCRLF(ours.data) && !hasCRLF(base) && !hasCRLF(theirs) ? lfOf(ours.data) : ours.data
      const crlf = oursLf !== ours.data
      if (sameBytes(oursLf, theirs)) {
        res.same++
        continue
      }
      if (sameBytes(oursLf, base)) {
        // a árvore original não mudou esse arquivo: é só pôr a versão do subagente
        await fs.writeFile(abs, crlf ? crlfOf(theirs) : theirs)
        if (e.oldMode !== e.newMode) await setMode()
        res.modified++
        continue
      }
      if (isBinary(oursLf) || isBinary(base) || isBinary(theirs)) {
        const side = `${abs}.subagente-${short}`
        await fs.writeFile(side, theirs)
        res.conflicts.push({
          path: label(rel),
          detail: `binário alterado nos dois lados: mantido o seu; a versão do subagente ficou em ${label(rel)}.subagente-${short}`
        })
        continue
      }
      const merged = await mergeFile(r.path, tmpDir, oursLf, base, theirs, [
        'árvore original',
        'base',
        `subagente ${short}`
      ])
      if (!merged) {
        res.errors.push(`${label(rel)}: não foi possível mesclar (mantido o seu)`)
        continue
      }
      await fs.writeFile(abs, crlf ? crlfOf(merged.data) : merged.data)
      if (e.oldMode !== e.newMode) await setMode()
      if (merged.conflicts)
        res.conflicts.push({
          path: label(rel),
          detail: `${plural(merged.conflicts, 'conflito', 'conflitos')} — marcadores <<<<<<< / ======= / >>>>>>> no arquivo`
        })
      else res.merged++
    } catch (ex) {
      res.errors.push(`${label(rel)}: ${ex instanceof Error ? ex.message : String(ex)}`)
    }
  }
  return res
}

/** `apply`: aplica na árvore ORIGINAL (sem commit, sem tocar no índice), depois remove a cópia. */
export async function applyChanges(
  sessionId: string,
  filter?: unknown,
  o: { signal?: AbortSignal } = {}
): Promise<ChangesResult> {
  const m0 = loadManifest(sessionId)
  if (!m0) return err('Erro: este subagente não foi lançado com worktree.')
  if (m0.state !== 'active') return gone(m0)
  return locked(sessionId, async () => {
    const m = loadManifest(sessionId)!
    if (m.state !== 'active') return gone(m)
    const picked = pickRepos(m, filter)
    if ('error' in picked) return err(picked.error)
    const blocked = nestedBlock(m, picked.rels)
    if (blocked) return err(blocked)
    const lines: string[] = []
    const conflicts: string[] = []
    const failures: string[] = []
    const done = new Set<string>()
    for (const r of m.repos) {
      if (!picked.rels.has(r.rel)) continue
      try {
        const alive = await fs.stat(r.repo).then(
          (s) => s.isDirectory(),
          () => false
        )
        if (!alive) {
          failures.push(`${r.rel}: o repositório original não existe mais (${r.repo})`)
          continue
        }
        const snap = await snapshot(m, r, { patch: true, signal: o.signal })
        if (!snap.files.length) {
          lines.push(`${r.rel}: sem mudanças para aplicar`)
          done.add(r.rel)
          continue
        }
        const a = await applyRepo(m, r, snap)
        const parts = [
          a.created ? plural(a.created, 'criado', 'criados') : '',
          a.modified + a.merged ? plural(a.modified + a.merged, 'modificado', 'modificados') : '',
          a.removed ? plural(a.removed, 'removido', 'removidos') : '',
          a.same ? `${a.same} já igual${a.same === 1 ? '' : 'is'}` : ''
        ].filter(Boolean)
        lines.push(`${r.rel}: ${parts.join(', ') || 'nada a mudar'}`)
        for (const c of a.conflicts) conflicts.push(`- ${c.path} — ${c.detail}`)
        if (a.errors.length) failures.push(...a.errors.map((x) => `${r.rel}: ${x}`))
        // erro de escrita: a cópia fica para tentar de novo (o que já foi escrito é idempotente)
        if (!a.errors.length) done.add(r.rel)
      } catch (e) {
        failures.push(`${r.rel}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    if (done.size) {
      const all = done.size === m.repos.length
      await teardown(m, all ? undefined : done)
      markGone(m, all ? undefined : done)
      notes.delete(sessionId)
    }
    const head = failures.length
      ? 'Aplicação INCOMPLETA (nada foi commitado; o índice do git não foi tocado):'
      : 'Mudanças do subagente aplicadas na árvore original (nada foi commitado; o índice do git não foi tocado):'
    const out = [head, ...lines.map((l) => `- ${l}`)]
    if (conflicts.length)
      out.push(
        '',
        `CONFLITOS (${conflicts.length}) — resolva à mão; onde há marcadores <<<<<<< / ======= / >>>>>>> eles estão no arquivo:`,
        ...conflicts
      )
    if (failures.length)
      out.push(
        '',
        'FALHAS (esses repositórios continuam na cópia isolada; corrija e rode apply de novo, ou descarte):',
        ...failures.map((f) => `- ${f}`)
      )
    if (done.size) out.push('', 'A cópia isolada (worktree) e o patch foram removidos.')
    return { content: out.join('\n'), status: failures.length && !done.size ? 'error' : 'ok' }
  })
}

// ---------------- cabeçalho da tarefa ----------------

/** Primeiro texto do subagente isolado: onde ele trabalha, o que vale e o que não fazer. */
export function worktreeHeader(m: WtManifest): string {
  const where = m.repos.map(
    (r) =>
      `- ${r.rel} → ${r.path}${r.links.length ? ` (${r.links.join(', ')}: link para o original)` : ''}`
  )
  return [
    '[Cópia isolada (worktree)] Você trabalha numa CÓPIA própria do(s) repositório(s) git abaixo, que é a raiz desta sessão:',
    `Raiz da sessão: ${m.root}`,
    ...where,
    `Ela parte do estado atual do repositório, inclusive do que ainda não estava commitado. É só sua: outros subagentes editam as cópias deles ao mesmo tempo, e nada do que você faz aparece na árvore original (${m.originalRoot}) até o agente pai aplicar o seu patch (subagent_changes).`,
    'Os caminhos da tarefa relativos à raiz do chat valem para esses repositórios; o que estiver fora deles não existe na cópia (leia só o que o brief traz ou o que está dentro dos repositórios).',
    'NÃO faça commit, push, stash, reset, checkout/troca de branch nem mexa no .git: deixe tudo como mudanças na árvore de trabalho — ao terminar, o app gera um patch por repositório (arquivos novos inclusos; o resto do worktree não importa). Para ver só o que você mudou, use `git status` e `git diff HEAD` (o HEAD da cópia é o estado de partida; o app pode preparar o índice dela para gerar o patch, então `git diff` sozinho pode sair vazio). Sem sandbox no shell o git funciona normalmente; com sandbox o `.git` da cópia fica somente leitura.',
    'node_modules e .venv são links para os do original: não instale nem altere dependências.'
  ].join('\n')
}

// ---------------- limpeza ----------------

/** Pastas/arquivos do registro que o gc ignora. */
const isManifestName = (n: string): boolean => n.endsWith('.json') && SAFE_ID.test(n.slice(0, -5))

/** Remove um subagente do disco (cópias, patches, pasta e registro). */
async function destroy(m: WtManifest): Promise<void> {
  if (m.state === 'active') await teardown(m).catch(() => {})
  if (ownFolder(m)) await fs.rm(m.root, { recursive: true, force: true }).catch(() => {})
  dropManifest(m.sessionId)
  notes.delete(m.sessionId)
}

/** Remove os worktrees destas sessões (subagentes apagados). */
export async function removeSessionWorktrees(sessionIds: string[]): Promise<void> {
  for (const id of sessionIds) {
    const m = loadManifest(id)
    if (!m) continue
    await locked(id, () => destroy(m)).catch((e) =>
      console.error('[clearchat] worktree: limpeza', id, e)
    )
  }
}

/** Chat apagado: tira os worktrees de todos os subagentes dele. */
export async function removeChatWorktrees(chatId: string): Promise<void> {
  let names: string[]
  try {
    names = await fs.readdir(worktreeDir())
  } catch {
    return
  }
  const ids: string[] = []
  for (const n of names) {
    if (!isManifestName(n)) continue
    const m = loadManifest(n.slice(0, -5))
    if (m && m.chatId === chatId) ids.push(m.sessionId)
  }
  await removeSessionWorktrees(ids)
}

export interface GcResult {
  removed: string[]
  pending: { sessionId: string; days: number; root: string }[]
}

/**
 * Início do app: worktrees de subagentes que não existem mais (sessão apagada, chat apagado) saem
 * (`git worktree remove --force` + `git worktree prune`); os pendentes há mais de PENDING_LOG_DAYS só
 * vão ao log (nunca são apagados sozinhos — têm trabalho do subagente).
 */
export async function gcWorktrees(o: {
  /** Ids de todas as sessões que existem no banco. */
  liveSessionIds: Set<string>
  now?: number
  log?: (line: string) => void
}): Promise<GcResult> {
  const out: GcResult = { removed: [], pending: [] }
  let names: string[]
  try {
    names = await fs.readdir(worktreeDir())
  } catch {
    return out
  }
  const now = o.now ?? Date.now()
  const known = new Set<string>()
  for (const n of names) {
    if (!isManifestName(n)) continue
    const id = n.slice(0, -5)
    known.add(id)
    const m = loadManifest(id)
    if (!m) {
      // registro ilegível: só tira o que é nosso
      await fs.rm(join(worktreeDir(), n), { force: true }).catch(() => {})
      continue
    }
    if (!o.liveSessionIds.has(id)) {
      await locked(id, () => destroy(m)).catch((e) =>
        console.error('[clearchat] worktree: limpeza', id, e)
      )
      out.removed.push(id)
      continue
    }
    if (m.state === 'active') {
      const days = (now - (m.last?.at ?? m.createdAt)) / 86_400_000
      if (days > PENDING_LOG_DAYS && (m.last?.repos ?? []).some((c) => c.files.length))
        out.pending.push({ sessionId: id, days: Math.floor(days), root: m.root })
    }
  }
  // pastas sem registro: sobra de uma criação interrompida
  for (const n of names) {
    if (n.startsWith('.') || n.endsWith('.json') || known.has(n) || !SAFE_ID.test(n)) continue
    await fs.rm(join(worktreeDir(), n), { recursive: true, force: true }).catch(() => {})
    out.removed.push(n)
  }
  await fs.rm(join(worktreeDir(), TMP_DIR), { recursive: true, force: true }).catch(() => {})
  for (const p of out.pending)
    o.log?.(
      `worktree pendente há ${p.days} dias (subagente ${p.sessionId}, ${p.root}): mudanças ainda não aplicadas nem descartadas`
    )
  return out
}
