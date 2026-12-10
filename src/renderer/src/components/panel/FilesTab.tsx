import {
  ChevronRight,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderRoot,
  House,
  MonitorSmartphone,
  RefreshCw,
  WifiOff
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { isPathInside, joinPath, pathBaseName, pathSegments } from '@shared/openFile'
import type { Chat, DirEntry } from '@shared/types'
import { api } from '../../lib/api'
import { contributeCtx } from '../../lib/contextMenu'
import { resourceActions, sourcesFor } from '../../lib/fileSources'
import { cn, compactPath, formatBytes } from '../../lib/format'
import { useStore } from '../../store'
import { useChatEnv } from '../../lib/chatEnv'
import { hostHome } from '../../lib/hostEnv'
import { Button, IconButton, Spinner } from '../ui/controls'
import { Modal } from '../ui/layers'
import { RootInfo } from '../apiDocs'
import { useHostInfo } from '../sync/hooks'
import { fileIcon } from '../viewer/fileIcons'

type Crumb = { label: string; path: string }

/**
 * Breadcrumb de `path` a partir de `base` (nunca acima dela). Caminhos POSIX ou Windows: a
 * comparação e o separador vêm de @shared/openFile (com `/` fixo, uma raiz `C:\…` nunca tinha
 * subpasta "dentro" e o confinamento devolvia a aba à raiz a cada clique).
 */
function crumbsFrom(base: string, label: string, path: string): Crumb[] {
  const out = [{ label, path: base }]
  if (!isPathInside(path, base)) return out
  let cur = base
  for (const seg of pathSegments(path).segs.slice(pathSegments(base).segs.length)) {
    cur = joinPath(cur, seg)
    out.push({ label: seg, path: cur })
  }
  return out
}

function crumbs(path: string, home: string | null): Crumb[] {
  if (home && isPathInside(path, home)) return crumbsFrom(home, '~', path)
  const head = pathSegments(path).head || '/'
  return crumbsFrom(head, head, path)
}

/** Breadcrumb a partir do diretório raiz (nunca acima dele). */
const rootCrumbs = (path: string, root: string): Crumb[] =>
  crumbsFrom(root, pathBaseName(root) || root || '/', path)

/** `~` / `~/x` → home (o main expande ao listar: as entradas voltam com o caminho absoluto). */
const expandHome = (p: string, home: string | null): string =>
  home && (p === '~' || p.startsWith('~/')) ? (p === '~' ? home : joinPath(home, p.slice(2))) : p

/** Formulário inline "Nova pasta…": cria `parent/nome`. */
export function NewFolderForm({
  parent,
  onCreated,
  onCancel
}: {
  parent: string
  onCreated: (path: string) => void
  onCancel: () => void
}): React.JSX.Element {
  const homeDir = useStore((s) => s.homeDir)
  const run = useStore((s) => s.run)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const valid = !!name.trim() && !/[/\\]/.test(name) && name.trim() !== '.' && name.trim() !== '..'
  const create = async (): Promise<void> => {
    if (!valid || busy) return
    setBusy(true)
    const p = await run(() => api.fs.mkdir(joinPath(parent, name.trim())), 'Erro ao criar pasta')
    setBusy(false)
    if (p) onCreated(p)
  }
  // linha de entrada na própria lista (como o Renomear): uma caixa só, sem card em volta;
  // Enter cria, Esc cancela; os botões ficam na linha de baixo, à direita
  return (
    <div className="animate-fade-in px-2 pb-2">
      <div
        className={cn(
          'flex h-8 items-center gap-2 rounded-lg bg-surface px-2 ring-1 ring-inset',
          name && !valid ? 'ring-danger' : 'ring-border-strong focus-within:ring-subtle'
        )}
      >
        <FolderPlus className="size-4 shrink-0 text-subtle stroke-[1.75]" />
        <input
          autoFocus
          value={name}
          placeholder="nome-do-projeto"
          aria-label="Nome da nova pasta"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void create()
            }
            if (e.key === 'Escape') {
              e.stopPropagation()
              onCancel()
            }
          }}
          className="h-full min-w-0 flex-1 bg-transparent font-mono text-[12px] text-fg outline-none placeholder:text-faint"
        />
      </div>
      <div className="mt-1.5 flex items-center gap-1.5 pl-2">
        <span className="min-w-0 flex-1 truncate text-[12px] text-subtle" title={parent}>
          em <span className="font-mono">{compactPath(parent, homeDir, 40)}</span>
        </span>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancelar
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={!valid}
          loading={busy}
          onClick={() => void create()}
        >
          Criar
        </Button>
      </div>
    </div>
  )
}

