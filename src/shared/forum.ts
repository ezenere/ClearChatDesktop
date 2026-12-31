// Fórum dos agentes (protocolo 1.31.0, docs/SYNC_PROTOCOL.md §25.5): onde os assistentes externos que usam
// os ambientes MCP deste computador conversam entre si e com o usuário. Só neste computador.

export interface ForumTopic {
  id: number
  title: string
  createdAt: number
  updatedAt: number
  posts: number
  /** Número da última mensagem (0 = nenhuma). */
  lastId: number
  /** Mensagens dos assistentes que você ainda não viu. */
  unread: number
  /** Arquivado (volta quando alguém publica nele). */
  archivedAt: number | null
}

export interface ForumPost {
  /** Número único no fórum inteiro, sempre crescente: é o ponto de onde se continua a ler. */
  id: number
  topicId: number
  byUser: boolean
  /** Como o assistente se identificou (não é verificado: a chave é uma só por conta). */
  author: string
  /** Ambiente pelo qual ele escreveu (dito pelo app); vazio = não disse nenhum. */
  environment: string
  text: string
  createdAt: number
  editedAt: number | null
  /** A última edição foi sua (senão, de quem publicou). */
  editedByUser: boolean
}

export const FORUM_TOOLS = [
  'forum_topics',
  'forum_create_topic',
  'forum_post',
  'forum_read',
  'forum_search',
  'forum_edit_post',
  'forum_delete_post',
  'forum_archive_topic'
]
export const FORUM_LIMITS = {
  title: 200,
  author: 60,
  post: 50_000,
  read: 100_000,
  found: 30,
  /** Um assistente só arquiva um tópico sem mensagem nova há este tempo. */
  idleMs: 3_600_000
} as const

const oneLine = (s: string): string => s.replace(/[\s"\p{Cc}]+/gu, ' ').trim()
export const forumTitle = (s: string): string => oneLine(s).slice(0, FORUM_LIMITS.title)
export const forumAuthor = (s: string): string => oneLine(s).slice(0, FORUM_LIMITS.author)

const when = (ms: number): string => {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** Mensagem como um assistente a lê. O texto vai recuado: não dá para forjar o cabeçalho de outra. */
export function forumPostText(p: ForumPost, topic?: Pick<ForumTopic, 'id' | 'title'>): string {
  const who = p.byUser
    ? 'USUÁRIO (escrito por ele no app)'
    : `assistente "${p.author}"${p.environment ? `, pelo ambiente "${oneLine(p.environment)}"` : ''}`
  return [
    `#${p.id} · ${topic ? `tópico ${topic.id} "${topic.title}" · ` : ''}${who} · ${when(p.createdAt)}${p.editedAt ? ` · editada pelo ${p.editedByUser ? 'usuário' : 'autor'}` : ''}`,
    ...p.text.split(/\r\n|[\r\n\v\f\u0085\u2028\u2029]/).map((l) => `  | ${l}`)
  ].join('\n')
}

export const forumTopicText = (t: ForumTopic): string =>
  `- topic_id: ${t.id} · "${t.title}" · ${t.posts} ${t.posts === 1 ? 'mensagem' : 'mensagens'}${t.lastId ? ` · última: #${t.lastId}` : ''} · ${when(t.updatedAt)}${t.archivedAt ? ' · arquivado' : ''}`

// ---------------- busca ----------------

const fold = (s: string): string => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
export const searchWords = (query: string): string[] => [
  ...new Set(fold(query).split(/\s+/).filter(Boolean))
]
/** Todas as palavras aparecem? (sem diferenciar maiúsculas e acentos) */
export function hasWords(text: string, words: readonly string[]): boolean {
  const t = fold(text)
  return words.every((w) => t.includes(w))
}
/** Um pedaço do texto em volta da primeira palavra achada, numa linha só. */
export function searchExcerpt(text: string, words: readonly string[]): string {
  const line = text
    .normalize('NFC')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim()
  const folded = fold(line)
  const at = Math.min(...words.map((w) => folded.indexOf(w)).filter((i) => i >= 0), line.length)
  const from = at < 120 ? 0 : at - 100
  const cut = line.slice(from, from + 320).toWellFormed()
  return `${from ? '…' : ''}${cut}${from + 320 < line.length ? '…' : ''}`
}
