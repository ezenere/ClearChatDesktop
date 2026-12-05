// Configurações → Memórias (global), em páginas: categorias e coleções (criar, renomear, descrição,
// ícone, apagar; busca em todas) › uma coleção (lista com busca) › uma memória (detalhe editável:
// título, resumo, tópicos, "Sempre carregar", mover, origem, substitui/substituída). Chats e personas
// só selecionam/ativam (seção Memória das configurações deles).
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  ChevronRight,
  Pencil,
  Pin,
  Plus,
  Search,
  Trash2,
  X
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  MEMORY_CATEGORIES,
  MEMORY_CATEGORY_HINTS,
  MEMORY_CATEGORY_LABELS,
  type Memory,
  type MemoryCategory,
  type MemoryCollection,
  type MemoryPatch
} from '@shared/memory'
import { api } from '../../lib/api'
import { cn } from '../../lib/format'
import {
  canAddFact,
  cleanField,
  counter,
  matchesMemory,
  MEMORY_LIMITS,
  memoryDate,
  moveFact,
  moveTargets,
  plainMemoryText,
  removeFact,
  replaceFact,
  sharedCollections,
  splitMemoryLinks,
  UPDATED_BY_LABEL
} from '../../lib/memory'
import { useStore } from '../../store'
import { IconPicker } from '../presets/PresetIcon'
import { AutoTextarea, Button, IconButton, Switch } from '../ui/controls'
import { Select } from '../ui/Select'
import { Chip } from '../ui/Chip'
import { SettingsGroup, SettingsRow } from '../ui/settingsRows'
import { HelpTip, Tip } from '../ui/Tooltip'
import { useMemoryCollections } from './hooks'
import { CATEGORY_ICON, CollectionIcon } from './MemoryIcon'
import { settingsTabShape } from '../../lib/settingsNav'
import { SettingsPages } from '../SettingsPages'
import { buildPages, type PageNode } from '../ui/pageNodes'

/** Todas as memórias (para links [[slug]], substituições e busca global); recarrega em `memory-changed`. */
function useAllMemories(): {
  all: Memory[]
  loaded: boolean
  reload: () => void
  /** Põe/atualiza uma memória já (ex.: a recém-criada, antes de a lista recarregar). */
  put: (m: Memory) => void
} {
  const tick = useStore((s) => s.memoryTick)
  const [all, setAll] = useState<Memory[]>([])
  const [loaded, setLoaded] = useState(false)
  const [nonce, setNonce] = useState(0)
  useEffect(() => {
    let alive = true
    api.memory
      .list()
      .then((l) => {
        if (!alive) return
        setAll(l)
        setLoaded(true)
      })
      .catch(() => alive && setLoaded(true))
    return () => {
      alive = false
    }
  }, [tick, nonce])
  return {
    all,
    loaded,
    reload: () => setNonce((n) => n + 1),
    put: (m) => setAll((l) => [...l.filter((x) => x.id !== m.id), m])
  }
}

type Nav = {
  home: () => void
  collection: (id: string) => void
  memory: (m: Memory) => void
}

const loadingPage = (id: string): PageNode => ({
  id,
  title: '…',
  render: () => <p className="py-8 text-center text-[12.5px] text-subtle">Carregando…</p>
})

/**
 * Configurações → Memórias: categorias e coleções (com a busca em todas) › uma coleção (a lista) ›
 * uma memória (o detalhe). Coleção e memória são páginas dinâmicas pelo id no caminho.
 */
