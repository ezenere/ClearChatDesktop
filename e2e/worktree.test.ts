// Subagente isolado num worktree (protocolo 1.25.0) — módulo src/main/agent/worktree.ts, sem
// Electron: repositórios git TEMPORÁRIOS (em /tmp; nunca os do usuário) e uma pasta `userData`
// temporária. Cobre: base com o que não foi commitado, node_modules linkado, patch com arquivos novos
// e binários, apply limpo / com mesclagem / com conflito, índice (staged) do usuário intacto, discard,
// vários repositórios dentro de uma raiz-pai, caminhos inválidos, limpeza e dois subagentes no mesmo
// repositório. Rodar: npm run test:unit
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  activeRoot,
  applyChanges,
  createWorktree,
  discardChanges,
  ensureWorktree,
  finalizeWorktree,
  gcWorktrees,
  hasWorktree,
  loadManifest,
  patchName,
  pendingChanges,
  removeChatWorktrees,
  resolveRepos,
  setWorktreeDir,
  showChanges,
  worktreeHeader,
  worktreeNote
} from '../src/main/agent/worktree.ts'

// o git do usuário (config global: hooks, assinatura, autocrlf…) não entra nos testes
// caminho real: no macOS o tmpdir é /var/… → /private/var/… e o worktree resolve os caminhos
const TMP = realpathSync(
  mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-wt-'))
)
const GITCONF = join(TMP, 'gitconfig')
writeFileSync(
  GITCONF,
  '[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n'
)
process.env.GIT_CONFIG_GLOBAL = GITCONF
process.env.GIT_CONFIG_NOSYSTEM = '1'

const USERDATA = join(TMP, 'userData')
let n = 0

before(() => {
  setWorktreeDir(join(USERDATA, 'worktrees'))
})
after(() => {
  rmSync(TMP, { recursive: true, force: true })
})

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env } }).trimEnd()
const write = (p: string, s: string | Buffer): void => {
  mkdirSync(join(p, '..'), { recursive: true })
  writeFileSync(p, s)
}
const read = (p: string): string => readFileSync(p, 'utf8')

