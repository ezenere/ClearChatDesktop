// Cópias dos anexos para as tools (2026-12-04, protocolo 1.20.0 — `ChatConfig.attachmentPaths`).
// Junto de cada anexo da mensagem do usuário vai uma linha com o caminho de uma CÓPIA do arquivo na
// pasta temporária do sistema (`<tmp>/clearchat-<uid>/attachments/<sha16>-<nome>`): o modelo pode
// lê-la (read_file/search_files/present_file — liberada mesmo com confineToRoot), passá-la a um
// subagente (delegate_task `attachments`), usá-la no shell (montada só leitura no sandbox) ou
// copiá-la para o projeto. O store (`userData/attachments`) continua sendo a fonte do base64; a cópia
// é refeita sempre que uma request com o anexo é montada — o sistema pode limpar a pasta temporária
// à vontade (e o app poda o que passou de COPY_MAX_AGE_DAYS no início). A linha é derivada do part
// persistido + a pasta desta máquina: determinística (o cache de prefixo não muda), nunca gravada
// no histórico. Pasta por usuário com modo 0700 (um /tmp compartilhado não deixa outro usuário
// plantar a pasta ou um symlink). Sem dependência do Electron (testável no Node).
import { randomUUID } from 'crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'fs'
import { tmpdir } from 'os'
import { extname, isAbsolute, join, relative, resolve, sep } from 'path'
import { formatSize, KIND_LABEL } from '@shared/attachments'
import type { ApiMessage, AttachmentMeta, ContentPart } from '@shared/types'
import { readAttachment } from './attachments'

/** Cópias mais velhas que isso são apagadas no início do app (refeitas quando precisa). */
export const COPY_MAX_AGE_DAYS = 7

let override: string | null = null

/** Testes / userData isolado: base própria (criada com modo 0700). */
export function setAttachmentCopyBase(d: string | null): void {
  override = d ? resolve(d) : null
}

/**
 * Base por usuário: `<tmp>/clearchat-<uid>` (POSIX) ou `%TEMP%\clearchat` (Windows, já por usuário).
 * `CLEARCHAT_ATTACHMENT_COPY_BASE` sobrescreve (o carregador dos testes unitários aponta para uma
 * pasta descartável — nunca a do app de verdade).
 */
function baseDir(): string {
  if (override) return override
  const env = process.env['CLEARCHAT_ATTACHMENT_COPY_BASE']
  if (env) return resolve(env)
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  return join(tmpdir(), uid == null ? 'clearchat' : `clearchat-${uid}`)
}

/** Pasta das cópias (pode ainda não existir). */
export function attachmentCopyDir(): string {
  return join(baseDir(), 'attachments')
}

/**
 * Cria/confere a pasta (base 0700, nossa, não symlink) — a cada uso: o limpador do sistema pode
 * tê-la apagado. null = não dá para usar com segurança (aí a mensagem vai sem o caminho — nunca uma
 * pasta de outro usuário).
 */
function ensureDir(): string | null {
  const base = baseDir()
  try {
    mkdirSync(base, { recursive: true, mode: 0o700 })
    const st = lstatSync(base)
    if (!st.isDirectory() || st.isSymbolicLink()) return null
    if (typeof process.getuid === 'function') {
      if (st.uid !== process.getuid()) return null
      if ((st.mode & 0o077) !== 0) chmodSync(base, 0o700)
    }
    const d = attachmentCopyDir()
    mkdirSync(d, { recursive: true, mode: 0o700 })
    const sd = lstatSync(d)
    if (!sd.isDirectory() || sd.isSymbolicLink()) return null
    return d
  } catch {
    return null
  }
}

/** Nome do arquivo da cópia: `<sha16>-<nome do anexo>` (sem separadores/caracteres proibidos). */
export function copyFileName(meta: Pick<AttachmentMeta, 'name' | 'file'>): string {
  const storeExt = extname(meta.file)
  // separadores, caracteres proibidos no Windows e de controle (< U+0020) viram "_"
  let name = [...(meta.name || '')]
    .map((ch) => (ch.charCodeAt(0) < 0x20 || '/\\:*?"<>|'.includes(ch) ? '_' : ch))
    .join('')
    .replace(/^[.\s]+/, '')
    .trim()
  if (name.length > 100) {
    // corta o meio, mantendo a extensão (o tipo continua reconhecível pelas tools)
    const ext = extname(name)
    name = ext.length <= 12 ? name.slice(0, 100 - ext.length) + ext : name.slice(0, 100)
  }
  if (!name) name = `anexo${storeExt}`
  else if (!extname(name) && storeExt) name += storeExt
  return `${meta.file.slice(0, 16)}-${name}`
}