export function MemoryPages(): React.JSX.Element {
  const cols = useMemoryCollections()
  const loadCols = useStore((s) => s.loadMemoryCollections)
  const focus = useStore((s) => s.memoryFocus)
  const path = useStore((s) => s.settingsPath)
  const setPath = useStore((s) => s.setSettingsPath)
  const toast = useStore((s) => s.toast)
  const { all, loaded, reload, put } = useAllMemories()

  // Link externo (chip da tool, extração, painel) → caminho da coleção/memória; o foco é consumido.
  useEffect(() => {
    if (!focus || (focus.memoryId && !loaded)) return
    const m = focus.memoryId ? all.find((x) => x.id === focus.memoryId) : undefined
    if (m) setPath([m.collectionId, m.id])
    else {
      if (focus.memoryId) toast('Esta memória não existe mais (pode ter sido apagada).', 'info')
      setPath(focus.collectionId ? [focus.collectionId] : [])
    }
    useStore.setState({ memoryFocus: null })
  }, [focus, loaded, all, setPath, toast])

  // Memória movida para outra coleção: o caminho acompanha.
  const [colSeg, memSeg] = path
  useEffect(() => {
    const m = memSeg ? all.find((x) => x.id === memSeg) : undefined
    if (m && m.collectionId !== colSeg) setPath([m.collectionId, m.id])
  }, [colSeg, memSeg, all, setPath])

  const refresh = (): void => {
    reload()
    void loadCols()
  }
  const nav: Nav = {
    home: () => setPath([]),
    collection: (id) => setPath([id]),
    memory: (m) => {
      if (!all.some((x) => x.id === m.id)) put(m)
      setPath([m.collectionId, m.id])
    }
  }

  const memoryPage = (m: Memory): PageNode => ({
    id: m.id,
    title: m.title,
    render: () => (
      <MemoryDetail key={m.id} memory={m} cols={cols} all={all} nav={nav} onChanged={refresh} />
    )
  })
  const collectionPage = (c: MemoryCollection): PageNode => ({
    id: c.id,
    title: c.name,
    render: () => (
      <CollectionView key={c.id} collection={c} all={all} nav={nav} onChanged={refresh} />
    ),
    child: (id) => {
      const m = all.find((x) => x.id === id)
      return m ? memoryPage(m) : loaded ? null : loadingPage(id)
    }
  })
  const root = buildPages(settingsTabShape('memory'), {
    '': {
      help: (
        <>
          Coleções globais, cada uma de uma categoria. Os chats e as personas escolhem quais o
          modelo lê e em qual ele grava (seção <strong className="text-fg">Memória</strong> das
          configurações do chat e da persona). Tudo o que você edita aqui vale para todos.
        </>
      ),
      links: 'none',
      render: () => <Home cols={cols} all={all} nav={nav} onChanged={refresh} />,
      child: (id) => {
        const c = cols.find((x) => x.id === id)
        return c ? collectionPage(c) : cols.length ? null : loadingPage(id)
      }
    }
  })!
  return <SettingsPages root={root} />
}

function SearchBox({
  value,
  onChange,
  placeholder,
  className
}: {
  value: string
  onChange: (v: string) => void
  placeholder: string
  className?: string
}): React.JSX.Element {
  return (
    <div className={cn('relative', className)}>
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-subtle" />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && value) {
            e.stopPropagation()
            onChange('')
          }
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        className="field h-9 pr-9 pl-9 text-[13px]"
      />
      {value && (
        <IconButton
          size="xs"
          label="Limpar busca"
          onClick={() => onChange('')}
          className="absolute top-1/2 right-1.5 -translate-y-1/2"
        >
          <X />
        </IconButton>
      )}
    </div>
  )
}

// ---------------- início: categorias e coleções ----------------

function Home({
  cols,
  all,
  nav,
  onChanged
}: {
  cols: MemoryCollection[]
  all: Memory[]
  nav: Nav
  onChanged: () => void
}): React.JSX.Element {
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState<MemoryCategory | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const results = query.trim() ? all.filter((m) => matchesMemory(m, query)) : null

  return (
    <div data-testid="memory-settings" className="animate-fade-in space-y-6">
      <SearchBox value={query} onChange={setQuery} placeholder="Buscar em todas as memórias" />

      {results ? (
        <div data-testid="memory-search-results">
          <div className="mb-2 px-0.5 text-[13px] text-subtle">
            {results.length} {results.length === 1 ? 'resultado' : 'resultados'}
          </div>
          <MemoryRows list={results} cols={cols} all={all} onOpen={nav.memory} showCollection />
        </div>
      ) : (
        <>
          {MEMORY_CATEGORIES.map((cat) => {
            const Icon = CATEGORY_ICON[cat]
            const list = sharedCollections(cols, cat)
            return (
              // uma categoria = um card agrupado com uma linha por coleção (DESIGN §7); "Nova
              // coleção" no cabeçalho; criar/editar abre a linha do formulário dentro do card
              <section key={cat} data-testid={`memory-settings-cat-${cat}`} className="space-y-2">
                <div className="flex items-center gap-2 px-0.5">
                  <Icon className="size-4 shrink-0 text-subtle" strokeWidth={1.75} />
                  <h3 className="shrink-0 text-[15px] leading-[22px] font-semibold text-fg">
                    {MEMORY_CATEGORY_LABELS[cat]}
                  </h3>
                  <span className="min-w-0 truncate text-[13px] text-subtle">
                    {MEMORY_CATEGORY_HINTS[cat]}
                  </span>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="ml-auto"
                    icon={<Plus className="size-3.5" />}
                    onClick={() => setCreating(cat)}
                  >
                    Nova coleção
                  </Button>
                </div>
                <div className="group-card">
                  {list.map((c) =>
                    editing === c.id ? (
                      <CollectionForm
                        key={c.id}
                        category={cat}
                        collection={c}
                        onDone={(saved) => {
                          setEditing(null)
                          if (saved) onChanged()
                        }}
                      />
                    ) : (
                      <CollectionRow
                        key={c.id}
                        collection={c}
                        onOpen={() => nav.collection(c.id)}
                        onEdit={() => setEditing(c.id)}
                        onDeleted={onChanged}
                      />
                    )
                  )}
                  {list.length === 0 && creating !== cat && (
                    <p className="settings-row text-[13px] text-subtle">Nenhuma coleção.</p>
                  )}
                  {creating === cat && (
                    <CollectionForm
                      category={cat}
                      onDone={(saved) => {
                        setCreating(null)
                        if (saved) onChanged()
                      }}
                    />
                  )}
                </div>
              </section>
            )
          })}
        </>
      )}
    </div>
  )
}