/** Repositório novo com um commit: a.txt (3 linhas), b.txt, .gitignore e uma pasta node_modules ignorada. */
function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q')
  write(join(dir, 'a.txt'), 'um\ndois\ntres\nquatro\ncinco\n')
  write(join(dir, 'b.txt'), 'bbb\n')
  write(join(dir, 'e.txt'), 'e1\ne2\ne3\n')
  write(join(dir, '.gitignore'), 'node_modules/\nignorado.log\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'inicial')
  mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true })
  write(join(dir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
  return dir
}

/** Raiz do chat nova (pasta temporária) — com `mk` criando o que vai dentro dela. */
function makeRoot(): string {
  const root = join(TMP, `root${++n}`)
  mkdirSync(root, { recursive: true })
  return root
}

let sid = 0
const newId = (): string => `s${++sid}-${Math.random().toString(16).slice(2, 10)}`

async function launch(
  root: string,
  repos: string[],
  id = newId()
): Promise<{ id: string; wt: string }> {
  const r = await resolveRepos(root, repos)
  assert.ok('ok' in r, JSON.stringify(r))
  const c = await createWorktree({
    sessionId: id,
    chatId: 'chat-1',
    parentSessionId: 'parent-1',
    originalRoot: root,
    repos: r.ok
  })
  assert.ok('manifest' in c, JSON.stringify(c))
  return { id, wt: c.manifest.root }
}

/** Estado do git do original que o worktree NUNCA pode mudar (índice, HEAD, status, refs). */
function snapshotOf(repo: string): string {
  return [
    git(repo, 'rev-parse', 'HEAD'),
    git(repo, 'ls-files', '-s'),
    git(repo, 'status', '--porcelain=v1', '-uall'),
    git(repo, 'for-each-ref'),
    git(repo, 'stash', 'list')
  ].join('\n--\n')
}

// ---------------- validação ----------------

test('resolveRepos: caminhos válidos, "." e vários repositórios dentro de uma raiz-pai', async () => {
  const root = makeRoot()
  makeRepo(join(root, 'ProjA'))
  makeRepo(join(root, 'sub', 'ProjB'))
  mkdirSync(join(root, 'solto'))
  const ok = await resolveRepos(root, ['sub/ProjB', 'ProjA', './ProjA/'])
  assert.ok('ok' in ok)
  assert.deepEqual(
    ok.ok.map((r) => r.rel),
    ['ProjA', 'sub/ProjB'],
    'sem duplicatas; os mais rasos primeiro'
  )
  assert.deepEqual(await resolveRepos(root, undefined), { ok: [] })
  assert.deepEqual(await resolveRepos(root, []), { ok: [] })
  // a própria raiz é um repo
  const self = makeRepo(join(TMP, `self${++n}`))
  const dot = await resolveRepos(self, ['.'])
  assert.ok('ok' in dot)
  assert.equal(dot.ok[0].rel, '.')
})

test('resolveRepos: erros claros (fora da raiz, não é repo, subpasta de repo, inexistente, sem commit, tipo errado)', async () => {
  const root = makeRoot()
  makeRepo(join(root, 'Proj'))
  mkdirSync(join(root, 'solto'))
  mkdirSync(join(root, 'vazio'))
  git(join(root, 'vazio'), 'init', '-q')
  const err = async (v: unknown): Promise<string> => {
    const r = await resolveRepos(root, v)
    assert.ok('error' in r, `esperava erro para ${JSON.stringify(v)}`)
    return r.error
  }
  assert.match(await err(['../fora']), /fora da raiz/)
  assert.match(await err(['/etc']), /fora da raiz/)
  assert.match(await err(['solto']), /não é um repositório git/)
  assert.match(await err(['Proj/node_modules']), /não é a raiz dele|não é um repositório/)
  assert.match(await err(['nao-existe']), /não existe/)
  assert.match(await err(['vazio']), /nenhum commit/)
  assert.match(await err([1]), /lista de caminhos/)
  assert.match(await err([' ']), /lista de caminhos/)
  assert.match(await err({ a: 1 }), /lista de caminhos/)
  // link para fora da raiz
  symlinkSync(makeRepo(join(TMP, `fora${++n}`)), join(root, 'link'))
  assert.match(await err(['link']), /fora da raiz|link/)
})

// ---------------- criação: a base é o estado atual ----------------

test('createWorktree: base = HEAD + modificações + staged + arquivos novos (sem ignorados); node_modules linkado; original intocado', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  // modificação rastreada (não staged), arquivo novo staged, arquivo novo solto, removido, ignorado
  write(join(repo, 'a.txt'), 'um\nDOIS-do-usuario\ntres\nquatro\ncinco\n')
  write(join(repo, 'novo-staged.txt'), 'staged\n')
  git(repo, 'add', 'novo-staged.txt')
  write(join(repo, 'novo-solto.txt'), 'solto\n')
  write(join(repo, 'ignorado.log'), 'lixo\n')
  rmSync(join(repo, 'b.txt'))
  const before = snapshotOf(repo)
  const { id, wt } = await launch(root, ['Proj'])
  assert.equal(snapshotOf(repo), before, 'HEAD, índice, status e refs do original não mudam')
  const w = join(wt, 'Proj')
  assert.equal(read(join(w, 'a.txt')), 'um\nDOIS-do-usuario\ntres\nquatro\ncinco\n')
  assert.equal(read(join(w, 'novo-staged.txt')), 'staged\n')
  assert.equal(read(join(w, 'novo-solto.txt')), 'solto\n')
  assert.ok(!existsSync(join(w, 'b.txt')), 'o que o usuário removeu não existe na cópia')
  assert.ok(!existsSync(join(w, 'ignorado.log')), 'ignorados não vão')
  assert.ok(existsSync(join(w, '.git')), 'é um worktree (arquivo .git)')
  // node_modules: link simbólico para o original (e legível por ele)
  const l = join(w, 'node_modules')
  assert.ok(lstatSync(l).isSymbolicLink())
  assert.equal(readlinkSync(l), join(repo, 'node_modules'))
  assert.equal(read(join(l, 'pkg', 'index.js')), 'module.exports = 1\n')
  // o commit base guarda o estado de partida e registra o HEAD
  const m = loadManifest(id)!
  assert.equal(m.repos.length, 1)
  assert.notEqual(m.repos[0].base, m.repos[0].head)
  assert.equal(git(repo, 'rev-parse', 'HEAD'), m.repos[0].head)
  assert.equal(git(w, 'rev-parse', 'HEAD'), m.repos[0].base, 'o worktree parte (detached) da base')
  assert.match(git(repo, 'worktree', 'list'), new RegExp(`${id}`))
  assert.ok(hasWorktree(id) && activeRoot(id) === wt)
  // cabeçalho da tarefa: onde está a cópia, que é isolada, que não deve commitar
  const h = worktreeHeader(m)
  assert.match(h, /cópia isolada/i)
  assert.ok(h.includes(wt))
  assert.match(h, /NÃO faça commit/)
  await discardChanges(id)
})

test('createWorktree: repositório sem mudanças usa o próprio HEAD como base; .venv também é linkado', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  mkdirSync(join(repo, '.venv', 'bin'), { recursive: true })
  write(join(repo, '.venv', 'bin', 'python'), 'x') // sem .gitignore: não vai na base, só o link
  const { id, wt } = await launch(root, ['Proj'])
  const m = loadManifest(id)!
  assert.equal(m.repos[0].base, m.repos[0].head)
  assert.deepEqual(m.repos[0].links.sort(), ['.venv', 'node_modules'])
  assert.ok(lstatSync(join(wt, 'Proj', '.venv')).isSymbolicLink())
  await discardChanges(id)
})

// ---------------- patch ----------------

