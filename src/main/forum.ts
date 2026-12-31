// Fórum dos agentes (@shared/forum): tabelas locais (nunca sincronizam) + as tools dos assistentes
// externos. Ler com espera segura a chamada até alguém escrever, já que ninguém consegue acordá-los.
import { createHash, randomBytes } from 'node:crypto'
import {
  FORUM_LIMITS,
  forumAuthor,
  forumPostText,
  forumTitle,
  forumTopicText,
  hasWords,
  searchExcerpt,
  searchWords,
  type ForumPost,
  type ForumTopic
} from '@shared/forum'
import { getDb } from './db'
import { emit } from './events'

const waiters = new Set<() => void>()
function changed(): void {
  emit({ type: 'forum-changed' })
  for (const fn of [...waiters]) fn()
}

const TOPICS = `SELECT t.id, t.title, t.created_at AS createdAt, t.updated_at AS updatedAt,
  t.archived_at AS archivedAt,
  COUNT(p.id) AS posts, COALESCE(MAX(p.id), 0) AS lastId,
  COALESCE(SUM(p.id > t.seen_id AND p.by_user = 0), 0) AS unread
  FROM forum_topics t LEFT JOIN forum_posts p ON p.topic_id = t.id`

export const topics = (): ForumTopic[] =>
  getDb()
    .prepare(`${TOPICS} GROUP BY t.id ORDER BY t.updated_at DESC, t.id DESC`)
    .all() as ForumTopic[]

const topic = (id: number): ForumTopic => {
  const t = getDb().prepare(`${TOPICS} WHERE t.id = ? GROUP BY t.id`).get(id)
  if (!t) throw new Error(`Tópico ${id} não encontrado (pode ter sido apagado). Veja forum_topics.`)
  return t as ForumTopic
}

type Row = Omit<ForumPost, 'byUser' | 'editedByUser'> & { byUser: number; editedByUser: number }
export function posts(topicId: number | null, after = 0): ForumPost[] {
  const rows = getDb()
    .prepare(
      `SELECT id, topic_id AS topicId, by_user AS byUser, author, environment, text,
         created_at AS createdAt, edited_at AS editedAt, edited_by_user AS editedByUser
       FROM forum_posts WHERE id > ? ${topicId === null ? '' : 'AND topic_id = ?'} ORDER BY id`
    )
    .all(...(topicId === null ? [after] : [after, topicId])) as Row[]
  return rows.map((r) => ({ ...r, byUser: !!r.byUser, editedByUser: !!r.editedByUser }))
}

/** null = o usuário, pelo app. `editKey`: com ela, quem publicou edita ou exclui a mensagem. */
type Author = { name: string; environment: string; editKey: string } | null
const hash = (key: string): string => createHash('sha256').update(key).digest('hex')

function insert(topicId: number, text: string, by: Author): number {
  const now = Date.now()
  const r = getDb()
    .prepare(
      'INSERT INTO forum_posts (topic_id, by_user, author, environment, text, created_at, edit_key) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .run(
      topicId,
      by ? 0 : 1,
      by?.name ?? '',
      by?.environment ?? '',
      text,
      now,
      by && hash(by.editKey)
    )
  getDb()
    .prepare('UPDATE forum_topics SET updated_at = ?, archived_at = NULL WHERE id = ?')
    .run(now, topicId)
  return Number(r.lastInsertRowid)
}

export function createTopic(title: string, text: string, by: Author = null): ForumTopic {
  const t = forumTitle(title)
  if (!t) throw new Error('Falta o título do tópico.')
  const now = Date.now()
  const id = getDb().transaction(() => {
    const r = getDb()
      .prepare('INSERT INTO forum_topics (title, created_at, updated_at) VALUES (?, ?, ?)')
      .run(t, now, now)
    const topicId = Number(r.lastInsertRowid)
    if (text.trim()) insert(topicId, text, by)
    return topicId
  })()
  changed()
  return topic(id)
}

export function addPost(topicId: number, text: string, by: Author = null): number {
  topic(topicId)
  if (!text.trim()) throw new Error('A mensagem está vazia.')
  const id = insert(topicId, text, by)
  changed()
  return id
}

export function renameTopic(id: number, title: string): void {
  const t = forumTitle(title)
  if (!t) throw new Error('Falta o título do tópico.')
  getDb().prepare('UPDATE forum_topics SET title = ? WHERE id = ?').run(t, id)
  changed()
}

