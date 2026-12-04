/* eslint-disable @typescript-eslint/no-explicit-any */
// Cópias dos anexos para as tools (protocolo 1.20.0, `ChatConfig.attachmentPaths`) — sem Electron:
// nome da cópia, pasta 0700 recusando symlink, cópia idempotente/refeita, poda, linha logo depois de
// cada anexo, leitura liberada mesmo confinado (e só ela — symlink para fora não vale), escrita
// recusada, `attachments` do delegate_task (erros + parts) e a Read nativa do Claude Code.
// Rodar: npm run test:unit
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildUserContent,
  readAttachment,
  saveAttachment,
  setAttachmentsDir
} from '../src/main/attachments.ts'
import {
  attachmentCopyDir,
  attachmentCopyPath,
  attachmentPathText,
  copyFileName,
  ensureAttachmentCopy,
  isAttachmentCopy,
  pruneAttachmentCopies,
  setAttachmentCopyBase,
  withAttachmentPaths
} from '../src/main/attachmentCopies.ts'
import { delegateAttachmentParts } from '../src/main/agent/delegateAttachments.ts'
import { buildRequest } from '../src/main/agent/request.ts'
import { assertWritable, resolveReadPath } from '../src/main/tools/util.ts'
import type { MediaContext } from '../src/main/tools/media.ts'
import { ATTACHMENT_LIMITS } from '../src/shared/limits.ts'
import { DEFAULT_CHAT_CONFIG } from '../src/shared/defaults.ts'
import type {
  ApiMessage,
  AttachmentMeta,
  Chat,
  Provider,
  StoredMessage
} from '../src/shared/types.ts'

const TMP = mkdtempSync(join(process.env.CLEARCHAT_TEST_TMP || tmpdir(), 'clearchat-copies-t-'))
const STORE = join(TMP, 'store')
const ROOT = join(TMP, 'root')
const BASE = join(TMP, 'base')
mkdirSync(ROOT, { recursive: true })
setAttachmentsDir(STORE)
setAttachmentCopyBase(BASE)
after(() => {
  setAttachmentCopyBase(null)
  rmSync(TMP, { recursive: true, force: true })
})

const POSIX = typeof process.getuid === 'function'
// PNG mínimo (assinatura + IHDR 2×3): o sniff reconhece; sem IDAT basta para a descrição
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
  Buffer.from('IHDR', 'latin1'),
  Buffer.from([0, 0, 0, 2, 0, 0, 0, 3, 8, 2, 0, 0, 0, 0, 0, 0, 0])
])
const PDF = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R >> endobj\n%%EOF\n'
)
const media = (inputModalities?: string[], providerKind: any = 'openrouter'): MediaContext => ({
  providerKind,
  model: async () => (inputModalities ? { inputModalities } : null)
})

test('nome da cópia: prefixo do sha, sem separadores/proibidos/controle, extensão do store', () => {
  const file = '0123456789abcdef0123456789abcdef.png'
  assert.equal(copyFileName({ name: 'tela.png', file }), '0123456789abcdef-tela.png')
  // separadores e ".." não sobem de pasta
  assert.equal(copyFileName({ name: '../../etc/passwd', file }), '0123456789abcdef-_.._etc_passwd')
  assert.equal(copyFileName({ name: 'a\\b:c*?"<>|.png', file }), '0123456789abcdef-a_b_c______.png')
  assert.equal(copyFileName({ name: 'x\ny\u0001.png', file }), '0123456789abcdef-x_y_.png')
  // ponto inicial (arquivo oculto) sai; sem nome → anexo + extensão do store
  assert.equal(copyFileName({ name: '.bashrc', file }), '0123456789abcdef-bashrc.png')
  assert.equal(copyFileName({ name: '', file }), '0123456789abcdef-anexo.png')
  assert.equal(copyFileName({ name: '...', file }), '0123456789abcdef-anexo.png')
  // nome sem extensão ganha a do store (o tipo continua reconhecível pelas tools)
  assert.equal(copyFileName({ name: 'colado', file }), '0123456789abcdef-colado.png')
  // nome longo cortado, mantendo a extensão
  assert.match(
    copyFileName({ name: 'a'.repeat(300) + '.png', file }),
    /^0123456789abcdef-a{96}\.png$/
  )
  assert.equal(copyFileName({ name: 'a'.repeat(300) + '.png', file }).length, 17 + 100)
  assert.equal(
    attachmentCopyPath({ name: 'tela.png', file }),
    join(BASE, 'attachments', '0123456789abcdef-tela.png')
  )
})

