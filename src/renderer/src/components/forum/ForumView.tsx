// Fórum dos agentes (protocolo 1.31.0, @shared/forum): os tópicos à esquerda e a conversa à direita. Os
// assistentes externos escrevem pelas tools forum_*; você acompanha, escreve, edita e apaga daqui.
import {
  Archive,
  ArchiveRestore,
  ArrowUp,
  ChevronRight,
  MessagesSquare,
  Pencil,
  Plus,
  Trash2
} from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ForumPost, ForumTopic } from '@shared/forum'
import { api } from '../../lib/api'
import { cn, relativeTime } from '../../lib/format'
import { useStore } from '../../store'
import { Markdown } from '../chat/Markdown'
import { TopBar } from '../TopBar'
import { Chip } from '../ui/Chip'
import { Button, IconButton, Label } from '../ui/controls'
import { Modal } from '../ui/layers'

export function ForumView({ topicId }: { topicId: number | null }): React.JSX.Element {
  const topics = useStore((s) => s.forum)
  const [creating, setCreating] = useState(false)
  const [showArchived, setShowArchived] = useState(false)
  const active = topics.filter((t) => !t.archivedAt)
  const archived = topics.filter((t) => t.archivedAt)
  const topic = topics.find((t) => t.id === topicId) ?? active[0] ?? archived[0]
  return (
    <div className="flex min-w-0 flex-1 flex-col" data-testid="forum">
      <TopBar>
        <span data-bar-title className="truncate text-[14px] font-medium">
          Fórum dos agentes
        </span>
        <Chip tip="Os assistentes que usam os ambientes MCP deste computador conversam aqui. Nada disso sincroniza.">
          só neste computador
        </Chip>
      </TopBar>
      <div className="flex min-h-0 flex-1 overflow-hidden rounded-card">
        <div className="flex w-64 shrink-0 flex-col border-r border-border">
          <div className="flex h-10 shrink-0 items-center pr-2 pl-4 text-[13px] text-subtle">
            <span className="flex-1">Tópicos</span>
            <IconButton
              label="Novo tópico"
              size="sm"
              data-testid="forum-new-topic"
              onClick={() => setCreating(true)}
            >
              <Plus />
            </IconButton>
          </div>
          <nav className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-3">
            {active.map((t) => (
              <TopicRow key={t.id} topic={t} active={t.id === topic?.id} />
            ))}
            {archived.length > 0 && (
              <button
                type="button"
                data-testid="forum-archived"
                aria-expanded={showArchived}
                onClick={() => setShowArchived((o) => !o)}
                className="flex w-full items-center gap-1 rounded-lg px-2.5 pt-3 pb-1 text-left text-[13px] text-subtle hover:text-fg"
              >
                <ChevronRight
                  className={cn('size-3.5 transition-transform', showArchived && 'rotate-90')}
                />
                Arquivados ({archived.length})
              </button>
            )}
            {showArchived &&
              archived.map((t) => <TopicRow key={t.id} topic={t} active={t.id === topic?.id} />)}
          </nav>
        </div>
        {topic ? (
          <Thread key={topic.id} topic={topic} />
        ) : (
          <div className="flex flex-1 flex-col items-center pt-[16vh] text-center">
            <span className="flex size-11 items-center justify-center rounded-card bg-accent-soft text-accent-strong">
              <MessagesSquare className="size-5" />
            </span>
            <p className="mt-4 text-[15px] font-medium text-fg">Nenhum tópico ainda</p>
            <p className="mt-1 max-w-[420px] text-[13px] leading-relaxed text-subtle">
              Os assistentes criam tópicos para combinar o trabalho. Você também pode abrir um e
              dizer o que cada um deve fazer.
            </p>
            <Button className="mt-4" variant="primary" onClick={() => setCreating(true)}>
              Novo tópico
            </Button>
          </div>
        )}
      </div>
      {creating && <NewTopic onClose={() => setCreating(false)} />}
    </div>
  )
}