function CollectionRow({
  collection: c,
  onOpen,
  onEdit,
  onDeleted
}: {
  collection: MemoryCollection
  onOpen: () => void
  onEdit: () => void
  onDeleted: () => void
}): React.JSX.Element {
  const [confirm, setConfirm] = useState(false)
  const run = useStore((s) => s.run)
  const n = c.count ?? 0
  // linha do card agrupado: o botão de abrir cobre a linha (1º botão — os e2e contam com isso);
  // editar/apagar aparecem no hover por cima; apagar confirma no lugar
  return (
    <div
      data-testid={`memory-collection-${c.id}`}
      className="settings-row group flex-row! items-center gap-3 hover:bg-hover"
      onMouseLeave={() => setConfirm(false)}
    >
      <button
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-3 text-left outline-none after:absolute after:inset-0 focus-visible:after:ring-[1.5px] focus-visible:after:ring-subtle focus-visible:after:ring-inset"
      >
        <CollectionIcon collection={c} size="md" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[14px] leading-5 text-fg">{c.name}</span>
          <span className="mt-0.5 block truncate text-[13px] leading-[18px] text-subtle">
            {c.description || <span className="text-faint">Sem descrição</span>}
          </span>
        </span>
        <span className="shrink-0 text-[13px] text-subtle tabular-nums">
          {n} {n === 1 ? 'memória' : 'memórias'}
        </span>
      </button>
      <div
        className={cn(
          'relative z-10 flex items-center gap-0.5 group-hover:opacity-100 focus-within:opacity-100',
          !confirm && 'opacity-0'
        )}
      >
        {confirm ? (
          <span className="flex items-center gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
              Cancelar
            </Button>
            <Button
              size="sm"
              variant="danger"
              onClick={() =>
                void run(async () => {
                  await api.memory.deleteCollection(c.id)
                  onDeleted()
                }, 'Erro ao apagar a coleção')
              }
            >
              {n ? `Apagar com ${n} ${n === 1 ? 'memória' : 'memórias'}?` : 'Apagar?'}
            </Button>
          </span>
        ) : (
          <>
            <IconButton size="sm" label={`Editar ${c.name}`} onClick={onEdit}>
              <Pencil />
            </IconButton>
            <IconButton
              size="sm"
              label={`Apagar ${c.name}`}
              className="hover:text-danger"
              onClick={() => setConfirm(true)}
            >
              <Trash2 />
            </IconButton>
          </>
        )}
      </div>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-faint" />
    </div>
  )
}

function CollectionForm({
  category,
  collection,
  onDone
}: {
  category: MemoryCategory
  collection?: MemoryCollection
  onDone: (saved: boolean) => void
}): React.JSX.Element {
  const run = useStore((s) => s.run)
  const [name, setName] = useState(collection?.name ?? '')
  const [description, setDescription] = useState(collection?.description ?? '')
  const [icon, setIcon] = useState<string | null>(collection?.icon ?? null)
  const [iconsOpen, setIconsOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const save = async (): Promise<void> => {
    const n = name.trim()
    if (!n) return
    setSaving(true)
    const ok = await run(
      () =>
        collection
          ? api.memory.updateCollection(collection.id, {
              name: n,
              description: description.trim(),
              icon
            })
          : api.memory.createCollection({
              category,
              name: n,
              description: description.trim(),
              icon
            }),
      collection ? 'Erro ao salvar a coleção' : 'Erro ao criar a coleção'
    )
    setSaving(false)
    if (ok) onDone(true)
  }
  return (
    <form
      data-testid="memory-collection-form"
      className="settings-row animate-fade-in gap-2 py-3!"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-label="Escolher ícone"
          aria-expanded={iconsOpen}
          onClick={() => setIconsOpen((o) => !o)}
          className="press rounded-lg outline-none hover:brightness-110 focus-visible:ring-[1.5px] focus-visible:ring-subtle"
        >
          <CollectionIcon collection={{ icon, category }} size="md" />
        </button>
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              onDone(false)
            }
          }}
          placeholder={`Nome — ex.: ${category === 'areas' ? 'Projeto TCC' : category === 'people' ? 'Família' : 'Pessoal'}`}
          aria-label="Nome da coleção"
          maxLength={MEMORY_LIMITS.collectionName}
          className="field h-8 min-w-0 flex-1 text-[13px]"
        />
      </div>
      {iconsOpen && (
        <div className="space-y-1.5 py-1">
          <IconPicker value={icon ?? ''} onChange={(v) => setIcon(v || null)} />
          {icon && (
            <Button size="sm" variant="ghost" className="-ml-2.5" onClick={() => setIcon(null)}>
              Usar o ícone da categoria
            </Button>
          )}
        </div>
      )}
      <input
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        placeholder="Descrição — vai no índice para o modelo saber o que há aqui"
        aria-label="Descrição da coleção"
        maxLength={MEMORY_LIMITS.collectionDescription}
        className="field h-8 text-[13px]"
      />
      <div className="flex justify-end gap-2 pt-0.5">
        <Button size="sm" variant="ghost" onClick={() => onDone(false)}>
          Cancelar
        </Button>
        <Button size="sm" variant="primary" type="submit" loading={saving} disabled={!name.trim()}>
          {collection ? 'Salvar' : 'Criar coleção'}
        </Button>
      </div>
    </form>
  )
}