test('finalizeWorktree: patch só do que o subagente mudou — com arquivos novos e binários; o resto fica de fora', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  write(join(repo, 'a.txt'), 'um\nDOIS-do-usuario\ntres\nquatro\ncinco\n') // não commitado, antes da partida
  write(join(repo, 'solto.txt'), 'solto\n')
  const { id, wt } = await launch(root, ['Proj'])
  const w = join(wt, 'Proj')
  // o subagente: edita uma linha, cria um texto e um binário, apaga um arquivo que era do usuário
  write(join(w, 'a.txt'), 'um\nDOIS-do-usuario\nTRES\nquatro\ncinco\n')
  write(join(w, 'src', 'novo.ts'), 'export const x = 1\n')
  const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 255, 254])
  write(join(w, 'img.png'), bin)
  rmSync(join(w, 'solto.txt'))
  write(join(w, 'node_modules', 'pkg', 'novo.js'), 'x') // dentro do link: vai no ORIGINAL (é o link)
  const before = snapshotOf(repo)
  const note = await finalizeWorktree(id)
  assert.equal(snapshotOf(repo).replace(/\n--\n.*$/s, ''), before.replace(/\n--\n.*$/s, ''))
  assert.equal(worktreeNote(id), note)
  assert.match(note, /Proj: 4 arquivos \(\+\d+ −\d+, 1 binário\)/)
  assert.match(note, new RegExp(`subagent_changes id=${id}`))
  const patch = join(USERDATA, 'worktrees', id, 'Proj.patch')
  assert.ok(note.includes(patch), 'a linha traz o caminho do .patch')
  const text = readFileSync(patch, 'latin1')
  assert.match(text, /diff --git a\/src\/novo\.ts b\/src\/novo\.ts/)
  assert.match(text, /new file mode/)
  assert.match(text, /GIT binary patch/)
  assert.match(text, /deleted file mode/)
  assert.ok(text.includes('+TRES') && text.includes('-tres'))
  // as mudanças do USUÁRIO antes da partida não entram no patch (a base já as tinha)
  // (a linha do usuário aparece só como CONTEXTO do diff, nunca como +/−)
  assert.ok(
    !/^[+-]DOIS-do-usuario/m.test(text) && !/^-dois$/m.test(text),
    'a edição do usuário não é mudança'
  )
  assert.ok(!text.includes('node_modules'), 'o link de node_modules não entra')
  // o patch aplica limpo sobre a base (checado numa cópia nova da base)
  const probe = join(TMP, `probe${++n}`)
  git(repo, 'worktree', 'add', '--detach', probe, loadManifest(id)!.repos[0].base)
  execFileSync('git', ['apply', '--check', patch], { cwd: probe })
  git(repo, 'worktree', 'remove', '--force', probe)
  await discardChanges(id)
  rmSync(join(repo, 'node_modules', 'pkg', 'novo.js'), { force: true })
})

test('finalizeWorktree: o link node_modules não entra no patch mesmo com .gitignore "node_modules/" (símbolo ≠ pasta)', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  const { id, wt } = await launch(root, ['Proj'])
  write(join(wt, 'Proj', 'a.txt'), 'x\n')
  const note = await finalizeWorktree(id)
  assert.match(note, /Proj: 1 arquivo \(/)
  const patch = readFileSync(join(USERDATA, 'worktrees', id, 'Proj.patch'), 'utf8')
  assert.ok(!patch.includes('node_modules'))
  assert.ok(existsSync(join(repo, 'node_modules', 'pkg', 'index.js')))
  await discardChanges(id)
})

test('finalizeWorktree sem mudanças: avisa, remove a cópia; ensureWorktree refaz a partir do estado atual', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  const { id, wt } = await launch(root, ['Proj'])
  const note = await finalizeWorktree(id)
  assert.match(note, /não deixou mudanças/)
  assert.match(note, /removida/)
  assert.ok(!existsSync(wt), 'pasta removida')
  assert.ok(!git(repo, 'worktree', 'list').includes(id), 'registro do git removido')
  assert.equal(activeRoot(id), null)
  assert.ok(hasWorktree(id), 'continua com registro (retomada)')
  // o usuário mudou o original; o subagente foi retomado → a cópia nova parte do estado ATUAL
  write(join(repo, 'a.txt'), 'novo conteudo\n')
  const e = await ensureWorktree(id)
  assert.ok('root' in e, JSON.stringify(e))
  assert.equal(read(join(e.root, 'Proj', 'a.txt')), 'novo conteudo\n')
  await discardChanges(id)
})

// ---------------- show ----------------

test('show: arquivos por repositório com +/− e o caminho do .patch', async () => {
  const root = makeRoot()
  makeRepo(join(root, 'Proj'))
  const { id, wt } = await launch(root, ['Proj'])
  write(join(wt, 'Proj', 'a.txt'), 'um\ndois\nTRES\nquatro\ncinco\nseis\n')
  write(join(wt, 'Proj', 'novo.txt'), 'n1\nn2\n')
  const r = await showChanges(id)
  assert.equal(r.status, 'ok')
  assert.match(r.content, /Proj: 2 arquivos \(\+4 −1\)/)
  assert.match(r.content, /M a\.txt .*\+2 −1/)
  assert.match(r.content, /A novo\.txt .*\+2 −0/)
  assert.ok(r.content.includes(join(USERDATA, 'worktrees', id, 'Proj.patch')))
  assert.ok(existsSync(join(USERDATA, 'worktrees', id, 'Proj.patch')))
  // repos inexistente
  const bad = await showChanges(id, ['Outro'])
  assert.equal(bad.status, 'error')
  assert.match(bad.content, /não é um repositório deste subagente/)
  const unk = await showChanges('nao-existe')
  assert.equal(unk.status, 'error')
  await discardChanges(id)
})

// ---------------- apply ----------------