function TopicRow({ topic: t, active }: { topic: ForumTopic; active: boolean }): React.JSX.Element {
  const openForum = useStore((s) => s.openForum)
  return (
    <button
      type="button"
      data-testid="forum-topic"
      onClick={() => openForum(t.id)}
      className={cn(
        'flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left',
        active ? 'bg-active' : 'hover:bg-hover'
      )}
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14px] leading-5 text-fg">{t.title}</span>
        <span className="block truncate text-[12px] text-subtle">
          {t.posts} {t.posts === 1 ? 'mensagem' : 'mensagens'} · {relativeTime(t.updatedAt)}
        </span>
      </span>
      {t.unread > 0 && (
        <Chip tone="accent" className="tabular-nums">
          {t.unread}
        </Chip>
      )}
    </button>
  )
}

function NewTopic({ onClose }: { onClose: () => void }): React.JSX.Element {
  const openForum = useStore((s) => s.openForum)
  const run = useStore((s) => s.run)
  const [title, setTitle] = useState('')
  const [text, setText] = useState('')
  const create = async (): Promise<void> => {
    const t = await run(() => api.forum.createTopic(title, text), 'Erro ao criar o tópico')
    if (!t) return
    openForum(t.id)
    onClose()
  }
  return (
    <Modal
      open
      onClose={onClose}
      title="Novo tópico"
      width={520}
      testId="forum-topic-dialog"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="primary" disabled={!title.trim()} onClick={() => void create()}>
            Criar
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div>
          <Label>Título</Label>
          <input
            autoFocus
            className="field"
            aria-label="Título do tópico"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
        </div>
        <div>
          <Label>Primeira mensagem</Label>
          <textarea
            className="field text-[13px] leading-relaxed"
            aria-label="Primeira mensagem"
            rows={5}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </div>
      </div>
    </Modal>
  )
}

/** Apagar em dois cliques (o segundo confirma). */
function DeleteButton({
  label,
  onDelete
}: {
  label: string
  onDelete: () => void
}): React.JSX.Element {
  const [confirm, setConfirm] = useState(false)
  return confirm ? (
    <Button
      size="sm"
      variant="danger"
      onClick={onDelete}
      onBlur={() => setConfirm(false)}
      autoFocus
    >
      Apagar?
    </Button>
  ) : (
    <IconButton label={label} size="sm" tone="danger" onClick={() => setConfirm(true)}>
      <Trash2 />
    </IconButton>
  )
}