// ---------------- coleção: lista de memórias ----------------

function CollectionView({
  collection: c,
  all,
  nav,
  onChanged
}: {
  collection: MemoryCollection
  all: Memory[]
  nav: Nav
  onChanged: () => void
}): React.JSX.Element {
  const cols = useStore((s) => s.memoryCollections)
  const run = useStore((s) => s.run)
  const [query, setQuery] = useState('')
  const [editing, setEditing] = useState(false)
  const [creating, setCreating] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [found, setFound] = useState<Memory[] | null>(null)
  const own = useMemo(
    () => all.filter((m) => m.collectionId === c.id).sort((a, b) => b.updatedAt - a.updatedAt),
    [all, c.id]
  )

  // Busca: o FTS do main (memory.list com query); cai no filtro local se falhar.
  useEffect(() => {
    const q = query.trim()
    if (!q) return
    let alive = true
    const t = setTimeout(() => {
      api.memory
        .list({ collectionId: c.id, query: q })
        .then((l) => alive && setFound(l))
        .catch(() => alive && setFound(own.filter((m) => matchesMemory(m, q))))
    }, 180)
    return () => {
      alive = false
      clearTimeout(t)
    }
  }, [query, c.id, own])
  const list = query.trim() ? (found ?? own.filter((m) => matchesMemory(m, query))) : own

  return (
    <div data-testid="memory-collection-view" className="animate-fade-in">
      {editing ? (
        <div className="group-card">
          <CollectionForm
            category={c.category}
            collection={c}
            onDone={(saved) => {
              setEditing(false)
              if (saved) onChanged()
            }}
          />
        </div>
      ) : (
        <div className="flex items-center gap-3" onMouseLeave={() => setConfirm(false)}>
          <CollectionIcon
            collection={c}
            size="md"
            className="size-9 rounded-xl [&_svg]:size-[18px]"
          />
          <div className="min-w-0 flex-1">
            <p className="text-[14px] leading-5 text-fg">
              {c.description || <span className="text-subtle">Sem descrição</span>}
            </p>
            <p className="mt-0.5 text-[13px] leading-[18px] text-subtle">
              {MEMORY_CATEGORY_LABELS[c.category]} · {own.length}{' '}
              {own.length === 1 ? 'memória' : 'memórias'}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {confirm ? (
              <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
                Cancelar
              </Button>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                icon={<Pencil className="size-3.5" />}
                onClick={() => setEditing(true)}
              >
                Editar
              </Button>
            )}
            {confirm ? (
              <Button
                size="sm"
                variant="danger"
                onClick={() =>
                  void run(async () => {
                    await api.memory.deleteCollection(c.id)
                    onChanged()
                    nav.home()
                  }, 'Erro ao apagar a coleção')
                }
              >
                Apagar coleção
                {own.length ? ` e ${own.length} ${own.length === 1 ? 'memória' : 'memórias'}` : ''}?
              </Button>
            ) : (
              <IconButton
                size="sm"
                label="Apagar coleção"
                className="hover:text-danger"
                onClick={() => setConfirm(true)}
              >
                <Trash2 />
              </IconButton>
            )}
          </div>
        </div>
      )}

      <div className="mt-5 flex items-center gap-2">
        <SearchBox
          value={query}
          onChange={setQuery}
          placeholder="Buscar nesta coleção"
          className="min-w-0 flex-1"
        />
        <Button
          size="lg"
          variant="secondary"
          icon={<Plus className="size-3.5" />}
          onClick={() => setCreating(true)}
        >
          Nova memória
        </Button>
      </div>
      {creating && (
        <NewMemoryForm
          collectionId={c.id}
          onDone={(m) => {
            setCreating(false)
            if (m) {
              onChanged()
              nav.memory(m)
            }
          }}
        />
      )}
      <div className="mt-3">
        {list.length === 0 ? (
          <div className="group-card">
            <p className="settings-row text-[13px] text-subtle">
              {query.trim() ? 'Nada encontrado.' : 'Nenhuma memória nesta coleção.'}
            </p>
          </div>
        ) : (
          <MemoryRows list={list} cols={cols} all={all} onOpen={nav.memory} />
        )}
      </div>
    </div>
  )
}