test('apply limpo: cria/modifica/remove na árvore original sem commit nem tocar o índice; remove a cópia', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  write(join(repo, 'a.txt'), 'um\nDOIS-do-usuario\ntres\nquatro\ncinco\n')
  write(join(repo, 'solto.txt'), 'solto\n')
  const { id, wt } = await launch(root, ['Proj'])
  const w = join(wt, 'Proj')
  write(join(w, 'a.txt'), 'um\nDOIS-do-usuario\nTRES\nquatro\ncinco\n')
  write(join(w, 'src', 'novo.ts'), 'export const x = 1\n')
  const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 255, 254])
  write(join(w, 'img.png'), bin)
  rmSync(join(w, 'solto.txt'))
  const head = git(repo, 'rev-parse', 'HEAD')
  const idx = git(repo, 'ls-files', '-s')
  await finalizeWorktree(id)
  const r = await applyChanges(id)
  assert.equal(r.status, 'ok', r.content)
  assert.match(r.content, /aplicadas na árvore original/)
  assert.ok(!r.content.includes('CONFLITOS'))
  assert.equal(read(join(repo, 'a.txt')), 'um\nDOIS-do-usuario\nTRES\nquatro\ncinco\n')
  assert.equal(read(join(repo, 'src', 'novo.ts')), 'export const x = 1\n')
  assert.deepEqual(readFileSync(join(repo, 'img.png')), bin)
  assert.ok(!existsSync(join(repo, 'solto.txt')))
  // nada commitado nem preparado: HEAD e índice iguais; só a árvore de trabalho mudou
  assert.equal(git(repo, 'rev-parse', 'HEAD'), head)
  assert.equal(git(repo, 'ls-files', '-s'), idx)
  assert.match(git(repo, 'status', '--porcelain'), /\?\? src\//)
  // a cópia e o patch saíram
  assert.ok(!existsSync(wt))
  assert.ok(!existsSync(join(USERDATA, 'worktrees', id)))
  assert.ok(!git(repo, 'worktree', 'list').includes(id))
  assert.equal(activeRoot(id), null)
  // remover a cópia não segue o link de node_modules: as dependências do original ficam
  assert.equal(read(join(repo, 'node_modules', 'pkg', 'index.js')), 'module.exports = 1\n')
  const again = await applyChanges(id)
  assert.match(again.content, /não tem mudanças pendentes/)
})

test('apply: o usuário mudou OUTRAS linhas do mesmo arquivo depois da partida → mescla sem perder nada', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  const { id, wt } = await launch(root, ['Proj'])
  write(join(wt, 'Proj', 'a.txt'), 'um\ndois\ntres\nquatro\nCINCO-subagente\n')
  await finalizeWorktree(id)
  // depois da partida o usuário edita a linha 1 (e cria um arquivo que o subagente não tem)
  write(join(repo, 'a.txt'), 'UM-usuario\ndois\ntres\nquatro\ncinco\n')
  write(join(repo, 'meu.txt'), 'meu\n')
  const r = await applyChanges(id)
  assert.equal(r.status, 'ok', r.content)
  assert.ok(!r.content.includes('CONFLITOS'), r.content)
  assert.equal(read(join(repo, 'a.txt')), 'UM-usuario\ndois\ntres\nquatro\nCINCO-subagente\n')
  assert.equal(read(join(repo, 'meu.txt')), 'meu\n')
})

test('apply com conflito (o original mudou a MESMA linha): aplica o que dá, marcadores no arquivo, lista os conflitos', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  const { id, wt } = await launch(root, ['Proj'])
  const w = join(wt, 'Proj')
  write(join(w, 'a.txt'), 'um\ndois\nTRES-subagente\nquatro\ncinco\n')
  write(join(w, 'b.txt'), 'bbb\nmais\n')
  write(join(w, 'novo.txt'), 'novo\n')
  await finalizeWorktree(id)
  write(join(repo, 'a.txt'), 'um\ndois\nTRES-usuario\nquatro\ncinco\n')
  const r = await applyChanges(id)
  assert.equal(r.status, 'ok', r.content)
  assert.match(r.content, /CONFLITOS \(1\)/)
  assert.match(r.content, /- Proj\/a\.txt — 1 conflito/)
  const a = read(join(repo, 'a.txt'))
  assert.match(
    a,
    /<<<<<<< árvore original\nTRES-usuario\n=======\nTRES-subagente\n>>>>>>> subagente /
  )
  assert.ok(
    a.startsWith('um\ndois\n') && a.endsWith('quatro\ncinco\n'),
    'o resto do arquivo é preservado'
  )
  // o que não conflitou foi aplicado
  assert.equal(read(join(repo, 'b.txt')), 'bbb\nmais\n')
  assert.equal(read(join(repo, 'novo.txt')), 'novo\n')
  // conflito não é perda: a cópia foi removida e o aviso mostra onde resolver
  assert.ok(!existsSync(wt))
})