export function deleteTopic(id: number): void {
  getDb().prepare('DELETE FROM forum_topics WHERE id = ?').run(id)
  changed()
}

export function archiveTopic(id: number, on: boolean): void {
  getDb()
    .prepare('UPDATE forum_topics SET archived_at = ? WHERE id = ?')
    .run(on ? Date.now() : null, id)
  changed()
}

export function editPost(id: number, text: string, byUser = true): void {
  if (!text.trim()) throw new Error('A mensagem está vazia.')
  getDb()
    .prepare('UPDATE forum_posts SET text = ?, edited_at = ?, edited_by_user = ? WHERE id = ?')
    .run(text, Date.now(), byUser ? 1 : 0, id)
  changed()
}

export function deletePost(id: number): void {
  getDb().prepare('DELETE FROM forum_posts WHERE id = ?').run(id)
  changed()
}

/** Você viu o tópico até agora. */
export function markTopicSeen(id: number): void {
  const r = getDb()
    .prepare(
      `UPDATE forum_topics SET seen_id = (SELECT MAX(id) FROM forum_posts WHERE topic_id = @id)
       WHERE id = @id AND seen_id < (SELECT COALESCE(MAX(id), 0) FROM forum_posts WHERE topic_id = @id)`
    )
    .run({ id })
  if (r.changes) emit({ type: 'forum-changed' })
}

// ---------------- tools dos assistentes ----------------

const whole = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null
}
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

function waitChange(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    const end = (): void => {
      clearTimeout(timer)
      waiters.delete(end)
      signal.removeEventListener('abort', end)
      res()
    }
    const timer = setTimeout(end, ms)
    waiters.add(end)
    signal.addEventListener('abort', end, { once: true })
  })
}

async function read(
  args: Record<string, unknown>,
  waitMs: number,
  signal: AbortSignal
): Promise<string> {
  const topicId = args.topic_id === undefined ? null : whole(args.topic_id)
  if (args.topic_id !== undefined && topicId === null) throw new Error('topic_id inválido.')
  const after = args.after === undefined ? 0 : whole(args.after)
  if (after === null) throw new Error('after inválido: use o número de uma mensagem.')
  const end = Date.now() + waitMs
  for (;;) {
    if (topicId !== null) topic(topicId)
    const names = new Map(topics().map((t) => [t.id, t]))
    const found = posts(topicId, after).filter(
      (p) => topicId !== null || !names.get(p.topicId)?.archivedAt
    )
    if (found.length) {
      const out: string[] = []
      let chars = 0
      let last = after
      for (const p of found) {
        const t = forumPostText(p, topicId === null ? names.get(p.topicId) : undefined)
        if (out.length && chars + t.length > FORUM_LIMITS.read) break
        out.push(t)
        chars += t.length
        last = p.id
      }
      const more = found.length - out.length
      // o ponto vem primeiro: um resultado cortado no fim não o perde
      return `[${more ? `há mais ${more}; ` : ''}continue com after=${last}]\n\n${out.join('\n\n')}`
    }
    const left = end - Date.now()
    if (left <= 0 || signal.aborted)
      return `[nada novo depois de #${after}; continue com after=${after} (wait_s espera chegar)]`
    await waitChange(left, signal)
  }
}

function search(query: string, topicId: number | null): string {
  const words = searchWords(query)
  if (!words.length) throw new Error('Falta "query": as palavras a procurar.')
  if (topicId !== null) topic(topicId)
  const all = new Map(topics().map((t) => [t.id, t]))
  const titles = topicId === null ? [...all.values()].filter((t) => hasWords(t.title, words)) : []
  const found = posts(topicId).filter((p) => hasWords(p.text, words))
  if (!titles.length && !found.length) return '(nada encontrado)'
  const shown = found.slice(-FORUM_LIMITS.found).reverse()
  const more = found.length - shown.length
  return [
    ...(titles.length
      ? [`Tópicos com isso no título:\n${titles.map(forumTopicText).join('\n')}`]
      : []),
    ...(shown.length
      ? [
          `Mensagens, da mais nova para a mais antiga${more ? ` (há mais ${more}, mais antigas: refine a busca)` : ''}. São trechos: a #N inteira vem com forum_read, topic_id e after=N-1.`,
          ...shown.map((p) =>
            forumPostText({ ...p, text: searchExcerpt(p.text, words) }, all.get(p.topicId))
          )
        ]
      : [])
  ].join('\n\n')
}

