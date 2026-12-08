/* eslint-disable @typescript-eslint/no-explicit-any */
// Subagente isolado num worktree (protocolo 1.25.0) no RUNNER REAL: `delegate_task.worktree` +
// `subagent_changes` — módulo `electron` trocado por um stub, banco SQLite temporário, provedor
// OpenAI-compatible FALSO em 127.0.0.1 e o `claude` FALSO (e2e/fakes/fakeClaude.mjs) para o motor
// Claude Code: nenhuma key real, nenhum custo, nenhum CLI de verdade. Os repositórios git são
// temporários (a raiz do chat fica FORA do userData, que também é temporário).
// Rodar: npm run test:unit
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const TMP = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-wtrun-'))
const ROOT = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-wtroot-'))
const BIN = join(TMP, 'bin')
mkdirSync(BIN)
symlinkSync(resolve('e2e/fakes/fakeClaude.mjs'), join(BIN, 'claude'))
symlinkSync(resolve('e2e/fakes/fakeAgy.mjs'), join(BIN, 'agy'))
const GITCONF = join(TMP, 'gitconfig')
writeFileSync(
  GITCONF,
  '[user]\n\tname = T\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n'
)
process.env.GIT_CONFIG_GLOBAL = GITCONF
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.HOME = TMP
process.env.PATH = [BIN, dirname(process.execPath), '/usr/bin', '/bin'].join(':')
process.env.CLEARCHAT_TEST_USERDATA = TMP
process.env.CLEARCHAT_SKIP_SHELL_ENV = '1'
delete process.env.ANTHROPIC_API_KEY
const CLAUDE_LOG = join(TMP, 'claude.log')
const scenario = (s: string, extra: Record<string, unknown> = {}): void =>
  writeFileSync(
    join(TMP, '.fake-claude.json'),
    JSON.stringify({ log: CLAUDE_LOG, scenario: s, ...extra })
  )
const claudeRuns = (): any[] =>
  existsSync(CLAUDE_LOG)
    ? readFileSync(CLAUDE_LOG, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l))
        .filter((l) => l.args)
    : []

const ELECTRON_STUB =
  'data:text/javascript,' +
  encodeURIComponent(`
export const app = { getPath: () => process.env.CLEARCHAT_TEST_USERDATA, getVersion: () => '0.0.0', isPackaged: false }
export class BrowserWindow { static getAllWindows() { return [] } }
export const session = { fromPartition: () => ({}) }
export const dialog = {}
export const ipcMain = { handle() {} }
export const nativeImage = {}
export default { app, BrowserWindow, session, dialog, ipcMain, nativeImage }
`)
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === 'electron') return { url: ELECTRON_STUB, shortCircuit: true }
    return next(spec, ctx)
  }
})

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trimEnd()
function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q')
  writeFileSync(join(dir, 'a.txt'), 'um\ndois\ntres\n')
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'inicial')
  return dir
}

// ---------------- provedor falso ----------------
// Última mensagem `tool` → "FIM" (ou HOLDAFTER <ms> / FAILAFTER na tarefa: segura o stream / HTTP 500).
// Na última mensagem `user`: linha `CALL {"name", "arguments"}` → chama essa tool; senão `R<n>`.

const MODEL = 'fake/agent'
let server: Server
let base = ''
let calls = 0
/** Prompts de sistema vistos por request (o bloco <environment> traz a raiz da sessão). */
const seen: { system: string; lastUser: string; tools: string[] }[] = []
const textOf = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => p.text ?? '').join('') : ''
async function readBody(req: IncomingMessage): Promise<string> {
  let d = ''
  for await (const c of req) d += c
  return d
}
const chunk = (model: string, delta: any, finish?: string): string =>
  `data: ${JSON.stringify({ id: 'f', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }], ...(finish ? { usage: { prompt_tokens: 50, completion_tokens: 5 } } : {}) })}\n\n`