test('apply: arquivo criado nos dois lados / removido aqui e editado lá / binário alterado nos dois → nunca sobrescreve em silêncio', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  write(join(repo, 'bin.dat'), Buffer.from([0, 1, 2, 3]))
  git(repo, 'add', 'bin.dat')
  git(repo, 'commit', '-q', '-m', 'bin')
  const { id, wt } = await launch(root, ['Proj'])
  const w = join(wt, 'Proj')
  write(join(w, 'igual.txt'), 'mesmo\n')
  write(join(w, 'diferente.txt'), 'do subagente\n')
  write(join(w, 'e.txt'), 'e1\nE2-subagente\ne3\n')
  write(join(w, 'bin.dat'), Buffer.from([0, 9, 9, 9]))
  await finalizeWorktree(id)
  write(join(repo, 'igual.txt'), 'mesmo\n') // mesmo conteúdo: nada a fazer
  write(join(repo, 'diferente.txt'), 'do usuario\n') // criado dos dois lados, diferente
  rmSync(join(repo, 'e.txt')) // removido aqui, editado lá
  write(join(repo, 'bin.dat'), Buffer.from([0, 7, 7, 7])) // binário mudado nos dois
  const r = await applyChanges(id)
  assert.equal(r.status, 'ok', r.content)
  assert.match(r.content, /CONFLITOS \(3\)/)
  assert.equal(read(join(repo, 'igual.txt')), 'mesmo\n')
  // criado dos dois lados: marcadores com o ancestral vazio
  assert.match(
    read(join(repo, 'diferente.txt')),
    /<<<<<<< árvore original\ndo usuario\n=======\ndo subagente\n>>>>>>>/
  )
  // removido aqui: volta com a versão do subagente, avisado
  assert.equal(read(join(repo, 'e.txt')), 'e1\nE2-subagente\ne3\n')
  assert.match(r.content, /- Proj\/e\.txt — você removeu o arquivo/)
  // binário: mantém o seu e deixa a versão do subagente ao lado
  assert.deepEqual(readFileSync(join(repo, 'bin.dat')), Buffer.from([0, 7, 7, 7]))
  const side = readdirSideFiles(repo)
  assert.equal(side.length, 1)
  assert.deepEqual(readFileSync(join(repo, side[0])), Buffer.from([0, 9, 9, 9]))
  assert.ok(r.content.includes(side[0]))
})

function readdirSideFiles(repo: string): string[] {
  return execFileSync('ls', ['-1', repo], { encoding: 'utf8' })
    .split('\n')
    .filter((f) => f.startsWith('bin.dat.subagente-'))
}

test('apply: os arquivos STAGED do usuário continuam intactos no índice (3-way no disco, nunca no índice)', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  // staged: e.txt com uma linha nova; b.txt staged com outra; e uma edição não staged por cima de e.txt
  write(join(repo, 'e.txt'), 'e1\ne2\ne3\nstaged-linha\n')
  write(join(repo, 'b.txt'), 'bbb\nstaged-b\n')
  write(join(repo, 'novo-staged.txt'), 'ns\n')
  git(repo, 'add', 'e.txt', 'b.txt', 'novo-staged.txt')
  write(join(repo, 'e.txt'), 'e1\ne2\ne3\nstaged-linha\nnao-staged\n')
  const { id, wt } = await launch(root, ['Proj'])
  const w = join(wt, 'Proj')
  write(join(w, 'e.txt'), 'E1-subagente\ne2\ne3\nstaged-linha\nnao-staged\n')
  write(join(w, 'a.txt'), 'um\ndois\ntres\nquatro\nCINCO\n')
  await finalizeWorktree(id)
  const stagedBefore = git(repo, 'diff', '--cached')
  const lsBefore = git(repo, 'ls-files', '-s')
  const treeBefore = git(repo, 'write-tree')
  const r = await applyChanges(id)
  assert.equal(r.status, 'ok', r.content)
  assert.equal(git(repo, 'diff', '--cached'), stagedBefore, 'o diff staged é o mesmo')
  assert.equal(git(repo, 'ls-files', '-s'), lsBefore, 'o índice é o mesmo, entrada por entrada')
  assert.equal(git(repo, 'write-tree'), treeBefore)
  assert.equal(read(join(repo, 'e.txt')), 'E1-subagente\ne2\ne3\nstaged-linha\nnao-staged\n')
  assert.equal(read(join(repo, 'a.txt')), 'um\ndois\ntres\nquatro\nCINCO\n')
  assert.equal(
    git(repo, 'diff', '--cached', '--name-only').split('\n').sort().join(','),
    'b.txt,e.txt,novo-staged.txt'
  )
})

test('apply: renomeado → o antigo some e o novo aparece; pasta vazia some; executável preservado', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  mkdirSync(join(repo, 'pasta'))
  write(join(repo, 'pasta', 'x.txt'), 'xxxxxxxx\nyyyyyyyy\nzzzzzzzz\n')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'pasta')
  const { id, wt } = await launch(root, ['Proj'])
  const w = join(wt, 'Proj')
  git(w, 'mv', 'pasta/x.txt', 'renomeado.txt')
  write(join(w, 'run.sh'), '#!/bin/sh\necho oi\n')
  execFileSync('chmod', ['755', join(w, 'run.sh')])
  await finalizeWorktree(id)
  const r = await applyChanges(id)
  assert.equal(r.status, 'ok', r.content)
  assert.ok(!existsSync(join(repo, 'pasta')), 'pasta que ficou vazia saiu')
  assert.equal(read(join(repo, 'renomeado.txt')), 'xxxxxxxx\nyyyyyyyy\nzzzzzzzz\n')
  assert.ok((lstatSync(join(repo, 'run.sh')).mode & 0o111) !== 0, 'bit de execução')
})

test('apply: o usuário converteu o arquivo para CRLF depois da partida → a versão do subagente entra em CRLF, sem conflito falso', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  const { id, wt } = await launch(root, ['Proj'])
  write(join(wt, 'Proj', 'a.txt'), 'um\ndois\ntres\nquatro\nCINCO\n')
  await finalizeWorktree(id)
  write(join(repo, 'a.txt'), 'um\r\ndois\r\ntres\r\nquatro\r\ncinco\r\n') // só os fins de linha mudaram
  const r = await applyChanges(id)
  assert.equal(r.status, 'ok', r.content)
  assert.ok(!r.content.includes('CONFLITOS'), r.content)
  assert.equal(read(join(repo, 'a.txt')), 'um\r\ndois\r\ntres\r\nquatro\r\nCINCO\r\n')
})