function MemoryRows({
  list,
  cols,
  all,
  onOpen,
  showCollection
}: {
  list: Memory[]
  cols: MemoryCollection[]
  all: Memory[]
  onOpen: (m: Memory) => void
  showCollection?: boolean
}): React.JSX.Element {
  return (
    // card agrupado com divisor recuado (DESIGN §7), não `divide-y` de ponta a ponta
    <div className="group-card">
      {list.map((m) => {
        const supersededBy = all.find((x) => x.supersedesId === m.id)
        const col = showCollection ? cols.find((c) => c.id === m.collectionId) : undefined
        return (
          <button
            key={m.id}
            type="button"
            data-testid={`memory-row-${m.id}`}
            onClick={() => onOpen(m)}
            className="settings-row group w-full flex-row! items-start gap-3 text-left outline-none hover:bg-hover focus-visible:bg-hover"
          >
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5">
                <span className="truncate text-[14px] leading-5 text-fg">{m.title}</span>
                {m.pinned && (
                  <Tip label="Sempre carregar (vai no índice com os tópicos)">
                    <Pin className="size-3.5 shrink-0 text-accent-strong" />
                  </Tip>
                )}
                {supersededBy && <Chip>substituída</Chip>}
              </span>
              <span className="mt-0.5 block truncate text-[13px] leading-[18px] text-subtle">
                {plainMemoryText(m.summary, all) || <span className="text-faint">Sem resumo</span>}
              </span>
              {col && (
                <span className="mt-0.5 block truncate text-[12px] text-faint">
                  {MEMORY_CATEGORY_LABELS[col.category]} · {col.name}
                </span>
              )}
            </span>
            <span className="shrink-0 pt-0.5 text-[12px] text-faint">
              Atualizado {memoryDate(m.updatedAt)}
            </span>
          </button>
        )
      })}
    </div>
  )
}

function Counter({ text, max }: { text: string; max: number }): React.JSX.Element {
  const c = counter(text, max)
  return (
    <span
      data-testid="memory-counter"
      className={cn(
        'shrink-0 text-[12px] tabular-nums',
        c.over ? 'text-danger' : c.near ? 'text-warning' : 'text-faint'
      )}
    >
      {c.label}
    </span>
  )
}

function NewMemoryForm({
  collectionId,
  onDone
}: {
  collectionId: string
  onDone: (m: Memory | null) => void
}): React.JSX.Element {
  const run = useStore((s) => s.run)
  const [title, setTitle] = useState('')
  const [summary, setSummary] = useState('')
  const [saving, setSaving] = useState(false)
  const t = cleanField(title, MEMORY_LIMITS.title, true)
  const s = cleanField(summary, MEMORY_LIMITS.summary)
  const valid = t !== null && s !== null
  return (
    <form
      data-testid="memory-new-form"
      className="card mt-3 animate-fade-in p-3"
      onSubmit={(e) => {
        e.preventDefault()
        if (!valid) return
        setSaving(true)
        void run(
          () => api.memory.create({ collectionId, title: t, summary: s, facts: [] }),
          'Erro ao criar a memória'
        ).then((m) => {
          setSaving(false)
          if (m) onDone(m)
        })
      }}
    >
      <div className="flex items-center gap-2">
        <input
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation()
              onDone(null)
            }
          }}
          placeholder="Título — ex.: Trabalho atual"
          aria-label="Título da memória"
          className="field h-8 min-w-0 flex-1 text-[13px]"
        />
        <Counter text={title} max={MEMORY_LIMITS.title} />
      </div>
      <div className="mt-2 flex items-start gap-2">
        <AutoTextarea
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
          placeholder="Resumo de uma linha (vai no índice)"
          aria-label="Resumo da memória"
          minRows={1}
          maxRows={4}
          className="field min-w-0 flex-1 text-[12.5px]"
        />
        <Counter text={summary} max={MEMORY_LIMITS.summary} />
      </div>
      <div className="mt-2.5 flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={() => onDone(null)}>
          Cancelar
        </Button>
        <Button size="sm" variant="primary" type="submit" loading={saving} disabled={!valid}>
          Criar memória
        </Button>
      </div>
    </form>
  )
}

// ---------------- detalhe da memória ----------------