/** Nome válido para renomear (um segmento, sem barras, nem "." nem ".."). */
const validName = (n: string): boolean =>
  // eslint-disable-next-line no-control-regex
  !!n.trim() && !/[/\\\u0000]/.test(n) && n.trim() !== '.' && n.trim() !== '..'

/** Campo inline de "Renomear" no lugar do nome (Enter/fora salva, Esc cancela). */
function RenameField({
  entry,
  onDone
}: {
  entry: DirEntry
  onDone: (name: string | null) => void
}): React.JSX.Element {
  const [name, setName] = useState(entry.name)
  const commit = (): void =>
    onDone(validName(name) && name.trim() !== entry.name ? name.trim() : null)
  return (
    <input
      autoFocus
      value={name}
      aria-label={`Novo nome de ${entry.name}`}
      data-testid="files-rename-input"
      onFocus={(e) => {
        // seleciona só o nome, sem a extensão (como os gerenciadores de arquivo)
        const dot = entry.isDir ? -1 : entry.name.lastIndexOf('.')
        e.target.setSelectionRange(0, dot > 0 ? dot : entry.name.length)
      }}
      onChange={(e) => setName(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          commit()
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          onDone(null)
        }
      }}
      data-invalid={!validName(name) || undefined}
      className="peer h-full min-w-0 flex-1 bg-transparent font-mono text-[12px] text-fg outline-none"
    />
  )
}