test('apply: link simbólico novo, e conflito de "removido pelo subagente mas você mudou"', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  const { id, wt } = await launch(root, ['Proj'])
  const w = join(wt, 'Proj')
  symlinkSync('a.txt', join(w, 'atalho'))
  rmSync(join(w, 'b.txt'))
  await finalizeWorktree(id)
  write(join(repo, 'b.txt'), 'bbb\nmudei\n')
  const r = await applyChanges(id)
  assert.equal(r.status, 'ok', r.content)
  assert.equal(readlinkSync(join(repo, 'atalho')), 'a.txt')
  assert.equal(read(join(repo, 'b.txt')), 'bbb\nmudei\n', 'o arquivo que você mudou fica')
  assert.match(r.content, /- Proj\/b\.txt — removido pelo subagente, mas você mudou o arquivo/)
})

// ---------------- discard ----------------

test('discard: remove a cópia, o patch e o registro; a árvore original não muda', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  write(join(repo, 'a.txt'), 'edit do usuario\n')
  const { id, wt } = await launch(root, ['Proj'])
  write(join(wt, 'Proj', 'a.txt'), 'edit do subagente\n')
  await finalizeWorktree(id)
  const before = snapshotOf(repo)
  const r = await discardChanges(id)
  assert.equal(r.status, 'ok')
  assert.match(r.content, /descartadas/)
  assert.ok(!existsSync(wt) && !existsSync(join(USERDATA, 'worktrees', id)))
  assert.ok(!git(repo, 'worktree', 'list').includes(id))
  assert.equal(snapshotOf(repo), before)
  assert.equal(read(join(repo, 'a.txt')), 'edit do usuario\n')
  assert.equal(read(join(repo, 'node_modules', 'pkg', 'index.js')), 'module.exports = 1\n')
  assert.equal(worktreeNote(id), '')
  assert.equal((await discardChanges('nunca-existiu')).status, 'error')
})

test('registro corrompido apontando para o repositório ORIGINAL: discard e gc nunca o apagam', async () => {
  // 2026-12-08 (revisão): a remoção é recursiva; só caminhos dentro da pasta das cópias saem
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  const { id, wt } = await launch(root, ['Proj'])
  write(join(wt, 'Proj', 'novo.txt'), 'do subagente\n')
  await finalizeWorktree(id)
  const m = loadManifest(id)
  assert.ok(m)
  // o registro em memória (o mesmo objeto do cache) passa a apontar para o original e para a raiz
  m.repos[0].path = repo
  const before = snapshotOf(repo)
  await discardChanges(id)
  assert.ok(existsSync(join(repo, '.git')), 'o .git do original continua')
  assert.equal(read(join(repo, 'b.txt')), 'bbb\n')
  assert.equal(snapshotOf(repo), before)
  // apontando para a pasta que CONTÉM o original (a raiz do chat): também não
  const { id: id2, wt: wt2 } = await launch(root, ['Proj'])
  write(join(wt2, 'Proj', 'novo2.txt'), 'do subagente\n')
  await finalizeWorktree(id2)
  const m2 = loadManifest(id2)
  assert.ok(m2)
  m2.repos[0].path = root
  await gcWorktrees({ liveSessionIds: new Set() })
  assert.equal(read(join(repo, 'a.txt')), 'um\ndois\ntres\nquatro\ncinco\n')
  assert.equal(snapshotOf(repo), before)
})

// ---------------- vários repositórios ----------------

test('vários repositórios numa raiz-pai: um patch por repo, show/apply por repo, a raiz do subagente é a pasta-pai', async () => {
  const root = makeRoot()
  const a = makeRepo(join(root, 'ClearChatDesktop'))
  const b = makeRepo(join(root, 'ClearChatMobile'))
  makeRepo(join(root, 'ClearChatWebsite')) // não pedido: não existe na cópia
  const { id, wt } = await launch(root, ['ClearChatDesktop', 'ClearChatMobile'])
  assert.ok(
    existsSync(join(wt, 'ClearChatDesktop', '.git')) &&
      existsSync(join(wt, 'ClearChatMobile', '.git'))
  )
  assert.ok(!existsSync(join(wt, 'ClearChatWebsite')))
  write(join(wt, 'ClearChatDesktop', 'a.txt'), 'um\ndois\ntres\nquatro\nD\n')
  write(join(wt, 'ClearChatMobile', 'm.txt'), 'm\n')
  const note = await finalizeWorktree(id)
  assert.match(note, /- ClearChatDesktop: 1 arquivo \(\+1 −1\)/)
  assert.match(note, /- ClearChatMobile: 1 arquivo \(\+1 −0\)/)
  assert.ok(existsSync(join(USERDATA, 'worktrees', id, 'ClearChatDesktop.patch')))
  assert.ok(existsSync(join(USERDATA, 'worktrees', id, 'ClearChatMobile.patch')))
  const shown = await showChanges(id, ['ClearChatMobile'])
  assert.match(shown.content, /ClearChatMobile: 1 arquivo/)
  assert.ok(!shown.content.includes('ClearChatDesktop:'))
  // aplica só o Mobile: o Desktop continua pendente
  const r1 = await applyChanges(id, ['ClearChatMobile'])
  assert.equal(r1.status, 'ok', r1.content)
  assert.equal(read(join(b, 'm.txt')), 'm\n')
  assert.equal(read(join(a, 'a.txt')), 'um\ndois\ntres\nquatro\ncinco\n')
  assert.ok(
    existsSync(join(wt, 'ClearChatDesktop', 'a.txt')) && !existsSync(join(wt, 'ClearChatMobile'))
  )
  assert.ok(existsSync(join(USERDATA, 'worktrees', id, 'ClearChatDesktop.patch')))
  assert.ok(!existsSync(join(USERDATA, 'worktrees', id, 'ClearChatMobile.patch')))
  assert.deepEqual(
    loadManifest(id)!.repos.map((r) => r.rel),
    ['ClearChatDesktop']
  )
  const r2 = await applyChanges(id)
  assert.equal(r2.status, 'ok', r2.content)
  assert.equal(read(join(a, 'a.txt')), 'um\ndois\ntres\nquatro\nD\n')
  assert.ok(!existsSync(join(USERDATA, 'worktrees', id)))
})