test('linha: texto exato (tipo e tamanho), sem tamanho quando 0, tipo desconhecido = arquivo', () => {
  const meta = { name: 'a.png', kind: 'image', size: 1536 } as AttachmentMeta
  assert.equal(
    attachmentPathText(meta, '/t/x-a.png'),
    '[cópia do anexo "a.png" (imagem, 1.5 KB) para as tools: /t/x-a.png]'
  )
  assert.equal(
    attachmentPathText({ ...meta, size: 0 }, '/t/x-a.png'),
    '[cópia do anexo "a.png" (imagem) para as tools: /t/x-a.png]'
  )
  assert.match(attachmentPathText({ ...meta, kind: 'xyz' as any }, '/p'), /\(arquivo, 1\.5 KB\)/)
})

test('cópia: cria com os bytes (0600, pasta 0700), idempotente, refeita se apagada/alterada', () => {
  const att = saveAttachment({ name: 'foto.png', data: PNG })
  const meta = att as AttachmentMeta
  let reads = 0
  const read = (f: string, n?: string): Buffer => {
    reads++
    return readAttachment(f, n)
  }
  const p = ensureAttachmentCopy(meta, read)
  assert.equal(p, attachmentCopyPath(meta))
  assert.deepEqual(readFileSync(p!), PNG)
  assert.equal(reads, 1)
  if (POSIX) {
    assert.equal(statSync(p!).mode & 0o777, 0o600)
    assert.equal(statSync(BASE).mode & 0o777, 0o700)
    assert.equal(statSync(attachmentCopyDir()).mode & 0o777, 0o700)
  }
  // de novo: não relê o store (só renova o mtime)
  const old = new Date(Date.now() - 3 * 86_400_000)
  utimesSync(p!, old, old)
  assert.equal(ensureAttachmentCopy(meta, read), p)
  assert.equal(reads, 1)
  assert.ok(
    statSync(p!).mtimeMs > Date.now() - 60_000,
    'mtime renovado (a poda poupa o que está em uso)'
  )
  // apagada pelo limpador do sistema → refeita
  rmSync(p!)
  assert.equal(ensureAttachmentCopy(meta, read), p)
  assert.equal(reads, 2)
  assert.deepEqual(readFileSync(p!), PNG)
  // alterada (tamanho diferente) → refeita com os bytes do store
  writeFileSync(p!, 'adulterado')
  assert.equal(ensureAttachmentCopy(meta, read), p)
  assert.deepEqual(readFileSync(p!), PNG)
  // pasta inteira apagada → recriada
  rmSync(BASE, { recursive: true, force: true })
  assert.equal(ensureAttachmentCopy(meta, read), p)
  assert.ok(existsSync(p!))
  // anexo ausente no store → null (vai sem linha)
  assert.equal(
    ensureAttachmentCopy({ name: 'x.png', file: 'f'.repeat(64) + '.png', size: 3 }),
    null
  )
  // nenhum temporário largado
  assert.ok(!readdirSync(attachmentCopyDir()).some((n) => n.startsWith('.tmp-')))
})