/** Texto com `[[slug]]` virando link para a memória (slug desconhecido fica como texto). */
function MemoryText({
  text,
  all,
  onOpen
}: {
  text: string
  all: Memory[]
  onOpen: (m: Memory) => void
}): React.JSX.Element {
  return (
    <>
      {splitMemoryLinks(text).map((seg, i) => {
        if ('text' in seg) return <span key={i}>{seg.text}</span>
        const target = all.find((m) => m.slug === seg.slug)
        return target ? (
          <button
            key={i}
            type="button"
            data-testid="memory-link"
            onClick={(e) => {
              e.stopPropagation()
              onOpen(target)
            }}
            className="text-accent-strong underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
          >
            {seg.label === seg.slug ? target.title : seg.label}
          </button>
        ) : (
          <span key={i} className="text-subtle underline decoration-dotted underline-offset-2">
            {seg.label}
          </span>
        )
      })}
    </>
  )
}

/** Campo editável no lugar: clique para editar; Enter salva, Esc cancela; contador com o limite. */
function InlineEdit({
  value,
  max,
  onSave,
  label,
  multiline,
  required,
  placeholder,
  className,
  inputClassName,
  children
}: {
  value: string
  max: number
  onSave: (v: string) => Promise<boolean> | boolean
  label: string
  multiline?: boolean
  required?: boolean
  placeholder?: string
  className?: string
  inputClassName?: string
  /** Exibição (padrão: o próprio texto). */
  children?: ReactNode
}): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(value)
  const cancelled = useRef(false)
  const commit = async (): Promise<void> => {
    if (cancelled.current) {
      cancelled.current = false
      return
    }
    const v = cleanField(text, max, required)
    if (v === null) return // inválido: continua editando (contador vermelho)
    if (v === value.trim()) return setEditing(false)
    if (await onSave(v)) setEditing(false)
  }
  if (!editing)
    return (
      <div
        role="button"
        tabIndex={0}
        aria-label={`Editar ${label}`}
        onClick={() => {
          setText(value)
          setEditing(true)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            setText(value)
            setEditing(true)
          }
        }}
        className={cn(
          'group/edit -mx-1.5 cursor-text rounded-md px-1.5 py-0.5 hover:bg-hover',
          className
        )}
      >
        {value ? (children ?? value) : <span className="text-faint">{placeholder}</span>}
        <Pencil className="ml-1.5 inline size-3 text-faint opacity-0 transition-opacity group-hover/edit:opacity-100" />
      </div>
    )
  const common = {
    autoFocus: true,
    value: text,
    'aria-label': label,
    placeholder,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setText(e.target.value),
    onBlur: () => void commit(),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault()
        void commit()
      }
      if (e.key === 'Escape') {
        e.stopPropagation()
        cancelled.current = true
        setEditing(false)
      }
    }
  }
  return (
    <div className="flex items-start gap-2">
      {multiline ? (
        <AutoTextarea
          {...common}
          minRows={1}
          maxRows={6}
          className={cn('field min-w-0 flex-1', inputClassName)}
        />
      ) : (
        <input {...common} className={cn('field min-w-0 flex-1', inputClassName)} />
      )}
      <span className="pt-2">
        <Counter text={text} max={max} />
      </span>
    </div>
  )
}