test('"." (a própria raiz é o repo) e repos aninhados: apply tudo junto; "." sozinho com filhos é recusado', async () => {
  const root = makeRepo(join(TMP, `pai${++n}`))
  makeRepo(join(root, 'interno'))
  // o repo interno fica fora do repo-pai (untracked, aninhado)
  const { id, wt } = await launch(root, ['.', 'interno'])
  assert.equal(wt, join(USERDATA, 'worktrees', id))
  assert.ok(existsSync(join(wt, '.git')) && existsSync(join(wt, 'interno', '.git')))
  write(join(wt, 'a.txt'), 'raiz\n')
  write(join(wt, 'interno', 'a.txt'), 'interno\n')
  await finalizeWorktree(id)
  assert.ok(existsSync(join(USERDATA, 'worktrees', id, 'raiz.patch')))
  assert.ok(existsSync(join(USERDATA, 'worktrees', id, 'interno.patch')))
  const only = await applyChanges(id, ['.'])
  assert.equal(only.status, 'error')
  assert.match(only.content, /contém os outros repositórios/)
  const r = await applyChanges(id)
  assert.equal(r.status, 'ok', r.content)
  assert.equal(read(join(root, 'a.txt')), 'raiz\n')
  assert.equal(read(join(root, 'interno', 'a.txt')), 'interno\n')
  assert.ok(!existsSync(wt))
})

test('patchName: sanitiza o caminho do repo e evita colisões', () => {
  assert.equal(patchName('.'), 'raiz.patch')
  assert.equal(patchName('ClearChatDesktop'), 'ClearChatDesktop.patch')
  assert.equal(patchName('a/b c/d'), 'a__b_c__d.patch')
  assert.equal(patchName('../x'), '___x.patch', 'pontos iniciais não viram arquivo oculto')
  assert.equal(patchName('a/b', new Set(['a__b.patch'])), 'a__b-2.patch')
})

// ---------------- dois subagentes no mesmo repositório ----------------

test('dois subagentes no MESMO repo ao mesmo tempo não se atrapalham; os dois patches entram', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  const s1 = await launch(root, ['Proj'])
  const s2 = await launch(root, ['Proj'])
  assert.notEqual(s1.wt, s2.wt)
  // um "formata" (reescreve) o arquivo dele enquanto o outro edita o próprio — cada um na sua cópia
  write(join(s1.wt, 'Proj', 'a.txt'), 'UM\nDOIS\nTRES\nQUATRO\nCINCO\n')
  write(join(s2.wt, 'Proj', 'e.txt'), 'e1\ne2\ne3\ne4\n')
  assert.equal(
    read(join(s1.wt, 'Proj', 'e.txt')),
    'e1\ne2\ne3\n',
    'o outro subagente não vê a edição'
  )
  assert.equal(read(join(s2.wt, 'Proj', 'a.txt')), 'um\ndois\ntres\nquatro\ncinco\n')
  assert.equal(read(join(repo, 'a.txt')), 'um\ndois\ntres\nquatro\ncinco\n', 'o original não mudou')
  await Promise.all([finalizeWorktree(s1.id), finalizeWorktree(s2.id)])
  assert.equal((await applyChanges(s1.id)).status, 'ok')
  assert.equal((await applyChanges(s2.id)).status, 'ok')
  assert.equal(read(join(repo, 'a.txt')), 'UM\nDOIS\nTRES\nQUATRO\nCINCO\n')
  assert.equal(read(join(repo, 'e.txt')), 'e1\ne2\ne3\ne4\n')
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1, 'só o repo principal sobrou')
})

// ---------------- pendingChanges (gate de aprovação) ----------------

test('pendingChanges: arquivos (caminhos absolutos do ORIGINAL) e resumo; não grava o patch', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  const { id, wt } = await launch(root, ['Proj'])
  write(join(wt, 'Proj', 'a.txt'), 'x\n')
  git(join(wt, 'Proj'), 'mv', 'b.txt', 'b2.txt')
  write(join(wt, 'Proj', '.env'), 'SEGREDO=1\n')
  const p = await pendingChanges(id)
  assert.ok('files' in p, JSON.stringify(p))
  const paths = p.files.map((f) => f.abs).sort()
  assert.deepEqual(
    paths,
    [join(repo, '.env'), join(repo, 'a.txt'), join(repo, 'b.txt'), join(repo, 'b2.txt')].sort()
  )
  assert.ok(p.files.every((f) => f.display.startsWith('Proj/')))
  assert.match(p.summary, new RegExp(`mudanças do subagente ${id}`))
  assert.ok(!existsSync(join(USERDATA, 'worktrees', id, 'Proj.patch')))
  assert.ok('error' in (await pendingChanges(id, ['x'])))
  await discardChanges(id)
})