test(
  'pasta: base symlink → recusa (null); base com permissão aberta → volta a 0700',
  { skip: !POSIX },
  () => {
    const meta = saveAttachment({ name: 'b.png', data: PNG }) as AttachmentMeta
    const target = join(TMP, 'alvo')
    mkdirSync(target, { recursive: true })
    const link = join(TMP, 'base-link')
    symlinkSync(target, link)
    setAttachmentCopyBase(link)
    try {
      assert.equal(ensureAttachmentCopy(meta), null)
      assert.ok(!existsSync(join(target, 'attachments')), 'nada gravado através do symlink')
    } finally {
      setAttachmentCopyBase(BASE)
    }
    // permissão aberta (ex.: criada por outro programa com umask frouxo) → corrigida
    mkdirSync(BASE, { recursive: true })
    chmodSync(BASE, 0o777)
    assert.ok(ensureAttachmentCopy(meta))
    assert.equal(lstatSync(BASE).mode & 0o777, 0o700)
    // subpasta attachments trocada por um symlink → recusa
    rmSync(attachmentCopyDir(), { recursive: true, force: true })
    symlinkSync(target, attachmentCopyDir())
    try {
      assert.equal(ensureAttachmentCopy(meta), null)
    } finally {
      rmSync(attachmentCopyDir(), { force: true })
    }
  }
)

test('poda: apaga velhas e temporários largados, mantém as recentes', () => {
  const a = ensureAttachmentCopy(saveAttachment({ name: 'nova.png', data: PNG }) as AttachmentMeta)!
  const b = ensureAttachmentCopy(
    saveAttachment({
      name: 'velha.png',
      data: Buffer.concat([PNG, Buffer.from([1])])
    }) as AttachmentMeta
  )!
  const old = new Date(Date.now() - 8 * 86_400_000)
  utimesSync(b, old, old)
  const tmp = join(attachmentCopyDir(), '.tmp-largado')
  writeFileSync(tmp, 'x')
  const removed = pruneAttachmentCopies(7)
  assert.ok(removed >= 2)
  assert.ok(existsSync(a))
  assert.ok(!existsSync(b))
  assert.ok(!existsSync(tmp))
  // pasta inexistente → 0, sem erro
  setAttachmentCopyBase(join(TMP, 'nao-existe'))
  try {
    assert.equal(pruneAttachmentCopies(), 0)
  } finally {
    setAttachmentCopyBase(BASE)
  }
})

test('linhas nas mensagens: logo depois de cada anexo, só em mensagens do usuário, determinístico', () => {
  const img = saveAttachment({ name: 'a.png', data: PNG })
  const pdf = saveAttachment({ name: 'r.pdf', data: PDF })
  const user: ApiMessage = { role: 'user', content: buildUserContent('veja', [img, pdf]) }
  const plain: ApiMessage = { role: 'user', content: 'sem anexo' }
  const asst: ApiMessage = { role: 'assistant', content: 'ok' }
  const msgs = [user, asst, plain]
  const r = withAttachmentPaths(msgs)
  assert.equal(r.added, 2)
  assert.deepEqual(r.failed, [])
  const c = r.messages[0].content as any[]
  assert.equal(c.length, 5)
  assert.equal(c[0]._attachment.name, 'a.png')
  assert.equal(c[1].text, attachmentPathText(img as AttachmentMeta, attachmentCopyPath(img)))
  assert.equal(c[2]._attachment.name, 'r.pdf')
  assert.match(c[3].text, /^\[cópia do anexo "r\.pdf" \(PDF, .+\) para as tools: .+-r\.pdf\]$/)
  assert.deepEqual(c[4], { type: 'text', text: 'veja' })
  // as outras mensagens: mesma referência; o original não muda
  assert.equal(r.messages[1], asst)
  assert.equal(r.messages[2], plain)
  assert.equal((user.content as any[]).length, 3)
  // sem anexos em lugar nenhum → o mesmo array
  const none = [asst, plain]
  assert.equal(withAttachmentPaths(none).messages, none)
  // determinístico (mesmo texto a cada request → o cache de prefixo não muda)
  assert.equal(JSON.stringify(withAttachmentPaths(msgs).messages), JSON.stringify(r.messages))
  // cópia falhou → aquele anexo sem linha, listado em failed
  const f = withAttachmentPaths(msgs, (m) => (m.name === 'r.pdf' ? null : '/p/' + m.name))
  assert.deepEqual(f.failed, ['r.pdf'])
  assert.equal(f.added, 1)
  assert.deepEqual(
    (f.messages[0].content as any[]).map((p) => p.type),
    ['image_url', 'text', 'file', 'text']
  )
})

