// Painel de arquivo — coluna entre o chat e o painel de configurações: [LISTA | CHAT | ARQUIVO |
// CONFIGS]. Mostra o arquivo ativo do chat (present_file / aba Arquivos) com a fonte de bytes do
// chat (lib/fileSources: local; remota no controle remoto — baixa do host com progresso, sem
// "Mostrar na pasta", com "Salvar como…"; trocar de arquivo/chat cancela). Ações pela extensão +
// sistema (resourceActions): executável deste sistema → "Executar…" (confirmação no main); de
// outro sistema → só "Mostrar na pasta" / "Salvar como…" + nota. Divisor redimensionável
// (arrastar, ←/→, Home/End, duplo clique = padrão), fechar (X / Esc com o foco no painel).
// Ver SPEC → "Visualizador de arquivos (present_file)".
import {
  CircleAlert,
  Copy,
  Check,
  Download,
  ExternalLink,
  FolderOpen,
  Maximize,
  MonitorSmartphone,
  Play,
  RefreshCw,
  ShieldAlert,
  WifiOff,
  X,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react'
import type { Chat } from '@shared/types'
import type { ViewerText } from '@shared/ipc'
import { VIEWER_LIMITS } from '@shared/fileViewer'
import { headingSlug, pathBaseName, resolveMarkdownLink } from '@shared/openFile'
import { cn, formatBytes } from '../../lib/format'
import {
  resourceActions,
  sourcesFor,
  type FileOpenResult,
  type ViewerResource
} from '../../lib/fileSources'
import { errorMessage } from '../../lib/api'
import { useStore, VIEWER_DEFAULT_WIDTH, type ActiveFile } from '../../store'
import { useHostInfo } from '../sync/hooks'
import { Button, IconButton, Spinner, Switch } from '../ui/controls'
import { Splitter } from '../ui/Splitter'
import { Tip } from '../ui/Tooltip'
import { Markdown } from '../chat/Markdown'
import { contributeCtx } from '../../lib/contextMenu'
import { fileIcon } from './fileIcons'
import { stepZoom, VIEWER_MIN_WIDTH } from './viewerLayout'

/** null = ajustar (imagem/PDF: cabe no painel); número = escala (1 = 100%). */
type Zoom = number | null

// ---------------- conteúdo ----------------

/** Texto do recurso (markdown/código/texto). */
function useText(resource: ViewerResource): { text: ViewerText | null; error: string | null } {
  const [state, setState] = useState<{ text: ViewerText | null; error: string | null }>({
    text: null,
    error: null
  })
  useEffect(() => {
    const ctl = new AbortController()
    resource
      .readText(ctl.signal)
      .then((text) => !ctl.signal.aborted && setState({ text, error: null }))
      .catch((e) => !ctl.signal.aborted && setState({ text: null, error: errorMessage(e) }))
    return () => ctl.abort()
  }, [resource])
  return state
}

function TruncatedNote({ size, onOpen }: { size: number; onOpen?: () => void }): React.JSX.Element {
  return (
    // alerta (DESIGN §5 `.alert`) com margem dentro do corpo, sem faixa nem borda; gruda no topo
    // com um respiro opaco da folha por trás (o texto rola por baixo)
    <div data-testid="viewer-truncated" className="sticky top-0 z-[1] bg-bg px-3 pt-3 pb-1">
      <div className="alert alert-warning items-center py-2 pr-2">
        <CircleAlert />
        <span className="min-w-0 flex-1">
          Arquivo grande ({formatBytes(size)}): mostrando só os primeiros{' '}
          {formatBytes(VIEWER_LIMITS.textMaxBytes)}.
        </span>
        {onOpen && (
          <Button size="sm" variant="ghost" onClick={onOpen}>
            Abrir no app
          </Button>
        )}
      </div>
    </div>
  )
}

function CodeView({ text, language }: { text: string; language?: string }): React.JSX.Element {
  const [html, setHtml] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    if (!language || text.length > VIEWER_LIMITS.highlightMaxChars) return
    void import('highlight.js/lib/common').then(({ default: hljs }) => {
      if (!alive || !hljs.getLanguage(language)) return
      // highlight.js escapa o texto: o HTML só contém os <span class="hljs-…"> dele
      setHtml(hljs.highlight(text, { language, ignoreIllegals: true }).value)
    })
    return () => {
      alive = false
    }
  }, [text, language])
  return (
    <pre className="hljs min-w-max !bg-transparent px-4 py-3 font-mono text-[12.5px] leading-[1.6]">
      {html != null ? (
        <code data-testid="viewer-code" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <code data-testid="viewer-code">{text}</code>
      )}
    </pre>
  )
}