// ---------------- limpeza ----------------

test('gcWorktrees: sem sessão/chat apagado sai (git worktree remove + prune); vivo fica; pendente há > 7 dias só no log', async () => {
  const dir = join(USERDATA, `gc${++n}`, 'worktrees') // pasta própria: os outros testes deixam registros
  setWorktreeDir(dir)
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  const gone = await launch(root, ['Proj'])
  const alive = await launch(root, ['Proj'])
  const old = await launch(root, ['Proj'])
  write(join(gone.wt, 'Proj', 'a.txt'), 'g\n')
  write(join(alive.wt, 'Proj', 'a.txt'), 'a\n')
  write(join(old.wt, 'Proj', 'a.txt'), 'o\n')
  await finalizeWorktree(gone.id)
  await finalizeWorktree(alive.id)
  await finalizeWorktree(old.id)
  // sobra de uma criação interrompida: pasta sem registro
  mkdirSync(join(dir, 'orfa-123', 'Proj'), { recursive: true })
  // o "pendente" há 9 dias: o instantâneo do patch é antigo
  const m = loadManifest(old.id)!
  m.last!.at = Date.now() - 9 * 86_400_000
  writeFileSync(join(dir, `${old.id}.json`), JSON.stringify(m))
  // (o cache em memória vale: atualiza o objeto também)
  loadManifest(old.id)!.last!.at = m.last!.at
  const lines: string[] = []
  const r = await gcWorktrees({
    liveSessionIds: new Set([alive.id, old.id]),
    log: (l) => lines.push(l)
  })
  assert.deepEqual(r.removed.sort(), [gone.id, 'orfa-123'].sort())
  assert.ok(!existsSync(gone.wt) && !existsSync(join(dir, `${gone.id}.json`)))
  assert.ok(!existsSync(join(dir, 'orfa-123')))
  assert.ok(!git(repo, 'worktree', 'list').includes(gone.id), 'registro do git podado')
  assert.ok(existsSync(alive.wt) && existsSync(old.wt), 'os pendentes NÃO são apagados')
  assert.deepEqual(
    r.pending.map((p) => p.sessionId),
    [old.id]
  )
  assert.equal(lines.length, 1)
  assert.match(lines[0], new RegExp(`${old.id}.*mudanças ainda não aplicadas`))
  assert.ok(r.pending[0].days >= 9)
  await discardChanges(alive.id)
  await discardChanges(old.id)
  setWorktreeDir(join(USERDATA, 'worktrees'))
})

test('removeChatWorktrees: os worktrees de todos os subagentes do chat saem; os de outro chat ficam', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  const r = await resolveRepos(root, ['Proj'])
  assert.ok('ok' in r)
  const mk = async (chatId: string): Promise<string> => {
    const id = newId()
    const c = await createWorktree({
      sessionId: id,
      chatId,
      parentSessionId: 'p',
      originalRoot: root,
      repos: r.ok
    })
    assert.ok('manifest' in c)
    return id
  }
  const a1 = await mk('chat-apagado')
  const a2 = await mk('chat-apagado')
  const b1 = await mk('chat-outro')
  await removeChatWorktrees('chat-apagado')
  assert.ok(!hasWorktree(a1) && !hasWorktree(a2))
  assert.ok(hasWorktree(b1) && activeRoot(b1))
  assert.ok(!git(repo, 'worktree', 'list').includes(a1))
  assert.ok(git(repo, 'worktree', 'list').includes(b1))
  await discardChanges(b1)
})

test('o original some depois da partida: apply relata a falha e mantém a cópia', async () => {
  const root = makeRoot()
  const repo = makeRepo(join(root, 'Proj'))
  const { id, wt } = await launch(root, ['Proj'])
  write(join(wt, 'Proj', 'a.txt'), 'x\n')
  await finalizeWorktree(id)
  const moved = `${repo}-movido`
  execFileSync('mv', [repo, moved])
  const r = await applyChanges(id)
  assert.match(r.content, /FALHAS|INCOMPLETA/)
  assert.equal(r.status, 'error')
  assert.ok(existsSync(wt), 'a cópia continua para tentar de novo')
  execFileSync('mv', [moved, repo])
  const r2 = await applyChanges(id)
  assert.equal(r2.status, 'ok', r2.content)
  assert.equal(read(join(repo, 'a.txt')), 'x\n')
})

test('gc: worktree ativo antigo mas sem mudanças pendentes não é apagado nem listado', async () => {
  setWorktreeDir(join(USERDATA, `gc${++n}`, 'worktrees'))
  const root = makeRoot()
  makeRepo(join(root, 'Proj'))
  const { id, wt } = await launch(root, ['Proj'])
  const m = loadManifest(id)!
  m.createdAt = Date.now() - 30 * 86_400_000
  utimesSync(wt, new Date(m.createdAt), new Date(m.createdAt))
  const r = await gcWorktrees({ liveSessionIds: new Set([id]) })
  assert.deepEqual(r.removed, [])
  assert.deepEqual(r.pending, [], 'sem mudanças deixadas = nada pendente a avisar')
  assert.ok(existsSync(wt))
  await discardChanges(id)
  setWorktreeDir(join(USERDATA, 'worktrees'))
})