test('leitura: a cópia passa mesmo confinado; symlink para fora e outros arquivos não', async () => {
  const img = saveAttachment({ name: 'ler.png', data: PNG }) as AttachmentMeta
  const copy = ensureAttachmentCopy(img)!
  const ctx = { cwd: ROOT, confine: true }
  assert.equal(await resolveReadPath(ctx, copy), copy)
  assert.ok(isAttachmentCopy(copy))
  // outro arquivo fora da raiz → negado
  const outside = join(TMP, 'fora.txt')
  writeFileSync(outside, 'segredo')
  await assert.rejects(resolveReadPath(ctx, outside), /fora do diretório raiz|fora da raiz/i)
  assert.equal(isAttachmentCopy(outside), false)
  // a própria pasta e caminhos que só "passam" por ela → não são cópia
  assert.equal(isAttachmentCopy(attachmentCopyDir()), false)
  assert.equal(isAttachmentCopy(join(attachmentCopyDir(), '..', '..', 'fora.txt')), false)
  await assert.rejects(resolveReadPath(ctx, join(attachmentCopyDir(), '..', '..', 'fora.txt')))
  if (POSIX) {
    // symlink plantado dentro da pasta apontando para fora → negado (realpath fora)
    const link = join(attachmentCopyDir(), 'link.txt')
    symlinkSync(outside, link)
    try {
      assert.equal(isAttachmentCopy(link), false)
      await assert.rejects(resolveReadPath(ctx, link))
    } finally {
      rmSync(link, { force: true })
    }
  }
  // escrita recusada (somente leitura)
  await assert.rejects(assertWritable(copy), /cópia de um anexo \(somente leitura\)/)
  await assertWritable(join(ROOT, 'novo.txt')) // fora das cópias: segue
})

test('delegate_task attachments: entradas inválidas, tipo, raiz e modelo do subagente', async () => {
  writeFileSync(join(ROOT, 'tela.png'), PNG)
  writeFileSync(join(ROOT, 'doc.pdf'), PDF)
  writeFileSync(join(ROOT, 'nota.txt'), 'texto')
  const ctx = { cwd: ROOT, confine: true, chatId: 'c1' }
  const vision = media(['text', 'image'])
  // ausente/vazio → nada
  assert.deepEqual(await delegateAttachmentParts(undefined, ctx, vision), { parts: [] })
  assert.deepEqual(await delegateAttachmentParts([], ctx, vision), { parts: [] })
  const err = async (raw: unknown, m: MediaContext | undefined = vision): Promise<string> => {
    const r = await delegateAttachmentParts(raw, ctx, m)
    assert.ok('error' in r, JSON.stringify(r).slice(0, 200))
    return r.error
  }
  assert.match(await err([1]), /lista de caminhos/)
  assert.match(await err(['']), /lista de caminhos/)
  assert.match(await err({ a: 1 }), /lista de caminhos/)
  assert.match(
    await err(Array.from({ length: ATTACHMENT_LIMITS.maxFiles + 1 }, () => 'tela.png')),
    /no máximo/
  )
  assert.match(await err(['nao-existe.png']), /não existe|não encontrado/i)
  assert.match(await err(['nota.txt']), /não é imagem .* nem PDF — .*read_file/)
  assert.match(
    await err([join(TMP, 'fora.png')]),
    /fora do diretório raiz|fora da raiz|não existe/i
  )
  // o modelo do subagente: não lê imagem → erro; PDF com modalidades desconhecidas → erro
  assert.match(await err(['tela.png'], media(['text'])), /subagente não lê imagens/)
  assert.match(await err(['doc.pdf'], media(undefined, 'openai')), /subagente pode não ler PDFs/)
  // sem provedor/modelo identificável → erro claro
  const none = await delegateAttachmentParts(['tela.png'], ctx, undefined)
  assert.ok('error' in none && /provedor\/modelo do subagente/.test(none.error))
})