function MemoryDetail({
  memory: m,
  cols,
  all,
  nav,
  onChanged
}: {
  memory: Memory
  cols: MemoryCollection[]
  all: Memory[]
  nav: Nav
  onChanged: () => void
}): React.JSX.Element {
  const run = useStore((s) => s.run)
  const chats = useStore((s) => s.chats)
  const openChat = useStore((s) => s.openChat)
  const setSettingsOpen = useStore((s) => s.setSettingsOpen)
  const [confirm, setConfirm] = useState(false)
  const [adding, setAdding] = useState('')
  const [editingFact, setEditingFact] = useState<number | null>(null)
  const col = cols.find((c) => c.id === m.collectionId)
  const supersedes = m.supersedesId ? all.find((x) => x.id === m.supersedesId) : undefined
  const supersededBy = all.find((x) => x.supersedesId === m.id)
  const chat = m.updatedByChatId ? chats.find((c) => c.id === m.updatedByChatId) : undefined
  const targets = moveTargets(m, cols)
  const colLabel = (id: string): string => {
    const c = cols.find((x) => x.id === id)
    return c ? c.name : 'coleção apagada'
  }

  const save = async (patch: MemoryPatch, label = 'Erro ao salvar a memória'): Promise<boolean> => {
    const r = await run(() => api.memory.update(m.id, patch), label)
    if (r) onChanged()
    return !!r
  }
  const setFacts = (facts: string[]): Promise<boolean> => save({ facts })
  const addFact = async (): Promise<void> => {
    const f = cleanField(adding, MEMORY_LIMITS.fact, true)
    if (f === null || !canAddFact(m.facts)) return
    if (await setFacts([...m.facts, f])) setAdding('')
  }

  return (
    <div data-testid="memory-detail" className="animate-fade-in">
      <div className="flex items-start gap-2" onMouseLeave={() => setConfirm(false)}>
        <div className="min-w-0 flex-1">
          <InlineEdit
            value={m.title}
            max={MEMORY_LIMITS.title}
            required
            label="título"
            onSave={(title) => save({ title })}
            className="text-[15px] leading-[22px] font-semibold"
            inputClassName="h-9 text-[15px] font-semibold"
          />
        </div>
        {confirm && (
          <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
            Cancelar
          </Button>
        )}
        {confirm ? (
          <Button
            size="sm"
            variant="danger"
            onClick={() =>
              void run(async () => {
                await api.memory.delete(m.id)
                onChanged()
                if (col) nav.collection(col.id)
                else nav.home()
              }, 'Erro ao apagar a memória')
            }
          >
            Apagar memória?
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            className="hover:text-danger"
            icon={<Trash2 className="size-3.5" />}
            onClick={() => setConfirm(true)}
          >
            Apagar
          </Button>
        )}
      </div>

      <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-subtle">
        <span data-testid="memory-updated">
          Última atualização: {memoryDate(m.updatedAt)} · {UPDATED_BY_LABEL[m.updatedBy]}
        </span>
        {m.updatedByChatId && (
          <>
            <span className="text-faint">·</span>
            {chat ? (
              <button
                type="button"
                onClick={() => {
                  setSettingsOpen(false)
                  void openChat(chat.id)
                }}
                className="inline-flex items-center gap-0.5 text-accent-strong hover:underline"
              >
                em “{chat.title || 'Novo chat'}” <ArrowUpRight className="size-3" />
              </button>
            ) : (
              <span className="text-faint">em um chat apagado</span>
            )}
          </>
        )}
      </div>

      {(supersedes || supersededBy || m.supersedesId) && (
        <div className="mt-2 space-y-1 text-[12px]">
          {m.supersedesId && (
            <p data-testid="memory-supersedes" className="text-subtle">
              Substitui:{' '}
              {supersedes ? (
                <button
                  type="button"
                  onClick={() => nav.memory(supersedes)}
                  className="text-accent-strong hover:underline"
                >
                  {supersedes.title}
                </button>
              ) : (
                <span className="text-faint">memória apagada</span>
              )}
              {supersedes && (
                <span className="text-faint"> · em {colLabel(supersedes.collectionId)}</span>
              )}
            </p>
          )}
          {supersededBy && (
            <p data-testid="memory-superseded-by" className="text-subtle">
              Substituída por:{' '}
              <button
                type="button"
                onClick={() => nav.memory(supersededBy)}
                className="text-accent-strong hover:underline"
              >
                {supersededBy.title}
              </button>
              <span className="text-faint">
                {' '}
                · em {colLabel(supersededBy.collectionId)} — onde as duas coleções estão ativas, o
                modelo vê só a substituta
              </span>
            </p>
          )}
        </div>
      )}

      <DetailLabel>Resumo</DetailLabel>
      <InlineEdit
        value={m.summary}
        max={MEMORY_LIMITS.summary}
        label="resumo"
        multiline
        placeholder="Sem resumo — clique para escrever"
        onSave={(summary) => save({ summary })}
        className="text-[14px] leading-relaxed text-fg"
        inputClassName="text-[14px] leading-relaxed"
      >
        <MemoryText text={m.summary} all={all} onOpen={nav.memory} />
      </InlineEdit>

      <DetailLabel
        aside={
          <span
            data-testid="memory-facts-count"
            className={cn(
              'text-[12px] tabular-nums',
              canAddFact(m.facts) ? 'text-faint' : 'text-warning'
            )}
          >
            {m.facts.length}/{MEMORY_LIMITS.facts}
          </span>
        }
      >
        Detalhes
      </DetailLabel>
      <ul data-testid="memory-facts" className="space-y-0.5">
        {m.facts.map((f, i) => (
          <li key={`${i}:${f}`} className="group/fact flex items-start gap-2">
            <span className="mt-[11px] size-1 shrink-0 rounded-full bg-subtle" />
            <div className="min-w-0 flex-1">
              {editingFact === i ? (
                <FactEditor
                  initial={f}
                  onCancel={() => setEditingFact(null)}
                  onSave={async (v) => {
                    if (await setFacts(replaceFact(m.facts, i, v))) setEditingFact(null)
                  }}
                />
              ) : (
                <p
                  className="cursor-text rounded-md px-1 py-0.5 text-[14px] leading-relaxed text-fg hover:bg-hover"
                  onClick={() => setEditingFact(i)}
                >
                  <MemoryText text={f} all={all} onOpen={nav.memory} />
                </p>
              )}
            </div>
            {editingFact !== i && (
              <div className="flex shrink-0 items-center opacity-0 group-hover/fact:opacity-100 focus-within:opacity-100">
                <FactBtn
                  label="Subir"
                  disabled={i === 0}
                  onClick={() => void setFacts(moveFact(m.facts, i, -1))}
                >
                  <ArrowUp />
                </FactBtn>
                <FactBtn
                  label="Descer"
                  disabled={i === m.facts.length - 1}
                  onClick={() => void setFacts(moveFact(m.facts, i, 1))}
                >
                  <ArrowDown />
                </FactBtn>
                <FactBtn label="Editar" onClick={() => setEditingFact(i)}>
                  <Pencil />
                </FactBtn>
                <FactBtn
                  label="Remover"
                  danger
                  onClick={() => void setFacts(removeFact(m.facts, i))}
                >
                  <X />
                </FactBtn>
              </div>
            )}
          </li>
        ))}
        {m.facts.length === 0 && (
          <li className="px-1 text-[13px] text-subtle">Nenhum detalhe ainda.</li>
        )}
      </ul>
      {canAddFact(m.facts) ? (
        <form
          className="mt-1.5 flex items-center gap-2 pl-3"
          onSubmit={(e) => {
            e.preventDefault()
            void addFact()
          }}
        >
          <Plus className="size-4 shrink-0 text-faint" />
          <input
            value={adding}
            onChange={(e) => setAdding(e.target.value)}
            placeholder="Adicionar detalhe — use [[slug]] para citar outra memória"
            aria-label="Novo detalhe"
            className="field h-8 min-w-0 flex-1 px-2.5 py-0 text-[13px]"
          />
          {adding && <Counter text={adding} max={MEMORY_LIMITS.fact} />}
        </form>
      ) : (
        <p className="mt-1.5 pl-3 text-[13px] text-subtle">
          Limite de {MEMORY_LIMITS.facts} detalhes — junte ou remova algum para adicionar.
        </p>
      )}

      {/* opções da memória num card agrupado (DESIGN §7), sem divisor de ponta a ponta */}
      <SettingsGroup className="mt-6">
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-1.5">
              Sempre carregar
              <HelpTip label="Sempre carregar">
                Vai no índice com os detalhes completos (não só título e resumo)
              </HelpTip>
            </span>
          }
          control={
            <Switch
              checked={m.pinned}
              label="Sempre carregar"
              onChange={(pinned) => void save({ pinned })}
            />
          }
        />
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-1.5">
              Coleção
              <HelpTip label="Coleção">Mover só entre coleções da mesma categoria.</HelpTip>
              <Chip tip="Categoria da memória">{MEMORY_CATEGORY_LABELS[m.category]}</Chip>
            </span>
          }
          control={
            <Select<string>
              label="Mover para a coleção"
              value={m.collectionId}
              className="w-[220px]"
              menuMinWidth={220}
              onChange={(collectionId) =>
                collectionId !== m.collectionId &&
                void save({ collectionId }, 'Erro ao mover a memória')
              }
              options={[...(col ? [col] : []), ...targets].map((c) => ({
                value: c.id,
                label: c.name,
                description: c.id === m.collectionId ? 'atual' : undefined
              }))}
            />
          }
        />
      </SettingsGroup>
    </div>
  )
}