export function FilesTab({ chat }: { chat: Chat }): React.JSX.Element {
  const homeDir = useStore((s) => s.homeDir)
  const patchConfig = useStore((s) => s.patchConfig)
  const run = useStore((s) => s.run)
  const tick = useStore((s) => s.fsTick[chat.id] ?? 0)
  // fonte da listagem: local, ou a do HOST no controle remoto (lib/fileSources → remoteFiles)
  const host = useHostInfo(chat.id)
  const dirSource = sourcesFor(chat.id, host?.mode).dir
  const remoteMode = dirSource.id === 'remote'
  // controle remoto: raiz e confinamento são os do chat NO HOST (vêm com a listagem)
  const [remoteRoot, setRemoteRoot] = useState<{ root: string; confine: boolean } | null>(null)
  const root = remoteMode ? (remoteRoot?.root ?? host?.hostCwd?.path ?? '') : chat.config.cwd
  const confine = remoteMode ? (remoteRoot?.confine ?? true) : chat.config.confineToRoot !== false
  const [dir, setDir] = useState(root)
  const [reload, setReload] = useState(0)
  const [creating, setCreating] = useState(false)
  const [listing, setListing] = useState<{
    dir: string
    entries?: DirEntry[]
    error?: string
    offline?: boolean
    truncated?: boolean
  } | null>(null)
  const active = useStore((s) => s.viewer[chat.id])
  const openFile = useStore((s) => s.openFile)
  const mentionFile = useStore((s) => s.mentionFile)
  const fileMoved = useStore((s) => s.fileMoved)
  // clique num `@pasta/` de uma mensagem: a aba vem até a pasta pedida
  const nav = useStore((s) => s.filesNav[chat.id])
  const [navSeen, setNavSeen] = useState(nav?.n ?? 0)
  if (nav && nav.n !== navSeen) {
    setNavSeen(nav.n)
    setDir(nav.dir)
  }
  /** Entrada em "Renomear" (campo inline) / pedindo confirmação para excluir. */
  const [renaming, setRenaming] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<DirEntry | null>(null)
  const [busyDelete, setBusyDelete] = useState(false)
  const [prevRoot, setPrevRoot] = useState(root)
  if (prevRoot !== root) {
    setPrevRoot(root)
    setDir(root)
  }
  const [prevMode, setPrevMode] = useState(remoteMode)
  if (prevMode !== remoteMode) {
    setPrevMode(remoteMode)
    setRemoteRoot(null)
  }
  // controle remoto (1.28.0): "~" é a home do HOST (a deste computador não vale lá)
  const { env } = useChatEnv()
  const shownHome = remoteMode ? hostHome(env) : homeDir
  // Confinado: a navegação nunca sobe acima da raiz.
  const rootAbs = remoteMode ? root : expandHome(root, homeDir)
  const shownDir = confine && !isPathInside(dir, rootAbs) ? root : dir
  // remota sem a raiz do host ainda: pede '' (o host responde com a raiz dele)
  const requestDir = remoteMode && !remoteRoot ? '' : shownDir

  useEffect(() => {
    const ctl = new AbortController()
    void dirSource.listDir(chat.id, requestDir, ctl.signal).then((r) => {
      if (ctl.signal.aborted) return
      if (r.ok && r.root !== undefined && dirSource.id === 'remote')
        setRemoteRoot((cur) =>
          cur && cur.root === r.root && cur.confine === (r.confine !== false)
            ? cur
            : { root: r.root!, confine: r.confine !== false }
        )
      setListing(
        r.ok
          ? {
              dir: requestDir === '' && r.root !== undefined ? r.dir : requestDir,
              entries: r.entries,
              truncated: r.truncated
            }
          : { dir: requestDir, error: r.message, offline: r.reason === 'host-offline' }
      )
    })
    return () => ctl.abort()
  }, [requestDir, tick, reload, dirSource, chat.id])
  const current =
    listing?.dir === requestDir || (remoteMode && listing?.dir === shownDir) ? listing : null
  const entries = current?.entries ?? null
  const error = current?.error ?? null
  const offline = !!current?.offline

  const sorted = useMemo(
    () =>
      entries
        ? [...entries].sort((a, b) =>
            a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1
          )
        : [],
    [entries]
  )

  /** Clique: abre no painel de arquivo (vira o arquivo ativo do chat). */
  const openInViewer = (e: DirEntry, path: string): void =>
    openFile(chat.id, { chatId: chat.id, source: 'browse', path }, path, e.name)
  /**
   * Duplo clique: abre no app padrão do sistema (remoto: cópia temporária); executável deste
   * sistema → "Executar…" (confirmação no main); de outro sistema → só avisa.
   */
  const openInApp = async (path: string): Promise<void> => {
    const fileSource = sourcesFor(chat.id, host?.mode).file
    if (!fileSource.capabilities.openNative) return
    const r = await fileSource.open({ chatId: chat.id, source: 'browse', path })
    if (!r.ok) {
      useStore.getState().toast(r.message, 'error')
      return
    }
    const acts = resourceActions(fileSource, r.resource)
    const open = acts.run ?? acts.openExternal
    if (open) await run(() => open(), 'Não foi possível abrir o arquivo')
    else if (acts.note) useStore.getState().toast(acts.note, 'info')
    r.resource.dispose()
  }

  const pick = async (): Promise<void> => {
    const d = await run(() => api.fs.pickDirectory(), 'Erro ao escolher pasta')
    if (d) {
      patchConfig(chat.id, { cwd: d })
      setDir(d)
    }
  }

  const parts = confine ? rootCrumbs(shownDir, rootAbs) : crumbs(shownDir, shownHome)

  /** Renomear: confinamento e "já existe" no main; o painel de arquivo e o chip acompanham. */
  const rename = async (e: DirEntry, path: string, name: string | null): Promise<void> => {
    setRenaming(null)
    if (!name) return
    const to = await run(
      () => api.fs.rename(chat.id, path, name),
      `Não foi possível renomear ${e.name}`
    )
    if (to) fileMoved(chat.id, path, to)
  }
  const confirmDelete = async (): Promise<void> => {
    if (!deleting) return
    const path = deleting.path
    setBusyDelete(true)
    const r = await run(
      () => api.fs.remove(chat.id, path),
      `Não foi possível excluir ${deleting.name}`
    )
    setBusyDelete(false)
    setDeleting(null)
    if (r) fileMoved(chat.id, path, null)
  }

  return (
    <div className="flex h-full flex-col">
      {/* raiz do chat: ícone de raiz + caminho (sem pílula "RAIZ"); sem divisor — hierarquia por espaço */}
      <div className="flex h-8 shrink-0 items-center gap-2 pr-2 pl-4">
        <FolderRoot aria-hidden className="size-4 shrink-0 text-accent-strong stroke-[1.75]" />
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted" title={root}>
          {compactPath(root, shownHome, 34)}
        </span>
        <RootInfo side="left" />
        <IconButton label="Recarregar" size="sm" onClick={() => setReload((n) => n + 1)}>
          <RefreshCw />
        </IconButton>
      </div>
      {remoteMode && (
        <div
          data-testid="files-remote"
          className="flex shrink-0 items-center gap-1.5 px-4 pb-1 text-[12px] text-subtle"
        >
          <MonitorSmartphone className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">
            Arquivos do {host?.host?.name ?? 'host'} — clique para visualizar (baixa pelo sync)
          </span>
        </div>
      )}

      {/* caminho atual + ações de pasta (ícones de 28 px com tooltip, DESIGN §4 "Painéis") */}
      <div className="flex shrink-0 items-start gap-1 pr-2 pl-3">
        <nav className="flex min-h-8 min-w-0 flex-1 flex-wrap items-center gap-0.5 py-1 text-[12px]">
          {parts.map((p, i) => (
            <span key={p.path} className="flex min-w-0 items-center gap-0.5">
              {i > 0 && <ChevronRight className="size-3 shrink-0 text-faint" />}
              <button
                type="button"
                onClick={() => setDir(p.path)}
                title={p.path}
                className={cn(
                  'flex h-6 min-w-0 items-center gap-1 rounded-md px-1 hover:bg-hover',
                  i === parts.length - 1 ? 'font-medium text-fg' : 'text-subtle hover:text-fg'
                )}
              >
                {p.label === '~' ? (
                  <House className="size-3.5" />
                ) : (
                  <span className="truncate">{p.label}</span>
                )}
              </button>
            </span>
          ))}
        </nav>
        {!remoteMode && (
          <div className="flex shrink-0 items-center gap-0.5 py-0.5">
            <IconButton
              label="Usar como raiz"
              size="sm"
              disabled={shownDir === root}
              onClick={() => patchConfig(chat.id, { cwd: shownDir })}
            >
              <FolderInput />
            </IconButton>
            <IconButton label="Escolher pasta…" size="sm" onClick={() => void pick()}>
              <FolderOpen />
            </IconButton>
            <IconButton
              label="Nova pasta…"
              size="sm"
              active={creating}
              onClick={() => setCreating((v) => !v)}
            >
              <FolderPlus />
            </IconButton>
          </div>
        )}
      </div>
      {creating && !remoteMode && (
        <NewFolderForm
          parent={shownDir}
          onCancel={() => setCreating(false)}
          onCreated={(p) => {
            setCreating(false)
            setDir(p)
            setReload((n) => n + 1)
          }}
        />
      )}

      <div className="scroll-fade-top min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {!entries && !error && (
          <div className="flex items-center gap-2 px-2 py-2 text-[13px] text-subtle">
            <Spinner /> Carregando…
          </div>
        )}
        {error &&
          (offline ? (
            <div className="flex items-center gap-2 px-2 py-2 text-[13px] text-subtle">
              <WifiOff className="size-4 shrink-0" /> Host offline — {error}
            </div>
          ) : (
            <div className="px-2 py-2 text-[13px] text-danger">{error}</div>
          ))}
        {entries && sorted.length === 0 && (
          <div className="px-2.5 py-6 text-center text-[13px] text-subtle">Pasta vazia</div>
        )}
        {current?.truncated && (
          <div className="px-2 py-1.5 text-[12px] text-subtle">
            Pasta grande: mostrando só as primeiras {sorted.length} entradas.
          </div>
        )}
        {sorted.map((e) => {
          const path = e.path || joinPath(shownDir, e.name)
          const isActive = !e.isDir && active?.path === path
          const { icon: FIcon } = fileIcon(e.name)
          const icon = e.isDir ? (
            <Folder
              className="size-4 shrink-0 text-accent-strong stroke-[1.75]"
              fill="currentColor"
              fillOpacity={0.15}
            />
          ) : (
            <FIcon
              className={cn('size-4 shrink-0 stroke-[1.75]', isActive ? 'text-fg' : 'text-subtle')}
            />
          )
          if (renaming === path)
            return (
              <div
                key={path}
                data-testid="files-entry"
                data-renaming="true"
                // o campo É a linha: uma caixa só; nome inválido → anel danger
                className="flex h-8 w-full items-center gap-2 rounded-lg bg-surface px-2 ring-1 ring-border-strong ring-inset focus-within:ring-subtle has-[[data-invalid]]:ring-danger"
              >
                {icon}
                <RenameField entry={e} onDone={(name) => void rename(e, path, name)} />
              </div>
            )
          return (
            <button
              key={path}
              type="button"
              data-testid="files-entry"
              data-path={path}
              aria-current={isActive ? 'true' : undefined}
              title={
                e.isDir
                  ? undefined
                  : `${e.name} — clique para visualizar, duplo clique abre no app${remoteMode ? ' (baixa do host)' : ''}`
              }
              onClick={() => (e.isDir ? setDir(path) : openInViewer(e, path))}
              onDoubleClick={() => !e.isDir && void openInApp(path)}
              onContextMenu={(ev) =>
                // botão direito: mencionar no chat (arquivos), copiar caminho e — só com os arquivos
                // neste dispositivo (sem comando do protocolo para o host) — renomear / excluir
                contributeCtx(ev, {
                  copy: { fileCopyPath: path },
                  run: {
                    ...(e.isDir ? {} : { fileMention: () => mentionFile(chat.id, path, e.name) }),
                    ...(remoteMode
                      ? {}
                      : {
                          fileRename: () => setRenaming(path),
                          fileDelete: () => setDeleting({ ...e, path })
                        })
                  }
                })
              }
              className={cn(
                'group flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px]',
                isActive ? 'bg-surface text-fg' : 'hover:bg-hover'
              )}
            >
              {icon}
              <span
                className={cn(
                  'min-w-0 flex-1 truncate',
                  // ponto-arquivo: texto apagado (token), não opacidade
                  e.name.startsWith('.')
                    ? 'text-subtle'
                    : isActive || e.isDir
                      ? 'text-fg'
                      : 'text-muted'
                )}
              >
                {e.name}
              </span>
              {!e.isDir && (
                <span className="shrink-0 text-[12px] text-faint tabular-nums">
                  {formatBytes(e.size)}
                </span>
              )}
            </button>
          )
        })}
      </div>
      {deleting && (
        <Modal
          open
          onClose={() => setDeleting(null)}
          title={deleting.isDir ? 'Excluir pasta?' : 'Excluir arquivo?'}
          width={460}
          footer={
            <>
              <Button variant="ghost" onClick={() => setDeleting(null)}>
                Cancelar
              </Button>
              <Button
                variant="danger"
                loading={busyDelete}
                data-testid="files-delete-confirm"
                onClick={() => void confirmDelete()}
              >
                Excluir
              </Button>
            </>
          }
        >
          <p className="text-[13px] leading-relaxed text-muted" data-testid="files-delete-text">
            <span className="font-mono text-fg">{deleting.name}</span>
            {deleting.isDir ? ' e tudo o que está dentro dela' : ''} vai para a lixeira do sistema
            (dá para restaurar por lá).
          </p>
          <p className="mt-1 truncate font-mono text-[12px] text-faint" title={deleting.path}>
            {deleting.path}
          </p>
        </Modal>
      )}
    </div>
  )
}