before(async () => {
  server = createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && (req.url ?? '').endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: MODEL, context_length: 64000 }] }))
        return
      }
      const body = JSON.parse((await readBody(req)) || '{}')
      calls++
      const msgs: any[] = body.messages ?? []
      const last = msgs[msgs.length - 1]
      const lastUser = textOf([...msgs].reverse().find((m) => m.role === 'user')?.content)
      seen.push({
        system: textOf(msgs.find((m) => m.role === 'system')?.content),
        lastUser,
        tools: (body.tools ?? []).map((t: any) => t.function?.name)
      })
      const full = (t: string): void => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(chunk(body.model, { role: 'assistant', content: t }))
        res.end(chunk(body.model, {}, 'stop') + 'data: [DONE]\n\n')
      }
      if (last?.role === 'tool') {
        if (/^FAILAFTER$/m.test(lastUser)) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'falha simulada do provedor' } }))
          return
        }
        const hold = /^HOLDAFTER (\d+)/m.exec(lastUser)
        if (hold) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(chunk(body.model, { role: 'assistant', content: 'segurando… ' }))
          const timer = setTimeout(() => {
            if (res.writableEnded || res.destroyed) return
            res.end(chunk(body.model, {}, 'stop') + 'data: [DONE]\n\n')
          }, Number(hold[1]))
          res.on('close', () => clearTimeout(timer))
          return
        }
        return full('FIM')
      }
      const call = /^CALL (.+)$/m.exec(lastUser)
      if (call) {
        const c = JSON.parse(call[1])
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(
          chunk(body.model, {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `call_${calls}`,
                type: 'function',
                function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) }
              }
            ]
          })
        )
        res.end(chunk(body.model, {}, 'tool_calls') + 'data: [DONE]\n\n')
        return
      }
      return full(`R${calls}`)
    })()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
})

type Mods = {
  runner: typeof import('../src/main/agent/runner.ts')
  repo: typeof import('../src/main/repo.ts')
  wt: typeof import('../src/main/agent/worktree.ts')
  approvals: typeof import('../src/main/agent/approvals.ts')
  bridge: typeof import('../src/main/engines/bridge.ts')
}
let mods: Mods | null = null
async function load(): Promise<Mods> {
  if (mods) return mods
  ;(await import('../src/main/attachments.ts')).setAttachmentsDir(join(TMP, 'attachments'))
  const llm = await import('../src/main/agent/llm.ts')
  const complete = await import('../src/main/engines/complete.ts')
  llm.setEngineStreamer(complete.engineComplete)
  const wt = await import('../src/main/agent/worktree.ts')
  wt.setWorktreeDir(join(TMP, 'worktrees'))
  mods = {
    runner: await import('../src/main/agent/runner.ts'),
    repo: await import('../src/main/repo.ts'),
    wt,
    approvals: await import('../src/main/agent/approvals.ts'),
    bridge: await import('../src/main/engines/bridge.ts')
  }
  return mods
}

