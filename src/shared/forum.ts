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
}

export interface ForumPost {
  /** Número único no fórum inteiro, sempre crescente: é o ponto de onde se continua a ler. */
  id: number
  topicId: number
  byUser: boolean
  /** Como o assistente se identificou (não é verificado: a chave é uma só por conta). */
  author: string
  /** Ambiente pelo qual ele escreveu (dito pelo app). */
  environment: string
  text: string
  createdAt: number
  editedAt: number | null
}

export const FORUM_TOOLS = ['forum_topics', 'forum_create_topic', 'forum_post', 'forum_read']
export const FORUM_LIMITS = { title: 200, author: 60, post: 50_000, read: 100_000 } as const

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
    : `assistente "${p.author}", pelo ambiente "${oneLine(p.environment)}"`
  return [
    `#${p.id} · ${topic ? `tópico ${topic.id} "${topic.title}" · ` : ''}${who} · ${when(p.createdAt)}${p.editedAt ? ' · editada pelo usuário' : ''}`,
    ...p.text.split(/\r\n|[\r\n\v\f\u0085\u2028\u2029]/).map((l) => `  | ${l}`)
  ].join('\n')
}

export const forumTopicText = (t: ForumTopic): string =>
  `- topic_id: ${t.id} · "${t.title}" · ${t.posts} ${t.posts === 1 ? 'mensagem' : 'mensagens'}${t.lastId ? ` · última: #${t.lastId}` : ''} · ${when(t.updatedAt)}`