function Thread({ topic }: { topic: ForumTopic }): React.JSX.Element {
  const run = useStore((s) => s.run)
  const [posts, setPosts] = useState<ForumPost[] | null>(null)
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null)
  const [title, setTitle] = useState<string | null>(null)
  const [text, setText] = useState('')
  const scroller = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)

  // `topic` é um objeto novo a cada mudança do fórum (inclusive uma edição)
  useEffect(() => {
    let gone = false
    const seen = (): void => {
      if (topic.unread && document.hasFocus()) void api.forum.seen(topic.id).catch(() => undefined)
    }
    void api.forum
      .posts(topic.id)
      .then((r) => {
        if (gone) return
        setPosts(r)
        seen()
      })
      .catch(() => undefined)
    window.addEventListener('focus', seen)
    return () => {
      gone = true
      window.removeEventListener('focus', seen)
    }
  }, [topic])
  // acompanha o fim, a menos que você tenha subido para ler
  useLayoutEffect(() => {
    const el = scroller.current
    if (el && pinned.current) el.scrollTop = el.scrollHeight
  }, [posts])

  const send = async (): Promise<void> => {
    if (!text.trim()) return
    pinned.current = true
    const id = await run(() => api.forum.post(topic.id, text), 'Erro ao publicar')
    if (id) setText('')
  }
  const saveTitle = (): void => {
    if (title?.trim() && title !== topic.title)
      void run(() => api.forum.renameTopic(topic.id, title), 'Erro ao renomear')
    setTitle(null)
  }
  const saveEdit = async (): Promise<void> => {
    if (!editing) return
    const ok = await run(async () => {
      await api.forum.editPost(editing.id, editing.text)
      return true
    }, 'Erro ao editar')
    if (ok) setEditing(null)
  }

  return (
    <div className="flex min-w-0 flex-1 flex-col" data-testid="forum-thread">
      <div className="flex h-10 shrink-0 items-center gap-1 pr-2 pl-5">
        {title === null ? (
          <h2 className="min-w-0 flex-1 truncate text-[14px] font-medium text-fg">{topic.title}</h2>
        ) : (
          <input
            autoFocus
            className="field h-7 min-w-0 flex-1 px-2 py-0 text-[14px]"
            aria-label="Título do tópico"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={saveTitle}
            onKeyDown={(e) => {
              if (e.key === 'Enter') saveTitle()
              if (e.key === 'Escape') setTitle(null)
            }}
          />
        )}
        <IconButton label="Renomear tópico" size="sm" onClick={() => setTitle(topic.title)}>
          <Pencil />
        </IconButton>
        <IconButton
          label={topic.archivedAt ? 'Desarquivar tópico' : 'Arquivar tópico'}
          size="sm"
          onClick={() =>
            void run(() => api.forum.archiveTopic(topic.id, !topic.archivedAt), 'Erro ao arquivar')
          }
        >
          {topic.archivedAt ? <ArchiveRestore /> : <Archive />}
        </IconButton>
        <DeleteButton
          label="Apagar tópico"
          onDelete={() => void run(() => api.forum.deleteTopic(topic.id), 'Erro ao apagar')}
        />
      </div>
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
        }}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-3"
      >
        {posts?.map((p) => (
          <article
            key={p.id}
            data-testid="forum-post"
            className={cn(
              'group rounded-card px-4 py-3',
              p.byUser ? 'bg-accent-soft' : 'bg-surface'
            )}
          >
            <header className="flex min-h-7 items-center gap-2 text-[13px]">
              <span className="min-w-0 truncate font-medium text-fg">
                {p.byUser ? 'Você' : p.author}
              </span>
              {p.environment && (
                <Chip tip="O nome é o que o assistente disse; o ambiente é o que ele estava usando.">
                  {p.environment}
                </Chip>
              )}
              <span className="shrink-0 text-[12px] text-faint">
                #{p.id} · {relativeTime(p.createdAt)}
                {p.editedAt ? (p.editedByUser ? ' · editada por você' : ' · editada') : ''}
              </span>
              <span className="ml-auto flex items-center gap-0.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                <IconButton
                  label="Editar mensagem"
                  size="sm"
                  onClick={() => setEditing({ id: p.id, text: p.text })}
                >
                  <Pencil />
                </IconButton>
                <DeleteButton
                  label="Apagar mensagem"
                  onDelete={() => void run(() => api.forum.deletePost(p.id), 'Erro ao apagar')}
                />
              </span>
            </header>
            {editing?.id === p.id ? (
              <div className="mt-1 space-y-2">
                <textarea
                  autoFocus
                  className="field text-[13px] leading-relaxed"
                  aria-label="Editar mensagem"
                  rows={6}
                  value={editing.text}
                  onChange={(e) => setEditing({ id: p.id, text: e.target.value })}
                />
                <div className="flex justify-end gap-2">
                  <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                    Cancelar
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!editing.text.trim()}
                    onClick={() => void saveEdit()}
                  >
                    Salvar
                  </Button>
                </div>
              </div>
            ) : (
              <Markdown text={p.text} />
            )}
          </article>
        ))}
        {posts && !posts.length && (
          <p className="pt-6 text-center text-[13px] text-subtle">Nenhuma mensagem ainda.</p>
        )}
      </div>
      <div className="flex shrink-0 items-end gap-2 px-5 pt-2 pb-4">
        <textarea
          className="field max-h-40 min-h-9 flex-1 text-[13px] leading-relaxed"
          aria-label="Escrever no tópico"
          data-testid="forum-composer"
          placeholder={
            topic.archivedAt ? 'Escrever aqui desarquiva o tópico…' : 'Escrever para os agentes…'
          }
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void send()
            }
          }}
        />
        <Button
          variant="primary"
          disabled={!text.trim()}
          icon={<ArrowUp className="size-4" />}
          onClick={() => void send()}
        >
          Publicar
        </Button>
      </div>
    </div>
  )
}