after(async () => {
  if (mods) {
    for (const sid of mods.runner.runningSessions()) await mods.runner.stop(sid).catch(() => {})
    await mods.bridge.mcpBridge.close()
    ;(await import('../src/main/engines/antigravity.ts')).closeAgyHosts()
    ;(await import('../src/main/db.ts')).closeDb()
  }
  server?.close()
  rmSync(TMP, { recursive: true, force: true })
  rmSync(ROOT, { recursive: true, force: true })
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function waitFor<T>(
  fn: () => T | null | undefined | false,
  ms = 10_000,
  what = ''
): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`)
    await sleep(20)
  }
}
async function settle(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await sleep(60)
    await waitFor(() => mods!.runner.runningSessions().length === 0, 20_000, 'tudo ocioso')
  }
}

const TOOLS = [
  'delegate_task',
  'check_subagents',
  'wait_subagents',
  'cancel_subagent',
  'message_subagent',
  'write_file',
  'edit_file',
  'read_file',
  'list_dir'
]
let providerId = ''
let claudeId = ''
let rootN = 0
/** Chat novo com raiz própria (repos `Proj` e `Outro` dentro dela). */
async function newChat(cfg: Record<string, unknown> = {}): Promise<{
  chatId: string
  sid: string
  root: string
  proj: string
}> {
  const { repo } = await load()
  if (!providerId)
    providerId = repo.providersRepo.create({
      name: 'Falso',
      baseUrl: base,
      apiKey: 'k',
      headers: {}
    } as any).id
  const root = join(ROOT, `chat${++rootN}`)
  const proj = makeRepo(join(root, 'Proj'))
  makeRepo(join(root, 'Outro'))
  const { chat, session } = repo.chatsRepo.create({
    config: { providerId, model: MODEL, cwd: root, enabledTools: TOOLS as any, ...cfg }
  })
  return { chatId: chat.id, sid: session.id, root, proj }
}
const path = (sid: string): any[] => mods!.repo.messagesRepo.path(sid)

/**
 * A sessão `sid` chama a tool (turno completo) e devolve o texto do resultado. `self`: espera só o
 * turno de `sid` acabar (não os subagentes em segundo plano que ela deixou rodando).
 */
async function callTool(
  sid: string,
  name: string,
  args: Record<string, unknown>,
  opts: { self?: boolean } = {}
): Promise<string> {
  const before = path(sid).length
  mods!.runner.send(sid, `CALL ${JSON.stringify({ name, arguments: args })}`)
  const tool = await waitFor(
    () =>
      path(sid)
        .slice(before)
        .find((m) => m.message.role === 'tool'),
    30_000,
    `resultado de ${name}`
  )
  if (opts.self) await waitFor(() => !mods!.runner.isRunning(sid), 15_000, 'turno do pai')
  else await settle()
  return textOf(tool.message.content)
}

/** Subagente pronto no banco (como um delegate concluído) com a cópia isolada já criada. */
async function childWithWorktree(
  n: { chatId: string; sid: string; root: string },
  repos: string[],
  opts: { depth?: 1 | 2; parent?: string } = {}
): Promise<{ id: string; wtRoot: string }> {
  const { repo, wt } = await load()
  const s = repo.sessionsRepo.create({
    chatId: n.chatId,
    parentSessionId: opts.parent ?? n.sid,
    parentToolCallId: null,
    depth: opts.depth ?? 1,
    model: MODEL,
    providerId,
    title: 'filho',
    task: 'filho',
    status: 'done'
  })
  const r = await wt.resolveRepos(n.root, repos)
  assert.ok('ok' in r)
  const c = await wt.createWorktree({
    sessionId: s.id,
    chatId: n.chatId,
    parentSessionId: opts.parent ?? n.sid,
    originalRoot: n.root,
    repos: r.ok
  })
  assert.ok('manifest' in c)
  return { id: s.id, wtRoot: c.manifest.root }
}

// ---------------- o fluxo completo ----------------

test('delegate com worktree: o subagente escreve na cópia; o resultado traz a linha do patch; apply cria o arquivo na árvore original', async () => {
  const { wt, repo } = await load()
  const { sid, root, proj } = await newChat()
  seen.length = 0
  const task =
    'Crie o arquivo novo.\n' +
    `CALL ${JSON.stringify({ name: 'write_file', arguments: { path: 'Proj/novo.txt', content: 'ola do subagente\n' } })}`
  const out = await callTool(sid, 'delegate_task', { task, title: 'isolado', worktree: ['Proj'] })
  // o resultado: o texto do subagente + UMA linha por repositório + como agir
  assert.match(out, /^FIM\n\n\[Mudanças do subagente numa cópia isolada \(worktree\)/)
  assert.match(out, /- Proj: 1 arquivo \(\+1 −0\) · patch: .*Proj\.patch/)
  const child = repo.sessionsRepo.children(sid)[0]
  assert.ok(child, 'subagente criado')
  assert.match(out, new RegExp(`subagent_changes id=${child.id}`))
  // a cópia: a pasta do subagente é a raiz da sessão dele; o original não mudou
  const wtRoot = join(TMP, 'worktrees', child.id)
  assert.equal(wt.activeRoot(child.id), wtRoot)
  assert.equal(readFileSync(join(wtRoot, 'Proj', 'novo.txt'), 'utf8'), 'ola do subagente\n')
  assert.ok(!existsSync(join(proj, 'novo.txt')), 'a árvore original ainda não tem o arquivo')
  assert.ok(existsSync(join(wtRoot, 'Proj.patch')), 'o patch fica na pasta do subagente')
  // o 1º texto do subagente: onde ele trabalha, cópia isolada, sem commit
  const first = path(child.id)[0]
  const firstText = textOf(first.message.content)
  assert.match(firstText, /^\[Cópia isolada \(worktree\)\]/)
  assert.ok(firstText.includes(wtRoot))
  assert.match(firstText, /NÃO faça commit/)
  assert.ok(firstText.endsWith(task), 'a tarefa vem depois do cabeçalho')
  assert.equal(repo.sessionsRepo.get(child.id)!.task, task, 'a descrição da sessão é só a tarefa')
  // a raiz que o MODELO do subagente vê (bloco <environment>) é a cópia, não a raiz do chat
  const childReqs = seen.filter((s) => s.lastUser.startsWith('[Cópia isolada (worktree)]'))
  assert.ok(childReqs.length >= 2, 'o subagente fez 2 chamadas (a tool e o texto final)')
  for (const r of childReqs) {
    assert.match(r.system, new RegExp(`root: ${wtRoot}\\n`))
    assert.ok(!r.system.includes(`root: ${root}\n`))
    assert.ok(
      !r.tools.includes('subagent_changes'),
      'o subagente (profundidade 1) não tem a tool aqui'
    )
  }
  // o pai a tem (vem com o delegate_task, fora de enabledTools)
  assert.ok(seen.some((s) => s.tools.includes('subagent_changes')))
  const shown = await callTool(sid, 'subagent_changes', {
    id: child.id.slice(0, 8),
    action: 'show'
  })
  assert.match(shown, /Proj: 1 arquivo \(\+1 −0\)/)
  assert.match(shown, /A novo\.txt/)
  assert.ok(shown.includes(join(wtRoot, 'Proj.patch')))
  assert.ok(!existsSync(join(proj, 'novo.txt')), 'show não mexe no original')
  // apply (editFile = "always" por padrão: sem card): cria o arquivo na árvore ORIGINAL, sem commit
  const head = git(proj, 'rev-parse', 'HEAD')
  const applied = await callTool(sid, 'subagent_changes', {
    id: child.id.slice(0, 8),
    action: 'apply'
  })
  assert.match(applied, /aplicadas na árvore original/)
  assert.equal(readFileSync(join(proj, 'novo.txt'), 'utf8'), 'ola do subagente\n')
  assert.equal(git(proj, 'rev-parse', 'HEAD'), head)
  assert.equal(git(proj, 'diff', '--cached', '--name-only'), '', 'nada preparado no índice')
  assert.ok(!existsSync(wtRoot), 'a cópia foi removida')
  assert.equal(wt.activeRoot(child.id), null)
  const again = await callTool(sid, 'subagent_changes', { id: child.id, action: 'apply' })
  assert.match(again, /não tem mudanças pendentes/)
})

test('o subagente retomado depois do apply ganha uma cópia nova (do estado atual); o aviso chega ao pai no callback', async () => {
  const { wt, repo } = await load()
  const n = await newChat()
  const { sid, proj } = n
  const out = await callTool(sid, 'delegate_task', {
    task: `Um.\nCALL ${JSON.stringify({ name: 'write_file', arguments: { path: 'Proj/um.txt', content: '1\n' } })}`,
    worktree: ['Proj']
  })
  const child = repo.sessionsRepo.children(sid)[0]
  assert.match(out, /Proj: 1 arquivo/)
  await callTool(sid, 'subagent_changes', { id: child.id, action: 'apply' })
  assert.equal(readFileSync(join(proj, 'um.txt'), 'utf8'), '1\n')
  // o usuário mexe no original; o pai manda o subagente continuar → a cópia nova parte do estado ATUAL
  writeFileSync(join(proj, 'a.txt'), 'um\nDOIS-do-usuario\ntres\n')
  seen.length = 0
  const before = path(sid).length
  const msg = `CALL ${JSON.stringify({ name: 'message_subagent', arguments: { id: child.id, message: `Dois.\nCALL ${JSON.stringify({ name: 'write_file', arguments: { path: 'Proj/dois.txt', content: '2\n' } })}` } })}`
  mods!.runner.send(sid, msg)
  const cb = await waitFor(
    () =>
      path(sid)
        .slice(before)
        .find((m) => m.meta.kind === 'subagent-callback'),
    30_000,
    'callback do subagente retomado'
  )
  await settle()
  const text = textOf(cb.message.content)
  assert.match(text, /\[Subagente "filho"|\[Subagente ".*" \(id /)
  assert.match(text, /- Proj: 1 arquivo \(\+1 −0\) · patch: /, 'a linha do patch vai no callback')
  assert.match(text, new RegExp(`subagent_changes id=${child.id}`))
  const wtRoot = join(TMP, 'worktrees', child.id)
  assert.equal(
    readFileSync(join(wtRoot, 'Proj', 'a.txt'), 'utf8'),
    'um\nDOIS-do-usuario\ntres\n',
    'a cópia nova parte do estado atual da árvore original'
  )
  assert.ok(existsSync(join(wtRoot, 'Proj', 'dois.txt')))
  assert.ok(!existsSync(join(proj, 'dois.txt')))
  assert.ok(wt.activeRoot(child.id))
  await callTool(sid, 'subagent_changes', { id: child.id, action: 'discard' })
  assert.ok(!existsSync(join(proj, 'dois.txt')), 'discard: o original não recebe nada')
  assert.ok(!existsSync(wtRoot))
})

// ---------------- erros de lançamento ----------------

test('worktree inválido: erro claro e NADA é lançado (sem subagente, sem pasta)', async () => {
  const { repo } = await load()
  const { chatId, sid, root } = await newChat()
  mkdirSync(join(root, 'solto'))
  const dir = join(TMP, 'worktrees')
  const folders = (): string[] => (existsSync(dir) ? readdirSync(dir).sort() : [])
  const sessionsBefore = repo.sessionsRepo.list(chatId).length
  const foldersBefore = folders()
  const cases: [unknown, RegExp][] = [
    [['solto'], /não é um repositório git/],
    [['../fora'], /fora da raiz/],
    [['nao-existe'], /não existe/],
    [[1], /lista de caminhos/],
    [['Proj', 'solto'], /não é um repositório git/] // um inválido na lista barra o lançamento todo
  ]
  for (const [wtArg, re] of cases) {
    const out = await callTool(sid, 'delegate_task', { task: 'x', worktree: wtArg })
    assert.match(out, /^Erro: /)
    assert.match(out, re)
  }
  assert.equal(repo.sessionsRepo.list(chatId).length, sessionsBefore, 'nenhuma sessão criada')
  assert.deepEqual(folders(), foldersBefore, 'nenhuma pasta criada')
})

// ---------------- permissão: só o pai (ou ancestral) ----------------

test('subagent_changes: só o pai ou um ancestral; irmão, primo e outro chat recebem erro; o subagente de profundidade 2 nem tem a tool', async () => {
  const { wt } = await load()
  const n = await newChat()
  const a = await childWithWorktree(n, ['Proj']) // depth 1
  const b = await childWithWorktree(n, ['Outro']) // irmão de A
  const a1 = await childWithWorktree(n, ['Proj'], { depth: 2, parent: a.id }) // neto (filho de A)
  writeFileSync(join(a1.wtRoot, 'Proj', 'do-neto.txt'), 'n\n')
  // o pai direto de A1 (A) e o ancestral (a principal) enxergam
  const byParent = await callTool(a.id, 'subagent_changes', { id: a1.id, action: 'show' })
  assert.match(byParent, /do-neto\.txt/)
  const byAncestor = await callTool(n.sid, 'subagent_changes', { id: a1.id, action: 'show' })
  assert.match(byAncestor, /do-neto\.txt/)
  // o irmão B, o filho que não é dele
  const bySibling = await callTool(b.id, 'subagent_changes', { id: a.id, action: 'show' })
  assert.match(bySibling, /^Erro: .*não é um subagente seu/)
  const bNephew = await callTool(b.id, 'subagent_changes', { id: a1.id, action: 'discard' })
  assert.match(bNephew, /^Erro: .*não é um subagente seu/)
  assert.ok(wt.activeRoot(a1.id), 'nada foi descartado')
  // A não vê o irmão B; subagente não usa na própria cópia
  const self = await callTool(a.id, 'subagent_changes', { id: a.id, action: 'show' })
  assert.match(self, /^Erro: .*não é um subagente seu/)
  // o neto (profundidade 2) não delega e por isso não tem a tool
  const deep = await callTool(a1.id, 'subagent_changes', { id: a.id, action: 'show' })
  assert.match(deep, /não está disponível nesta sessão/)
  // outro chat: o id nem existe para quem chama
  const other = await newChat()
  const cross = await callTool(other.sid, 'subagent_changes', { id: a1.id, action: 'show' })
  assert.match(cross, /^Erro: subagente não encontrado/)
  // sem worktree / inválidos
  const plain = mods!.repo.sessionsRepo.create({
    chatId: n.chatId,
    parentSessionId: n.sid,
    parentToolCallId: null,
    depth: 1,
    model: MODEL,
    providerId,
    title: 'sem worktree',
    task: 'x',
    status: 'done'
  })
  assert.match(
    await callTool(n.sid, 'subagent_changes', { id: plain.id, action: 'show' }),
    /não foi lançado com worktree/
  )
  assert.match(
    await callTool(n.sid, 'subagent_changes', { id: a.id, action: 'tudo' }),
    /show, apply ou discard/
  )
  assert.match(await callTool(n.sid, 'subagent_changes', { action: 'show' }), /"id" ausente/)
  // id aceita prefixo; prefixo curto demais (< 4) não casa
  assert.match(
    await callTool(n.sid, 'subagent_changes', { id: a.id.slice(0, 6), action: 'show' }),
    /Proj: sem mudanças|sem mudanças/
  )
  assert.match(
    await callTool(n.sid, 'subagent_changes', { id: a.id.slice(0, 2), action: 'show' }),
    /^Erro: subagente não encontrado/
  )
  await callTool(n.sid, 'subagent_changes', { id: a.id, action: 'discard' })
  await callTool(n.sid, 'subagent_changes', { id: b.id, action: 'discard' })
  await callTool(n.sid, 'subagent_changes', { id: a1.id, action: 'discard' })
})

// ---------------- aprovação do apply ----------------

test('apply passa pela aprovação de edição: caminho protegido SEMPRE pergunta (sim aplica; não deixa a cópia); card traz os arquivos', async () => {
  const { approvals, wt } = await load()
  const n = await newChat() // editFile = "always" (padrão): só o caminho protegido pergunta
  const c = await childWithWorktree(n, ['Proj'])
  writeFileSync(join(c.wtRoot, 'Proj', '.env.local'), 'SEGREDO=1\n')
  writeFileSync(join(c.wtRoot, 'Proj', 'ok.txt'), 'ok\n')
  mods!.runner.send(
    n.sid,
    `CALL ${JSON.stringify({ name: 'subagent_changes', arguments: { id: c.id, action: 'apply' } })}`
  )
  const req = await waitFor(
    () => approvals.listApprovals().find((a) => a.sessionId === n.sid),
    15_000,
    'card de aprovação do apply'
  )
  assert.equal(req.toolName, 'subagent_changes')
  assert.match(String(req.protectedPath), /\.env\.local/)
  assert.match(String((req.args as any).mudanças), /\.env\.local/)
  assert.match(String((req.args as any).mudanças), /Proj: 2 arquivos/)
  assert.ok(!existsSync(join(n.proj, '.env.local')), 'nada gravado antes da resposta')
  // negado: nada é aplicado e a cópia continua para decidir depois
  approvals.resolveApproval(req.id, { kind: 'deny' })
  await settle()
  const denied = path(n.sid)
    .filter((m) => m.message.role === 'tool')
    .at(-1)
  assert.equal(denied.meta.toolStatus, 'denied')
  assert.ok(!existsSync(join(n.proj, '.env.local')) && !existsSync(join(n.proj, 'ok.txt')))
  assert.ok(wt.activeRoot(c.id), 'a cópia continua')
  // de novo, agora liberado
  mods!.runner.send(
    n.sid,
    `CALL ${JSON.stringify({ name: 'subagent_changes', arguments: { id: c.id, action: 'apply' } })}`
  )
  const req2 = await waitFor(
    () => approvals.listApprovals().find((a) => a.sessionId === n.sid),
    15_000,
    '2º card'
  )
  approvals.resolveApproval(req2.id, { kind: 'allow' })
  await settle()
  assert.equal(readFileSync(join(n.proj, '.env.local'), 'utf8'), 'SEGREDO=1\n')
  assert.equal(readFileSync(join(n.proj, 'ok.txt'), 'utf8'), 'ok\n')
  assert.equal(wt.activeRoot(c.id), null)
})

test('apply no modo "perguntar" (editFile = listas) pede aprovação mesmo sem caminho protegido; show e discard nunca pedem', async () => {
  const { approvals, wt } = await load()
  const n = await newChat({ approvalModes: { editFile: 'lists' } })
  const c = await childWithWorktree(n, ['Proj'])
  writeFileSync(join(c.wtRoot, 'Proj', 'normal.txt'), 'n\n')
  // show: roda sem card
  const shown = await callTool(n.sid, 'subagent_changes', { id: c.id, action: 'show' })
  assert.match(shown, /normal\.txt/)
  assert.equal(approvals.listApprovals().filter((a) => a.sessionId === n.sid).length, 0)
  mods!.runner.send(
    n.sid,
    `CALL ${JSON.stringify({ name: 'subagent_changes', arguments: { id: c.id, action: 'apply' } })}`
  )
  const req = await waitFor(
    () => approvals.listApprovals().find((a) => a.sessionId === n.sid),
    15_000,
    'card do apply'
  )
  assert.equal(req.protectedPath, undefined)
  approvals.resolveApproval(req.id, { kind: 'allow' })
  await settle()
  assert.equal(readFileSync(join(n.proj, 'normal.txt'), 'utf8'), 'n\n')
  // discard em outra cópia: sem card, mesmo em "perguntar"
  const d = await childWithWorktree(n, ['Outro'])
  writeFileSync(join(d.wtRoot, 'Outro', 'x.txt'), 'x\n')
  const out = await callTool(n.sid, 'subagent_changes', { id: d.id, action: 'discard' })
  assert.match(out, /descartadas/)
  assert.equal(approvals.listApprovals().filter((a) => a.sessionId === n.sid).length, 0)
  assert.equal(wt.activeRoot(d.id), null)
})

test('apply e discard esperam o subagente terminar (show já funciona como instantâneo)', async () => {
  const n = await newChat()
  const out = await callTool(
    n.sid,
    'delegate_task',
    {
      task: `Escreva e segure.\nCALL ${JSON.stringify({ name: 'write_file', arguments: { path: 'Proj/seg.txt', content: 's\n' } })}\nHOLDAFTER 4000`,
      worktree: ['Proj'],
      background: true
    },
    { self: true }
  )
  assert.match(out, /Subagente iniciado em segundo plano/)
  assert.match(out, /cópia isolada \(worktree\)/)
  const child = mods!.repo.sessionsRepo.children(n.sid)[0]
  await waitFor(
    () => existsSync(join(TMP, 'worktrees', child.id, 'Proj', 'seg.txt')),
    15_000,
    'o subagente escreveu na cópia'
  )
  await waitFor(() => mods!.runner.isRunning(child.id), 5000, 'rodando')
  const shown = await callTool(
    n.sid,
    'subagent_changes',
    { id: child.id, action: 'show' },
    { self: true }
  )
  assert.match(shown, /ainda está rodando/)
  assert.match(shown, /A seg\.txt/)
  for (const action of ['apply', 'discard']) {
    const r = await callTool(n.sid, 'subagent_changes', { id: child.id, action }, { self: true })
    assert.match(r, /^Erro: .*ainda está rodando/)
  }
  assert.ok(!existsSync(join(n.proj, 'seg.txt')))
  // cancelado: o patch sai mesmo assim e o callback do pai traz a linha
  const before = path(n.sid).length
  const cancel = await callTool(n.sid, 'cancel_subagent', { id: child.id }, { self: true })
  assert.match(cancel, /cancelado/)
  const cb = await waitFor(
    () =>
      path(n.sid)
        .slice(before)
        .find((m) => m.meta.kind === 'subagent-callback'),
    20_000,
    'callback do cancelado'
  )
  await settle()
  const text = textOf(cb.message.content)
  assert.match(text, /foi cancelado/)
  assert.match(text, /- Proj: 1 arquivo \(\+1 −0\) · patch: .*Proj\.patch/)
  assert.ok(existsSync(join(TMP, 'worktrees', child.id, 'Proj.patch')))
  const applied = await callTool(n.sid, 'subagent_changes', { id: child.id, action: 'apply' })
  assert.match(applied, /aplicadas/)
  assert.equal(readFileSync(join(n.proj, 'seg.txt'), 'utf8'), 's\n')
})

test('erro do provedor no meio: o resultado do delegate traz o erro E a linha do patch do que ele já tinha feito', async () => {
  const n = await newChat()
  const out = await callTool(n.sid, 'delegate_task', {
    task: `Escreva e falhe.\nCALL ${JSON.stringify({ name: 'write_file', arguments: { path: 'Proj/antes-do-erro.txt', content: 'e\n' } })}\nFAILAFTER`,
    worktree: ['Proj']
  })
  assert.match(out, /falha|erro/i)
  assert.match(out, /- Proj: 1 arquivo \(\+1 −0\) · patch: /)
  const child = mods!.repo.sessionsRepo.children(n.sid)[0]
  assert.match(out, new RegExp(`subagent_changes id=${child.id}`))
  await callTool(n.sid, 'subagent_changes', { id: child.id, action: 'discard' })
})

test('subagente sem mudanças: o resultado diz isso e a cópia é removida; apagar a subsessão remove a cópia de quem ficou pendente', async () => {
  const { wt, repo, runner } = await load()
  const n = await newChat()
  const out = await callTool(n.sid, 'delegate_task', {
    task: 'só leia, não mude nada',
    worktree: ['Proj']
  })
  assert.match(out, /não deixou mudanças em nenhum repositório; a cópia foi removida/)
  const first = repo.sessionsRepo.children(n.sid)[0]
  assert.equal(wt.activeRoot(first.id), null)
  assert.ok(!existsSync(join(TMP, 'worktrees', first.id)))
  // pendente + apagado: sai junto com a subsessão (o caminho único de exclusão)
  const c = await childWithWorktree(n, ['Proj'])
  writeFileSync(join(c.wtRoot, 'Proj', 'pendente.txt'), 'p\n')
  await wt.finalizeWorktree(c.id)
  assert.ok(existsSync(join(c.wtRoot, 'Proj.patch')))
  await runner.deleteSessionTrees(n.chatId, [c.id])
  assert.ok(!existsSync(c.wtRoot))
  assert.equal(wt.hasWorktree(c.id), false)
  assert.ok(!git(n.proj, 'worktree', 'list').includes(c.id))
})

// ---------------- vários subagentes no mesmo repositório ----------------

test('dois subagentes em segundo plano no MESMO repo (worktree) escrevem sem se atrapalhar; os dois patches se aplicam', async () => {
  const n = await newChat()
  const mk = (file: string, text: string): Record<string, unknown> => ({
    task: `Escreva ${file}.\nCALL ${JSON.stringify({ name: 'write_file', arguments: { path: `Proj/${file}`, content: text } })}\nHOLDAFTER 700`,
    worktree: ['Proj'],
    background: true
  })
  const before = path(n.sid).length
  await callTool(n.sid, 'delegate_task', mk('um.txt', 'UM\n'))
  await callTool(n.sid, 'delegate_task', mk('dois.txt', 'DOIS\n'))
  const kids = mods!.repo.sessionsRepo.children(n.sid)
  assert.equal(kids.length, 2)
  await waitFor(
    () =>
      path(n.sid)
        .slice(before)
        .filter((m) => m.meta.kind === 'subagent-callback').length === 2,
    30_000,
    'os dois callbacks'
  )
  await settle()
  const [a, b] = kids
  assert.ok(
    existsSync(join(TMP, 'worktrees', a.id, 'Proj')) &&
      existsSync(join(TMP, 'worktrees', b.id, 'Proj'))
  )
  assert.notEqual(
    existsSync(join(TMP, 'worktrees', a.id, 'Proj', 'um.txt')),
    existsSync(join(TMP, 'worktrees', b.id, 'Proj', 'um.txt')),
    'cada cópia só tem o arquivo do seu subagente'
  )
  assert.match(
    await callTool(n.sid, 'subagent_changes', { id: a.id, action: 'apply' }),
    /aplicadas/
  )
  assert.match(
    await callTool(n.sid, 'subagent_changes', { id: b.id, action: 'apply' }),
    /aplicadas/
  )
  assert.equal(readFileSync(join(n.proj, 'um.txt'), 'utf8'), 'UM\n')
  assert.equal(readFileSync(join(n.proj, 'dois.txt'), 'utf8'), 'DOIS\n')
})

// ---------------- motor Claude Code ----------------

test('subagente num worktree rodando no Claude Code: a raiz do turno e a Read nativa são da cópia; a tool da ponte escreve nela', async () => {
  const { repo } = await load()
  const n = await newChat()
  if (!claudeId)
    claudeId = repo.providersRepo.create({
      name: 'Claude Code',
      kind: 'claude-code',
      baseUrl: 'claude-code://local',
      apiKey: '',
      headers: {}
    } as any).id
  // o subagente usa o provedor Claude Code (o pai segue no falso)
  const s = repo.sessionsRepo.create({
    chatId: n.chatId,
    parentSessionId: n.sid,
    parentToolCallId: null,
    depth: 1,
    model: 'haiku',
    providerId: claudeId,
    title: 'cc',
    task: 'cc',
    status: 'done'
  })
  const { wt } = await load()
  const r = await wt.resolveRepos(n.root, ['Proj'])
  assert.ok('ok' in r)
  const c = await wt.createWorktree({
    sessionId: s.id,
    chatId: n.chatId,
    parentSessionId: n.sid,
    originalRoot: n.root,
    repos: r.ok
  })
  assert.ok('manifest' in c)
  const wtRoot = c.manifest.root
  scenario('tool', {
    toolName: 'write_file',
    toolArgs: { path: 'Proj/via-claude.txt', content: 'cc\n' }
  })
  const n0 = claudeRuns().length
  const before = path(n.sid).length
  mods!.runner.send(s.id, 'escreva o arquivo')
  const cb = await waitFor(
    () =>
      path(n.sid)
        .slice(before)
        .find((m) => m.meta.kind === 'subagent-callback'),
    30_000,
    'callback do subagente do Claude Code'
  )
  await settle()
  const run = claudeRuns()[n0]
  assert.ok(run, 'o claude falso rodou')
  const rulesAt = run.args.lastIndexOf('--allowedTools')
  const rules: string[] = run.args.slice(rulesAt + 1)
  assert.ok(rules.includes(`Read(/${wtRoot}/**)`), `Read liberada na cópia: ${rules.join(' | ')}`)
  assert.ok(!rules.includes(`Read(/${n.root}/**)`), 'e NÃO na raiz do chat')
  // a tool da ponte escreveu na cópia, não no original (o executeTool usa a raiz da sessão)
  assert.equal(readFileSync(join(wtRoot, 'Proj', 'via-claude.txt'), 'utf8'), 'cc\n')
  assert.ok(!existsSync(join(n.proj, 'via-claude.txt')))
  assert.match(textOf(cb.message.content), /- Proj: 1 arquivo \(\+1 −0\) · patch: /)
  assert.match(
    await callTool(n.sid, 'subagent_changes', { id: s.id, action: 'apply' }),
    /aplicadas na árvore original/
  )
  assert.equal(readFileSync(join(n.proj, 'via-claude.txt'), 'utf8'), 'cc\n')
})