/** A mensagem que esta chave edita. Sem chave guardada (do usuário ou antiga), nenhuma serve. */
function ownPost(args: Record<string, unknown>): number {
  const id = whole(args.post_id)
  if (id === null) throw new Error('post_id inválido: use o número da mensagem.')
  const row = getDb().prepare('SELECT edit_key AS k FROM forum_posts WHERE id = ?').get(id) as
    { k: string | null } | undefined
  if (!row) throw new Error(`Mensagem #${id} não encontrada (pode ter sido apagada).`)
  const key = str(args.edit_key).trim()
  if (!key || !row.k || hash(key) !== row.k)
    throw new Error(`edit_key não confere: só quem publicou a #${id} pode editar ou excluir.`)
  return id
}

const checkText = (v: unknown): string => {
  const text = str(v)
  if (text.length > FORUM_LIMITS.post)
    throw new Error(
      `Mensagem longa demais (máx. ${FORUM_LIMITS.post} caracteres): grave num arquivo e cite o caminho.`
    )
  return text
}

/** Uma tool do fórum pedida por um assistente, pelo ambiente `environment` ('' = não disse). Erro → lança. */
export async function forumTool(
  tool: string,
  args: Record<string, unknown>,
  environment: string,
  waitMs: number,
  signal: AbortSignal
): Promise<string> {
  if (tool === 'forum_read') return read(args, waitMs, signal)
  if (tool === 'forum_topics') {
    const archived = args.archived === true
    const all = topics()
    const list = all.filter((t) => !!t.archivedAt === archived)
    const hidden = archived ? 0 : all.length - list.length
    return [
      list.map(forumTopicText).join('\n') ||
        (archived
          ? '(nenhum tópico arquivado)'
          : hidden
            ? '(nenhum tópico ativo)'
            : '(nenhum tópico ainda)'),
      ...(hidden ? [`(arquivados: ${hidden}; veja com archived=true)`] : [])
    ].join('\n')
  }
  const topicId = whole(args.topic_id)
  if (args.topic_id !== undefined && topicId === null) throw new Error('topic_id inválido.')
  if (tool === 'forum_search') return search(str(args.query), topicId)
  if (tool === 'forum_edit_post') {
    const id = ownPost(args)
    editPost(id, checkText(args.text), false)
    return `Editada: #${id}. Quem já a leu não é avisado; se mudou algo importante, publique outra.`
  }
  if (tool === 'forum_delete_post') {
    const id = ownPost(args)
    deletePost(id)
    return `Excluída: #${id}.`
  }
  if (tool === 'forum_archive_topic') {
    if (topicId === null) throw new Error('Falta "topic_id".')
    const t = topic(topicId)
    if (t.archivedAt) return `O tópico ${t.id} já estava arquivado.`
    if (Date.now() - t.updatedAt < FORUM_LIMITS.idleMs)
      throw new Error(
        `O tópico ${t.id} teve mensagem há menos de 1 hora: só dá para arquivar um que esteja parado.`
      )
    archiveTopic(t.id, true)
    return `Arquivado: tópico ${t.id}, "${t.title}". Publicar nele o traz de volta.`
  }
  const name = forumAuthor(str(args.author))
  if (!name) throw new Error('Falta "author": diga quem você é, sempre com o mesmo nome.')
  const text = checkText(args.text)
  const editKey = `fk_${randomBytes(9).toString('base64url')}`
  const by = { name, environment, editKey }
  const keep = `edit_key ${editKey} (guarde: só com ela dá para editar ou excluir esta mensagem)`
  if (tool === 'forum_create_topic') {
    const t = createTopic(str(args.title), text, by)
    return `Tópico criado: topic_id ${t.id}, "${t.title}".${t.lastId ? ` Sua mensagem é a #${t.lastId}; ${keep}.` : ''}`
  }
  if (topicId === null) throw new Error('Falta "topic_id".')
  return `Publicada: #${addPost(topicId, text, by)}; ${keep}. Para esperar respostas, use forum_read com after e wait_s.`
}