/** Rola até o título cujo slug (estilo GitHub) é a âncora, dentro do markdown do link. */
function scrollToAnchor(el: HTMLElement, anchor: string): boolean {
  let want = anchor
  try {
    want = decodeURIComponent(anchor)
  } catch {
    /* como veio */
  }
  want = headingSlug(want)
  const root = el.closest('.md') ?? document
  for (const h of root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'))
    if (headingSlug(h.textContent ?? '') === want) {
      h.scrollIntoView({ block: 'start', behavior: 'smooth' })
      return true
    }
  return false
}

function TextKinds({
  resource,
  zoom,
  onOpenExternal,
  onOpenLinked
}: {
  resource: ViewerResource
  zoom: number
  onOpenExternal?: () => void
  /** Link relativo do markdown → abre o arquivo no visualizador. */
  onOpenLinked?: (path: string) => void
}): React.JSX.Element {
  const { text, error } = useText(resource)
  const { kind, language } = resource.info
  const resolveImage = useCallback((src: string) => resource.assetUrl(src), [resource])
  // links do markdown: outro arquivo (relativo à pasta deste) abre aqui; `#âncora` rola até o título;
  // com esquema (https:, mailto:) segue o padrão
  const onLink = useCallback(
    (href: string, el: HTMLAnchorElement): boolean => {
      const r = resolveMarkdownLink(resource.info.path, href)
      if (!r || r.kind === 'external') return false
      if (r.kind === 'anchor') {
        scrollToAnchor(el, r.anchor)
        return true
      }
      if (!onOpenLinked) return false
      onOpenLinked(r.path)
      return true
    },
    [resource, onOpenLinked]
  )
  if (error)
    return <Problem icon={CircleAlert} title="Não foi possível ler o arquivo" text={error} />
  if (!text) return <Loading />
  const asMarkdown = kind === 'markdown' && text.content.length <= VIEWER_LIMITS.markdownMaxChars
  return (
    <div className="min-h-full">
      {text.truncated && <TruncatedNote size={text.size} onOpen={onOpenExternal} />}
      <div style={{ zoom }} data-testid="viewer-zoomable">
        {asMarkdown ? (
          <div className="mx-auto max-w-[820px] px-6 py-5">
            <Markdown text={text.content} resolveImage={resolveImage} onLink={onLink} />
          </div>
        ) : kind === 'code' ? (
          <CodeView text={text.content} language={language} />
        ) : (
          <pre
            data-testid="viewer-text"
            className="px-4 py-3 font-mono text-[12.5px] leading-[1.6] whitespace-pre-wrap text-fg"
          >
            {text.content}
          </pre>
        )}
      </div>
    </div>
  )
}

/** Imagem: ajustar (padrão) ou escala; arrastar move quando maior que o painel. */
function ImageView({
  url,
  name,
  zoom,
  onZoom,
  onFitScale
}: {
  url: string
  name: string
  zoom: Zoom
  onZoom: (z: Zoom) => void
  /** Escala real no modo Ajustar (o +/− partem dela). */
  onFitScale: (scale: number) => void
}): React.JSX.Element {
  const box = useRef<HTMLDivElement>(null)
  const pan = useRef<{ x: number; y: number; l: number; t: number } | null>(null)
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const el = box.current
    if (!el || zoom != null || !natural) return
    const measure = (): void => {
      const img = el.querySelector('img')
      if (img && natural.w) onFitScale(img.clientWidth / natural.w)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [zoom, natural, onFitScale])
  if (failed)
    return <Problem icon={CircleAlert} title="Não foi possível mostrar a imagem" text={name} />
  return (
    <div
      ref={box}
      data-testid="viewer-image-box"
      className={cn(
        // xadrez de transparência: o tom do texto em baixa opacidade sobre a folha (serve aos dois esquemas)
        'h-full w-full overflow-auto bg-[repeating-conic-gradient(var(--color-hover)_0_25%,transparent_0_50%)] bg-[length:20px_20px]',
        zoom != null && 'cursor-grab touch-none active:cursor-grabbing'
      )}
      onWheel={(e) => {
        if (!(e.ctrlKey || e.metaKey)) return
        e.preventDefault()
        const cur =
          zoom ??
          (natural ? (box.current?.querySelector('img')?.clientWidth ?? natural.w) / natural.w : 1)
        onZoom(stepZoom(cur, e.deltaY < 0 ? 1 : -1))
      }}
      onPointerDown={(e) => {
        const el = box.current
        if (zoom == null || !el || e.button !== 0) return
        // sem seleção de texto nem arrastar nativo brigando com o arrasto (a rolagem automática da
        // seleção perto da borda puxava para o outro lado)
        e.preventDefault()
        pan.current = { x: e.clientX, y: e.clientY, l: el.scrollLeft, t: el.scrollTop }
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={(e) => {
        const el = box.current
        if (!pan.current || !el) return
        el.scrollLeft = pan.current.l - (e.clientX - pan.current.x)
        el.scrollTop = pan.current.t - (e.clientY - pan.current.y)
      }}
      onPointerUp={() => (pan.current = null)}
      onPointerCancel={() => (pan.current = null)}
      onLostPointerCapture={() => (pan.current = null)}
    >
      <div
        className={cn(
          'flex min-h-full min-w-full',
          zoom == null ? 'h-full items-center justify-center' : 'w-max'
        )}
      >
        <img
          src={url}
          alt={name}
          draggable={false}
          data-testid="viewer-image"
          onLoad={(e) => {
            const img = e.currentTarget
            setNatural({ w: img.naturalWidth, h: img.naturalHeight })
            if (zoom == null && img.naturalWidth) onFitScale(img.clientWidth / img.naturalWidth)
          }}
          onError={() => setFailed(true)}
          // ampliada menor que o painel: centralizada (margem automática; maior, começa do canto)
          className={cn(
            'select-none',
            zoom == null ? 'max-h-full max-w-full object-contain' : 'm-auto shrink-0'
          )}
          style={
            zoom != null && natural
              ? { width: natural.w * zoom, height: natural.h * zoom, maxWidth: 'none' }
              : undefined
          }
        />
      </div>
    </div>
  )
}

/** HTML: iframe isolado (sandbox SEM allow-same-origin → origem opaca); scripts só com o toggle. */
function HtmlView({
  url,
  name,
  zoom,
  scripts
}: {
  url: string
  name: string
  zoom: number
  scripts: boolean
}): React.JSX.Element {
  return (
    // a página é desenhada como num navegador: tela clara mesmo no tema escuro
    <div className="h-full w-full overflow-hidden bg-[color:Canvas] [color-scheme:light]">
      <iframe
        key={scripts ? 'js' : 'nojs'}
        data-testid="viewer-html"
        title={name}
        src={url}
        sandbox={scripts ? 'allow-scripts' : ''}
        referrerPolicy="no-referrer"
        className="origin-top-left border-0"
        style={{
          width: `${100 / zoom}%`,
          height: `${100 / zoom}%`,
          transform: `scale(${zoom})`
        }}
      />
    </div>
  )
}

/** PDF: visualizador nativo do Chromium (páginas, zoom, busca). Zoom da barra = parâmetros do PDF. */
function PdfView({
  url,
  name,
  zoom
}: {
  url: string
  name: string
  zoom: Zoom
}): React.JSX.Element {
  const frag = zoom == null ? '#view=Fit' : `#zoom=${Math.round(zoom * 100)}`
  return (
    <iframe
      key={frag}
      data-testid="viewer-pdf"
      title={name}
      src={url + frag}
      className="h-full w-full border-0 bg-surface"
    />
  )
}

function Loading({
  label = 'Carregando…',
  progress
}: {
  label?: string
  /** 0..1 (download do host em pedaços); ausente = só o spinner. */
  progress?: number
}): React.JSX.Element {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2.5 text-[13px] text-subtle">
      <div className="flex items-center gap-2">
        <Spinner /> {label}
      </div>
      {progress != null && (
        <div
          role="progressbar"
          aria-label="Baixando do host"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
          data-testid="viewer-progress"
          className="h-1 w-48 overflow-hidden rounded-full bg-hover"
        >
          <div
            className="h-full rounded-full bg-accent transition-[width] duration-150"
            style={{ width: `${Math.min(100, Math.round(progress * 100))}%` }}
          />
        </div>
      )}
    </div>
  )
}

function Problem({
  icon: Icon,
  title,
  text,
  children
}: {
  icon: typeof CircleAlert
  title: string
  text?: React.ReactNode
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <div
      data-testid="viewer-problem"
      className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center"
    >
      <span className="icon-tile" data-size="lg">
        <Icon />
      </span>
      <div className="mt-1 text-[14px] font-medium text-fg">{title}</div>
      {text && <div className="max-w-[340px] text-[13px] break-words text-subtle">{text}</div>}
      {children && <div className="mt-2 flex flex-wrap justify-center gap-2">{children}</div>}
    </div>
  )
}

/**
 * Tipo sem visualização: nome, tamanho, tipo + "Mostrar local…" / "Salvar como…" / "Abrir arquivo"
 * ou "Executar…" (executável deste sistema); executável de outro sistema → a nota, sem abrir/rodar.
 */
function Unsupported({
  resource,
  onFolder,
  onSaveAs,
  onExternal,
  onRun,
  note,
  reason = 'Este tipo de arquivo não tem pré-visualização.'
}: {
  resource: ViewerResource
  onFolder?: () => void
  onSaveAs?: () => void
  onExternal?: () => void
  onRun?: () => void
  note?: string
  /** Por que não há prévia (padrão: o tipo não tem). */
  reason?: string
}): React.JSX.Element {
  const { name, size, typeLabel } = resource.info
  const { icon: Icon, tone } = fileIcon(name, 'binary')
  return (
    <div
      data-testid="viewer-unsupported"
      className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center"
    >
      <span className="flex size-14 items-center justify-center rounded-card bg-surface">
        <Icon className={cn('size-7', tone)} />
      </span>
      <div className="max-w-full">
        <div className="truncate text-[14px] font-medium text-fg">{name}</div>
        <div className="mt-0.5 text-[12px] text-faint tabular-nums">
          {typeLabel} · {formatBytes(size)}
        </div>
        <div data-testid="viewer-unsupported-reason" className="mt-2 text-[13px] text-subtle">
          {reason}
        </div>
        {note && (
          <div
            data-testid="viewer-exec-note"
            className="mt-2 flex items-center justify-center gap-1.5 text-[13px] text-warning"
          >
            <ShieldAlert className="size-3.5 shrink-0" /> {note}
          </div>
        )}
      </div>
      {/* ações empilhadas na mesma largura (o primário por último) */}
      <div className="mt-1 flex w-full max-w-[280px] flex-col gap-2 [&>button]:w-full">
        {onFolder && (
          <Button icon={<FolderOpen className="size-3.5" />} onClick={onFolder}>
            Mostrar local do arquivo no explorador
          </Button>
        )}
        {onSaveAs && (
          <Button icon={<Download className="size-3.5" />} onClick={onSaveAs}>
            Salvar como…
          </Button>
        )}
        {onExternal && (
          <Button
            variant="primary"
            icon={<ExternalLink className="size-3.5" />}
            onClick={onExternal}
          >
            Abrir arquivo
          </Button>
        )}
        {onRun && (
          <Button variant="primary" icon={<Play className="size-3.5" />} onClick={onRun}>
            Executar…
          </Button>
        )}
      </div>
    </div>
  )
}

/**
 * Vídeo: controles nativos, ajustado ao painel (local: clearchat-file:// com Range; remoto: blob).
 * Codec/contêiner que o Chromium não toca → `fallback` (o "sem prévia" com abrir/salvar).
 */
function VideoView({
  url,
  name,
  fallback
}: {
  url: string
  name: string
  fallback: React.ReactNode
}): React.JSX.Element {
  const [failed, setFailed] = useState(false)
  if (failed) return <>{fallback}</>
  return (
    <div
      data-testid="viewer-video-box"
      className="flex h-full w-full items-center justify-center bg-frame"
    >
      <video
        data-testid="viewer-video"
        src={url}
        controls
        preload="metadata"
        aria-label={name}
        onError={() => setFailed(true)}
        className="h-full w-full object-contain"
      />
    </div>
  )
}

function CopyPath({ path }: { path: string }): React.JSX.Element {
  const [done, setDone] = useState(false)
  return (
    <IconButton
      label={done ? 'Copiado' : 'Copiar caminho'}
      size="sm"
      onClick={() =>
        void navigator.clipboard.writeText(path).then(() => {
          setDone(true)
          setTimeout(() => setDone(false), 1400)
        })
      }
    >
      {done ? <Check className="text-success" /> : <Copy />}
    </IconButton>
  )
}

// ---------------- painel ----------------

export function FileViewerPane({
  chat,
  file,
  maxWidth
}: {
  chat: Chat
  file: ActiveFile
  /** Largura máxima disponível (o chat mantém um mínimo). */
  maxWidth: number
}): React.JSX.Element {
  const width = useStore((s) => s.viewerWidth)
  const setWidth = useStore((s) => s.setViewerWidth)
  const closeFile = useStore((s) => s.closeFile)
  const reloadFile = useStore((s) => s.reloadFile)
  const mentionFile = useStore((s) => s.mentionFile)
  const openFile = useStore((s) => s.openFile)
  const run = useStore((s) => s.run)
  const host = useHostInfo(chat.id)
  const source = sourcesFor(chat.id, host?.mode).file
  const [state, setState] = useState<{ key: string; result: FileOpenResult | null }>({
    key: '',
    result: null
  })
  const [progressOf, setProgress] = useState<{
    key: string
    loaded: number
    total?: number
  } | null>(null)
  const [zoom, setZoom] = useState<Zoom>(null)
  const [fitScale, setFitScale] = useState(1)
  const [scripts, setScripts] = useState(false)

  const key = `${JSON.stringify(file.target)}#${file.nonce}`
  // novo arquivo → zoom padrão e scripts desligados (reload mantém)
  const targetKey = JSON.stringify(file.target)
  const [prevTarget, setPrevTarget] = useState(targetKey)
  if (prevTarget !== targetKey) {
    setPrevTarget(targetKey)
    setZoom(null)
    setScripts(false)
  }

  useEffect(() => {
    const ctl = new AbortController()
    let res: ViewerResource | null = null
    void source
      .open(file.target, {
        signal: ctl.signal,
        onProgress: (loaded, total) => !ctl.signal.aborted && setProgress({ key, loaded, total })
      })
      .then((r) => {
        if (r.ok) res = r.resource
        if (!ctl.signal.aborted) setState({ key, result: r })
        else if (r.ok) r.resource.dispose()
      })
    return () => {
      ctl.abort()
      res?.dispose()
    }
  }, [key, file.target, source])

  const result = state.key === key ? state.result : null
  const progress = progressOf?.key === key ? progressOf : null
  const resource = result?.ok ? result.resource : null
  const kind = resource?.info.kind
  const fitKind = kind === 'image' || kind === 'pdf'
  const effZoom: number = zoom ?? 1
  // ações conforme as capacidades da fonte (remota: sem "Mostrar na pasta"; com "Salvar como…") e a
  // classe do arquivo (executável deste sistema: "Executar…" no lugar de "Abrir no app")
  const acts = resourceActions(source, resource)
  const openExternal = acts.openExternal
    ? () => void run(() => acts.openExternal!(), 'Não foi possível abrir o arquivo')
    : undefined
  const showInFolder = acts.showInFolder
    ? () => void run(() => acts.showInFolder!(), 'Não foi possível mostrar a pasta')
    : undefined
  // link de um markdown para outro arquivo: abre no visualizador (como pela aba Arquivos)
  const openLinked = (path: string): void =>
    openFile(chat.id, { chatId: chat.id, source: 'browse', path }, path, pathBaseName(path))
  const saveAs = acts.saveAs
    ? () => void run(() => acts.saveAs!(), 'Não foi possível salvar o arquivo')
    : undefined
  const runFile = acts.run
    ? () => void run(() => acts.run!(), 'Não foi possível executar o arquivo')
    : undefined
  const zoomable = !!resource && kind !== 'binary' && kind !== 'video'

  // do modo Ajustar, +/− partem da escala real (imagem) — não de 100%
  const base = (z: Zoom): number => z ?? (kind === 'image' ? fitScale : 1)
  const zoomIn = (): void => setZoom((z) => stepZoom(base(z), 1))
  const zoomOut = (): void => setZoom((z) => stepZoom(base(z), -1))
  const reset = (): void => setZoom(fitKind ? 1 : null)

  const onKeyDown = (e: ReactKeyboardEvent): void => {
    const mod = e.ctrlKey || e.metaKey
    if (e.key === 'Escape' && !mod) {
      e.stopPropagation()
      closeFile(chat.id)
    } else if (mod && zoomable && (e.key === '=' || e.key === '+')) {
      e.preventDefault()
      zoomIn()
    } else if (mod && zoomable && e.key === '-') {
      e.preventDefault()
      zoomOut()
    } else if (mod && zoomable && e.key === '0') {
      e.preventDefault()
      setZoom(null)
    }
  }

  const max = Math.max(VIEWER_MIN_WIDTH, maxWidth)
  const shown = Math.min(max, Math.max(VIEWER_MIN_WIDTH, width))
  const { icon: Icon, tone } = fileIcon(file.name, kind)
  const pct = zoom == null ? (fitKind ? 'Ajustar' : '100%') : `${Math.round(zoom * 100)}%`

  let body: React.ReactNode
  if (!result) {
    body = (
      <Loading
        label={
          progress
            ? `${source.id === 'remote' ? 'Baixando do host' : 'Carregando'}… ${formatBytes(progress.loaded)}${progress.total ? ` de ${formatBytes(progress.total)}` : ''}`
            : source.id === 'remote'
              ? 'Buscando no host…'
              : 'Carregando…'
        }
        progress={progress?.total ? progress.loaded / progress.total : undefined}
      />
    )
  } else if (!result.ok) {
    body =
      result.reason === 'remote' ? (
        <Problem
          icon={MonitorSmartphone}
          title={`Arquivo no ${result.deviceName ?? 'outro dispositivo'}`}
          text={
            // fonte remota: o motivo (outro dispositivo que não o host, host/servidor antigo)
            source.id === 'remote' && result.message
              ? result.message
              : 'A pré-visualização só funciona no dispositivo onde o arquivo está.'
          }
        />
      ) : result.reason === 'host-offline' ? (
        <Problem icon={WifiOff} title="Host offline" text={result.message} />
      ) : result.reason === 'denied' ? (
        <Problem icon={ShieldAlert} title="Acesso negado" text={result.message} />
      ) : (
        <Problem
          icon={CircleAlert}
          title={result.reason === 'missing' ? 'Arquivo não encontrado' : 'Não foi possível abrir'}
          text={
            result.reason === 'error' && source.id === 'remote' && result.message ? (
              <>
                {result.message}
                <span className="mt-1 block font-mono text-[12px] text-faint">{file.path}</span>
              </>
            ) : (
              file.path
            )
          }
        >
          <Button
            size="sm"
            icon={<RefreshCw className="size-3.5" />}
            onClick={() => reloadFile(chat.id)}
          >
            Tentar de novo
          </Button>
        </Problem>
      )
  } else if (resource) {
    const url = resource.url
    const unsupported = (reason?: string): React.JSX.Element => (
      <Unsupported
        resource={resource}
        onFolder={showInFolder}
        onSaveAs={saveAs}
        onExternal={openExternal}
        onRun={runFile}
        note={acts.note}
        reason={reason}
      />
    )
    body =
      kind === 'image' && url ? (
        <ImageView
          url={url}
          name={resource.info.name}
          zoom={zoom}
          onZoom={setZoom}
          onFitScale={setFitScale}
        />
      ) : kind === 'pdf' && url ? (
        <PdfView url={url} name={resource.info.name} zoom={zoom} />
      ) : kind === 'html' && url ? (
        <HtmlView url={url} name={resource.info.name} zoom={effZoom} scripts={scripts} />
      ) : kind === 'video' ? (
        url ? (
          <VideoView
            url={url}
            name={resource.info.name}
            fallback={unsupported('O player embutido não toca este vídeo.')}
          />
        ) : (
          unsupported('Vídeo grande demais para tocar do host.')
        )
      ) : kind === 'binary' ? (
        unsupported()
      ) : (
        <TextKinds
          resource={resource}
          zoom={effZoom}
          onOpenExternal={openExternal}
          onOpenLinked={openLinked}
        />
      )
  }

  return (
    <aside
      data-testid="file-viewer"
      aria-label={`Arquivo: ${file.name}`}
      onKeyDown={onKeyDown}
      onContextMenu={(e) =>
        // botão direito: as mesmas ações da barra do painel (iframes de HTML/PDF têm o menu básico)
        contributeCtx(e, {
          copy: { fileCopyPath: resource?.info.path ?? file.path },
          run: {
            // a próxima mensagem menciona este arquivo (volta a mencionar depois do × do chip)
            fileMention: () => mentionFile(chat.id, file.path, file.name),
            fileRun: runFile,
            fileOpenExternal: openExternal,
            fileShowInFolder: showInFolder,
            fileSaveAs: saveAs
          }
        })
      }
      style={{ width: shown }}
      className="panel-in relative flex shrink-0 flex-col border-l border-border"
    >
      <Splitter
        width={shown}
        min={VIEWER_MIN_WIDTH}
        max={max}
        defaultWidth={VIEWER_DEFAULT_WIDTH}
        label="Redimensionar painel de arquivo"
        testId="viewer-splitter"
        onChange={setWidth}
      />
      <div className="flex h-10 shrink-0 items-center gap-1 pr-2 pl-4">
        <Icon className={cn('mr-1 size-4 shrink-0', tone)} />
        <Tip label={resource?.info.path ?? file.path} side="bottom">
          <span
            data-testid="viewer-name"
            className="min-w-0 flex-1 truncate text-[14px] font-medium text-fg"
          >
            {file.name}
          </span>
        </Tip>
        {resource && (
          <span className="shrink-0 text-[12px] text-faint tabular-nums">
            {formatBytes(resource.info.size)}
          </span>
        )}
        <CopyPath path={resource?.info.path ?? file.path} />
        <IconButton label="Recarregar" size="sm" onClick={() => reloadFile(chat.id)}>
          <RefreshCw />
        </IconButton>
        <IconButton
          label="Fechar painel de arquivo"
          shortcut="Esc"
          size="sm"
          onClick={() => closeFile(chat.id)}
        >
          <X />
        </IconButton>
      </div>
      {resource && (
        // barra do painel na escala dos cabeçalhos (40 px, ícones de 28); sem divisor — o painel de
        // arquivos ao lado também não tem
        <div className="flex h-10 shrink-0 items-center gap-1 pr-2 pl-3">
          {zoomable && (
            <div role="group" aria-label="Zoom" className="flex items-center gap-0.5">
              <IconButton label="Diminuir zoom" shortcut="Ctrl −" size="sm" onClick={zoomOut}>
                <ZoomOut />
              </IconButton>
              <Tip label={fitKind ? 'Tamanho real (100%)' : 'Restaurar 100%'}>
                <button
                  type="button"
                  data-testid="viewer-zoom"
                  onClick={reset}
                  className="h-7 min-w-12 rounded-lg px-1.5 text-[12px] font-medium text-muted tabular-nums hover:bg-hover hover:text-fg"
                >
                  {pct}
                </button>
              </Tip>
              <IconButton label="Aumentar zoom" shortcut="Ctrl +" size="sm" onClick={zoomIn}>
                <ZoomIn />
              </IconButton>
              {fitKind && (
                <IconButton
                  label="Ajustar ao painel"
                  size="sm"
                  active={zoom == null}
                  onClick={() => setZoom(null)}
                >
                  <Maximize />
                </IconButton>
              )}
            </div>
          )}
          {kind === 'html' && source.id === 'local' && (
            <label className="ml-2 flex items-center gap-2 text-[13px] text-muted">
              <Switch
                size="sm"
                checked={scripts}
                label="Permitir scripts (isolado)"
                onChange={setScripts}
              />
              Permitir scripts (isolado)
            </label>
          )}
          <span className="flex-1" />
          {acts.note && kind !== 'binary' && (
            <span
              data-testid="viewer-exec-note"
              className="mr-1 truncate text-[12px] text-warning"
              title={acts.note}
            >
              {acts.note}
            </span>
          )}
          {runFile && (
            <IconButton label="Executar…" size="sm" onClick={runFile}>
              <Play />
            </IconButton>
          )}
          {openExternal && (
            <IconButton label="Abrir no app" size="sm" onClick={openExternal}>
              <ExternalLink />
            </IconButton>
          )}
          {showInFolder && (
            <IconButton label="Mostrar na pasta" size="sm" onClick={showInFolder}>
              <FolderOpen />
            </IconButton>
          )}
          {saveAs && (
            <IconButton label="Salvar como…" size="sm" onClick={saveAs}>
              <Download />
            </IconButton>
          )}
        </div>
      )}
      <div
        data-testid="viewer-body"
        data-kind={kind}
        data-zoom={zoom == null ? 'fit' : String(zoom)}
        className={cn(
          'min-h-0 flex-1',
          kind === 'image' || kind === 'pdf' || kind === 'html' || kind === 'video'
            ? 'overflow-hidden'
            : 'overflow-auto'
        )}
      >
        {body}
      </div>
    </aside>
  )
}