function DetailLabel({
  children,
  aside
}: {
  children: ReactNode
  aside?: ReactNode
}): React.JSX.Element {
  return (
    <div className="mt-6 mb-2 flex items-center gap-2 px-0.5">
      <span className="text-[13px] font-medium text-subtle">{children}</span>
      {aside && <span className="ml-auto">{aside}</span>}
    </div>
  )
}

function FactBtn({
  label,
  onClick,
  disabled,
  danger,
  children
}: {
  label: string
  onClick: () => void
  disabled?: boolean
  danger?: boolean
  children: ReactNode
}): React.JSX.Element {
  return (
    <IconButton
      size="xs"
      label={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(danger && 'hover:text-danger')}
    >
      {children}
    </IconButton>
  )
}

function FactEditor({
  initial,
  onSave,
  onCancel
}: {
  initial: string
  onSave: (v: string) => void
  onCancel: () => void
}): React.JSX.Element {
  const [text, setText] = useState(initial)
  const v = cleanField(text, MEMORY_LIMITS.fact, true)
  return (
    <div className="flex items-start gap-2">
      <AutoTextarea
        autoFocus
        value={text}
        aria-label="Editar detalhe"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault()
            if (v !== null) onSave(v)
          }
          if (e.key === 'Escape') {
            e.stopPropagation()
            onCancel()
          }
        }}
        minRows={1}
        maxRows={5}
        className="field min-w-0 flex-1 py-1.5 text-[14px] leading-relaxed"
      />
      <span className="flex shrink-0 flex-col items-end gap-1 pt-1.5">
        <Counter text={text} max={MEMORY_LIMITS.fact} />
        <span className="flex gap-1">
          <Button size="sm" variant="ghost" onClick={onCancel}>
            Cancelar
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={v === null}
            onClick={() => v !== null && onSave(v)}
          >
            Salvar
          </Button>
        </span>
      </span>
    </div>
  )
}