/** Caminho da cópia (sem criar) — o mesmo que vai na linha. */
export function attachmentCopyPath(meta: Pick<AttachmentMeta, 'name' | 'file'>): string {
  return join(attachmentCopyDir(), copyFileName(meta))
}

/**
 * Garante a cópia do anexo e devolve o caminho; null = não deu (pasta insegura, anexo ausente no
 * store, disco cheio…). Já existe com o tamanho certo → só renova o mtime (a poda e o limpador do
 * sistema poupam o que está em uso).
 */
export function ensureAttachmentCopy(
  meta: Pick<AttachmentMeta, 'name' | 'file' | 'size'>,
  read: (file: string, name?: string) => Buffer = readAttachment
): string | null {
  const d = ensureDir()
  if (!d) return null
  const path = join(d, copyFileName(meta))
  try {
    const st = lstatSync(path)
    if (st.isFile() && (meta.size == null || st.size === meta.size)) {
      const t = new Date()
      utimesSync(path, t, t)
      return path
    }
  } catch {
    /* não existe: cria */
  }
  try {
    const data = read(meta.file, meta.name)
    const tmp = join(d, `.tmp-${randomUUID()}`)
    writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 })
    renameSync(tmp, path)
    return path
  } catch {
    return null
  }
}

/** `abs` é uma cópia de anexo (arquivo comum, realpath dentro da pasta)? Leitura liberada. */
export function isAttachmentCopy(abs: string): boolean {
  try {
    const dir = realpathSync(attachmentCopyDir())
    const real = realpathSync(abs)
    const rel = relative(dir, real)
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return false
    return statSync(real).isFile()
  } catch {
    return false
  }
}

/** A pasta existe (para montar no sandbox / liberar na Read do motor)? */
export function attachmentCopyDirIfReady(): string | null {
  return ensureDir()
}

/** Início do app: apaga cópias velhas e temporários largados. */
export function pruneAttachmentCopies(maxAgeDays = COPY_MAX_AGE_DAYS): number {
  let removed = 0
  try {
    const d = attachmentCopyDir()
    const limit = Date.now() - maxAgeDays * 86_400_000
    for (const name of readdirSync(d)) {
      const p = join(d, name)
      try {
        const st = lstatSync(p)
        if (!st.isFile() && !st.isSymbolicLink()) continue
        if (name.startsWith('.tmp-') || st.mtimeMs < limit) {
          rmSync(p, { force: true })
          removed++
        }
      } catch {
        /* sumiu no meio */
      }
    }
  } catch {
    /* pasta não existe */
  }
  return removed
}

// ---------------- linha na mensagem ----------------

/** Texto EXATO da linha (depois do part do anexo). */
export function attachmentPathText(
  meta: Pick<AttachmentMeta, 'name' | 'kind' | 'size'>,
  path: string
): string {
  const what = [KIND_LABEL[meta.kind] ?? 'arquivo', meta.size ? formatSize(meta.size) : null]
    .filter(Boolean)
    .join(', ')
  return `[cópia do anexo "${meta.name}" (${what}) para as tools: ${path}]`
}

/**
 * Mensagens do usuário com anexos → a cópia com a linha do caminho logo depois de cada anexo
 * (imagem, PDF, áudio ou arquivo de texto). `copy` devolve o caminho (criando a cópia) ou null —
 * aí aquele anexo vai sem linha. Mensagens sem anexos ficam idênticas (mesma referência).
 */
export function withAttachmentPaths(
  messages: ApiMessage[],
  copy: (meta: AttachmentMeta) => string | null = (m) => ensureAttachmentCopy(m)
): { messages: ApiMessage[]; added: number; failed: string[] } {
  let added = 0
  const failed: string[] = []
  let changed = false
  const out = messages.map((m) => {
    if (m.role !== 'user' || typeof m.content === 'string' || !m.content) return m
    if (!m.content.some((p) => p._attachment?.file)) return m
    const parts: ContentPart[] = []
    for (const p of m.content) {
      parts.push(p)
      const meta = p._attachment
      if (!meta?.file) continue
      const path = copy(meta)
      if (!path) {
        failed.push(meta.name)
        continue
      }
      parts.push({ type: 'text', text: attachmentPathText(meta, path) })
      added++
    }
    changed = true
    return { ...m, content: parts } as ApiMessage
  })
  return { messages: changed ? out : messages, added, failed }
}