test('delegate_task attachments: parts (descrição + anexo), string única, cópia com o nome original', async () => {
  const ctx = { cwd: ROOT, confine: true, chatId: 'c1' }
  const vision = media(['text', 'image', 'file'])
  const one = await delegateAttachmentParts('tela.png', ctx, vision)
  assert.ok('parts' in one)
  assert.equal(one.parts.length, 2)
  assert.match((one.parts[0] as any).text, /^\[imagem: tela\.png, /)
  assert.equal((one.parts[1] as any).type, 'image_url')
  assert.equal((one.parts[1] as any)._attachment.name, 'tela.png')
  assert.match((one.parts[1] as any).image_url.url, /^clearchat-attachment:\/\//)
  // a cópia de um anexo (mesmo fora da raiz, confinado) vai com o nome original
  const att = saveAttachment({ name: 'print do erro.png', data: PNG }) as AttachmentMeta
  const copy = ensureAttachmentCopy(att)!
  const two = await delegateAttachmentParts([copy, 'doc.pdf'], ctx, vision)
  assert.ok('parts' in two, JSON.stringify(two))
  assert.equal(two.parts.length, 4)
  assert.match((two.parts[0] as any).text, /^\[imagem: print do erro\.png, /)
  assert.equal((two.parts[1] as any)._attachment.name, 'print do erro.png')
  assert.match((two.parts[2] as any).text, /^\[PDF: doc\.pdf, /)
  assert.equal((two.parts[3] as any).type, 'file')
  // no request do subagente, a imagem anexada ganha a linha da cópia (como um anexo do usuário)
  const task: ApiMessage = { role: 'user', content: [...two.parts, { type: 'text', text: 'olhe' }] }
  const lines = withAttachmentPaths([task])
  assert.equal(lines.added, 2)
})

// ---------------- request ----------------

const env = { os: 'Linux 6.0 (x64)', shell: 'bash' }
const chat = (provider: Provider, over: Partial<Chat['config']> = {}): Chat => ({
  id: 'c1',
  title: '',
  mainSessionId: 's1',
  createdAt: 0,
  updatedAt: 0,
  config: {
    ...DEFAULT_CHAT_CONFIG(ROOT, { providerId: provider.id, model: 'm', systemPrompt: 'SYS' }),
    ...over
  }
})
let seq = 0
const sm = (message: ApiMessage): StoredMessage => ({
  id: String(++seq),
  sessionId: 's1',
  seq,
  message,
  meta: {},
  createdAt: 0
})

test('Claude Code: a Read nativa é liberada na pasta das cópias só quando há linha', () => {
  const cc: Provider = {
    id: 'cc',
    name: 'Claude Code',
    kind: 'claude-code',
    baseUrl: 'claude-code://local',
    apiKey: '',
    headers: {},
    createdAt: 0
  } as any
  const img = saveAttachment({ name: 'cc.png', data: PNG })
  const withImg = [sm({ role: 'user', content: buildUserContent('veja', [img]) })]
  const cfg = { enabledTools: ['read_file'], nativeTools: true }
  const r = buildRequest(chat(cc, cfg), { depth: 0, model: 'm' }, withImg, cc, env)
  assert.ok(r.engineRead?.includes(attachmentCopyDir()), JSON.stringify(r.engineRead))
  assert.ok(r.notes?.some((n) => n.includes(attachmentCopyDir()) && n.startsWith('read_file')))
  // sem anexo, ou desligado → a pasta não entra
  const noImg = [sm({ role: 'user', content: 'oi' })]
  assert.ok(
    !buildRequest(chat(cc, cfg), { depth: 0, model: 'm' }, noImg, cc, env).engineRead?.includes(
      attachmentCopyDir()
    )
  )
  const off = buildRequest(
    chat(cc, { ...cfg, attachmentPaths: false }),
    { depth: 0, model: 'm' },
    withImg,
    cc,
    env
  )
  assert.ok(!off.engineRead?.includes(attachmentCopyDir()))
  assert.ok(!JSON.stringify(off.body).includes('cópia do anexo'))
})
