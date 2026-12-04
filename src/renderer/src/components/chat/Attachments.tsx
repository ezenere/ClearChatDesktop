// Anexos na UI: chips do composer, miniaturas/chips nas mensagens do usuário e lightbox.
import {
  ArrowUpRight,
  AudioLines,
  ChevronDown,
  FileText,
  FileType2,
  Lightbulb,
  TriangleAlert,
  X
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  attachmentUrl,
  formatSize,
  KIND_LABEL,
  textFileBody,
  type ModalitySupport
} from '@shared/attachments'
import type { AttachmentKind, AttachmentMeta, ContentPart } from '@shared/types'
import { cn } from '../../lib/format'
import type { PendingAttachment } from '../../store'
import { AttachmentApiInfo, SkillPartInfo } from '../apiDocs'
import { skillBlockBody, type SkillPartMeta } from '@shared/skills'
import { useStore } from '../../store'
import { Spinner } from '../ui/controls'
import { useEscapeLayer } from '../ui/escape'
import { Tip } from '../ui/Tooltip'

export function KindIcon({
  kind,
  className
}: {
  kind: AttachmentKind
  className?: string
}): React.JSX.Element {
  const Icon = kind === 'pdf' ? FileType2 : kind === 'audio' ? AudioLines : FileText
  return <Icon className={cn('size-4', className)} strokeWidth={1.75} />
}

const KIND_TINT: Record<AttachmentKind, string> = {
  image: 'text-accent-strong bg-accent-soft',
  pdf: 'text-danger/90 bg-danger/10',
  audio: 'text-success/90 bg-success/10',
  text: 'text-muted bg-white/[0.05]'
}

/** Escala máxima do lightbox (a mínima é a imagem inteira na tela). */
const LIGHTBOX_MAX = 8

/**
 * Lightbox: a imagem inteira na tela; roda amplia/reduz no ponto do cursor, arrastar move a imagem
 * ampliada (sem o arrastar nativo do navegador, que levava uma "cópia fantasma" da imagem), duplo
 * clique alterna inteira ↔ 2,5×. Esc ou clique fora (sem ter arrastado) fecha.
 */
export function Lightbox({
  src,
  name,
  onClose
}: {
  src: string
  name: string
  onClose: () => void
}): React.JSX.Element {
  useEscapeLayer(true, onClose)
  const [view, setView] = useState({ s: 1, x: 0, y: 0 })
  const img = useRef<HTMLImageElement>(null)
  const backdrop = useRef<HTMLDivElement>(null)
  const pan = useRef<{ px: number; py: number; x: number; y: number } | null>(null)
  const [panning, setPanning] = useState(false)
  /**
   * Deslocamento máximo: maior que a tela, as bordas da imagem não entram nela; menor, ela anda
   * dentro da tela sem sair (por eixo: |tamanho − tela| / 2).
   */
  const clampView = useCallback((s: number, x: number, y: number) => {
    const el = img.current
    if (!el || s <= 1) return { s: 1, x: 0, y: 0 }
    const mx = Math.abs(el.offsetWidth * s - window.innerWidth) / 2
    const my = Math.abs(el.offsetHeight * s - window.innerHeight) / 2
    return { s, x: Math.max(-mx, Math.min(mx, x)), y: Math.max(-my, Math.min(my, y)) }
  }, [])
  /** Nova escala (a partir da atual) mantendo parado o ponto da imagem sob (cx, cy). */
  const zoomAt = useCallback(
    (next: (s: number) => number, cx: number, cy: number): void =>
      setView((v) => {
        const el = img.current
        if (!el) return v
        const s = Math.max(1, Math.min(LIGHTBOX_MAX, next(v.s)))
        const r = el.getBoundingClientRect()
        // centro da imagem sem a transformação
        const dx = cx - (r.left + r.width / 2 - v.x)
        const dy = cy - (r.top + r.height / 2 - v.y)
        return clampView(s, dx - (s / v.s) * (dx - v.x), dy - (s / v.s) * (dy - v.y))
      }),
    [clampView]
  )
  // roda: listener nativo não passivo (o do React é passivo e não impede a rolagem por trás)
  useEffect(() => {
    const el = backdrop.current
    if (!el) return
    const wheel = (e: WheelEvent): void => {
      e.preventDefault()
      const step = Math.exp(-Math.max(-120, Math.min(120, e.deltaY)) * 0.0025)
      zoomAt((s) => s * step, e.clientX, e.clientY)
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [zoomAt])
  const zoomed = view.s > 1
  const endPan = (): void => {
    pan.current = null
    setPanning(false)
  }
  return createPortal(
    <div
      ref={backdrop}
      role="dialog"
      aria-label={name}
      data-testid="lightbox"
      className="no-drag fixed inset-0 z-[60] flex animate-fade-in items-center justify-center overflow-hidden bg-black/80 px-8 pt-8 pb-12 backdrop-blur-sm"
      onMouseDown={onClose}
    >
      <div className="animate-pop-in">
        <img
          ref={img}
          src={src}
          alt={name}
          draggable={false}
          data-testid="lightbox-image"
          data-scale={view.s}
          className={cn(
            'max-h-[86vh] max-w-full touch-none rounded-xl border border-white/10 object-contain shadow-modal select-none',
            zoomed ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'
          )}
          style={{
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})`,
            transition: panning ? 'none' : 'transform 90ms ease-out'
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => {
            if (zoomed) setView({ s: 1, x: 0, y: 0 })
            else zoomAt(() => 2.5, e.clientX, e.clientY)
          }}
          onPointerDown={(e) => {
            if (e.button !== 0 || !zoomed) return
            e.preventDefault()
            pan.current = { px: e.clientX, py: e.clientY, x: view.x, y: view.y }
            setPanning(true)
            e.currentTarget.setPointerCapture(e.pointerId)
          }}
          onPointerMove={(e) => {
            const p = pan.current
            if (!p) return
            setView((v) => clampView(v.s, p.x + e.clientX - p.px, p.y + e.clientY - p.py))
          }}
          onPointerUp={endPan}
          onPointerCancel={endPan}
          onLostPointerCapture={endPan}
        />
      </div>
      {/* no rodapé: a imagem ampliada não cobre o nome */}
      <span className="absolute bottom-3 left-1/2 z-10 max-w-[80vw] -translate-x-1/2 truncate rounded-md bg-black/55 px-2 py-0.5 text-xs text-muted">
        {name}
        {zoomed && (
          <span data-testid="lightbox-zoom" className="tabular-nums">
            {' '}
            · {Math.round(view.s * 100)}%
          </span>
        )}
      </span>
    </div>,
    document.body
  )
}

// ---------- composer ----------

export function ComposerAttachmentChip({
  item,
  support,
  onRemove
}: {
  item: PendingAttachment
  support?: ModalitySupport
  onRemove: () => void
}): React.JSX.Element {
  const info = item.info
  const [zoom, setZoom] = useState(false)
  const warn = support === 'unsupported' || support === 'unknown'
  return (
    <div
      data-attachment-chip={item.name}
      className={cn(
        'group/chip relative flex h-12 max-w-[240px] min-w-0 animate-pop-in items-center gap-2.5 rounded-xl border bg-elevated/80 py-1.5 pr-8 pl-1.5',
        warn ? 'border-warning/35' : 'border-border'
      )}
    >
      {info?.kind === 'image' ? (
        <button
          type="button"
          onClick={() => setZoom(true)}
          className="size-9 shrink-0 overflow-hidden rounded-lg border border-white/5 bg-bg"
          aria-label={`Ver ${item.name}`}
        >
          <img
            src={attachmentUrl(info.file)}
            alt=""
            draggable={false}
            className="size-full object-cover"
          />
        </button>
      ) : (
        <span
          className={cn(
            'flex size-9 shrink-0 items-center justify-center rounded-lg',
            info ? KIND_TINT[info.kind] : 'bg-white/[0.04] text-subtle'
          )}
        >
          {info ? <KindIcon kind={info.kind} /> : <Spinner />}
        </span>
      )}
      <div className="min-w-0 leading-tight">
        <div className="truncate text-[12.5px] text-fg/90" title={item.name}>
          {item.name}
        </div>
        <div className="flex items-center gap-1 text-[11px] text-subtle">
          {warn && <TriangleAlert className="size-3 text-warning" />}
          {info ? (
            <>
              {KIND_LABEL[info.kind]} · {formatSize(item.size)}
            </>
          ) : (
            'carregando…'
          )}
          {info && (
            <AttachmentApiInfo meta={info} openRouterParsed={support === 'parsed'} side="top" />
          )}
        </div>
      </div>
      <Tip label="Remover anexo">
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remover ${item.name}`}
          className="absolute top-1 right-1 rounded-md p-1 text-subtle opacity-70 transition-[opacity,color,background-color] group-hover/chip:opacity-100 hover:bg-hover hover:text-fg"
        >
          <X className="size-3.5" />
        </button>
      </Tip>
      {zoom && info && (
        <Lightbox src={attachmentUrl(info.file)} name={item.name} onClose={() => setZoom(false)} />
      )}
    </div>
  )
}

// ---------- mensagens ----------

function ImageThumb({ meta }: { meta: AttachmentMeta }): React.JSX.Element {
  const [zoom, setZoom] = useState(false)
  const [broken, setBroken] = useState(false)
  return (
    <div className="group/att relative">
      {broken ? (
        <div className="flex h-24 w-36 flex-col items-center justify-center gap-1 rounded-xl border border-danger/25 bg-danger/[0.05] px-2 text-center text-[11px] text-danger/90">
          <TriangleAlert className="size-4" />
          arquivo ausente
          <span className="w-full truncate text-subtle">{meta.name}</span>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setZoom(true)}
          aria-label={`Ampliar ${meta.name}`}
          className="block overflow-hidden rounded-xl border border-border bg-bg shadow-[0_4px_16px_-8px_rgb(0_0_0/0.6)] transition-[border-color,transform] hover:border-border-strong"
        >
          <img
            src={attachmentUrl(meta.file)}
            alt={meta.name}
            draggable={false}
            onError={() => setBroken(true)}
            className="max-h-44 max-w-[260px] min-w-16 object-contain"
          />
        </button>
      )}
      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center gap-1 rounded-b-xl bg-gradient-to-t from-black/75 to-transparent px-2 pt-5 pb-1 text-[10.5px] text-white/85 opacity-0 transition-opacity group-hover/att:opacity-100">
        <span className="min-w-0 flex-1 truncate">
          {meta.name} · {formatSize(meta.size)}
        </span>
        <span className="pointer-events-auto">
          <AttachmentApiInfo meta={meta} className="text-white/70" />
        </span>
      </div>
      {zoom && (
        <Lightbox src={attachmentUrl(meta.file)} name={meta.name} onClose={() => setZoom(false)} />
      )}
    </div>
  )
}

function FileChip({ meta, text }: { meta: AttachmentMeta; text?: string }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const body = text != null ? textFileBody(text) : null
  return (
    <div className={cn('min-w-0', open && 'w-full')}>
      <div className="flex h-11 max-w-[280px] items-center gap-2.5 rounded-xl border border-border bg-elevated/70 py-1.5 pr-2 pl-1.5">
        <span
          className={cn(
            'flex size-8 shrink-0 items-center justify-center rounded-lg',
            KIND_TINT[meta.kind]
          )}
        >
          <KindIcon kind={meta.kind} />
        </span>
        <div className="min-w-0 flex-1 leading-tight">
          <div className="truncate text-[12.5px] text-fg/90" title={meta.name}>
            {meta.name}
          </div>
          <div className="text-[11px] text-subtle">
            {KIND_LABEL[meta.kind]} · {formatSize(meta.size)}
            {meta.truncated ? ' · cortado' : ''}
          </div>
        </div>
        <AttachmentApiInfo meta={meta} />
        {body != null && (
          <Tip label={open ? 'Recolher' : 'Ver conteúdo'}>
            <button
              type="button"
              onClick={() => setOpen(!open)}
              aria-label={open ? 'Recolher' : 'Ver conteúdo'}
              className="rounded-md p-1 text-subtle hover:bg-hover hover:text-fg"
            >
              <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} />
            </button>
          </Tip>
        )}
      </div>
      {open && body != null && (
        <pre className="mt-1.5 max-h-72 animate-fade-in overflow-auto rounded-xl border border-border bg-bg/70 p-3 text-left font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-fg/85">
          {body}
        </pre>
      )}
    </div>
  )
}

/**
 * Anexos (e skills carregadas) de uma mensagem do usuário (acima do balão). `align="start"`: a tarefa
 * de um subagente com anexos (delegate_task `attachments`).
 */
export function MessageAttachments({
  parts,
  align = 'end'
}: {
  parts: ContentPart[]
  align?: 'start' | 'end'
}): React.JSX.Element | null {
  const items = parts.filter((p) => p._attachment || (p.type === 'text' && p._skill))
  if (!items.length) return null
  return (
    <div
      className={cn(
        'flex max-w-[85%] flex-wrap gap-2',
        align === 'end' ? 'justify-end' : 'justify-start'
      )}
      data-message-attachments
    >
      {items.map((p, i) => {
        if (p.type === 'text' && p._skill)
          return <SkillPartCard key={i} meta={p._skill} text={p.text} />
        const meta = p._attachment!
        if (meta.kind === 'image') return <ImageThumb key={i} meta={meta} />
        return <FileChip key={i} meta={meta} text={p.type === 'text' ? p.text : undefined} />
      })}
    </div>
  )
}

/** Imagens/PDF devolvidos por read_file (resultado de tool) — miniatura clicável / chip. */
export function ToolResultMedia({ parts }: { parts: ContentPart[] }): React.JSX.Element | null {
  const items = parts.filter((p) => p._attachment)
  if (!items.length) return null
  return (
    <div className="flex flex-wrap gap-2" data-tool-media>
      {items.map((p, i) => {
        const meta = p._attachment!
        if (meta.kind === 'image') return <ImageThumb key={i} meta={meta} />
        return <FileChip key={i} meta={meta} />
      })}
    </div>
  )
}

/** Card "Skill carregada: X" (invocação manual pela lâmpada) — (i) com o texto exato enviado. */
export function SkillPartCard({
  meta,
  text
}: {
  meta: SkillPartMeta
  text: string
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const openSkills = useStore((s) => s.openSkills)
  const body = skillBlockBody(text)
  return (
    <div
      data-testid="skill-part"
      data-skill={meta.name}
      className={cn('min-w-0', open && 'w-full')}
    >
      <div className="flex h-11 max-w-[320px] items-center gap-2.5 rounded-xl border border-accent/25 bg-accent-soft/30 py-1.5 pr-2 pl-1.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent/15 text-accent-strong">
          <Lightbulb className="size-4" strokeWidth={1.75} />
        </span>
        <div className="min-w-0 flex-1 leading-tight">
          <div className="truncate text-[12.5px] text-fg/90">
            Skill carregada: <span className="font-mono">{meta.name}</span>
          </div>
          <div className="truncate text-[11px] text-subtle" title={meta.path}>
            SKILL.md · {body.length.toLocaleString('pt-BR')} caracteres
            {meta.truncated ? ' · cortado' : ''}
          </div>
        </div>
        <SkillPartInfo meta={meta} text={text} side="left" />
        <Tip label="Ver em Configurações → Skills">
          <button
            type="button"
            onClick={() => openSkills(meta.name)}
            aria-label="Ver em Configurações → Skills"
            className="rounded-md p-1 text-subtle hover:bg-hover hover:text-fg"
          >
            <ArrowUpRight className="size-3.5" />
          </button>
        </Tip>
        <Tip label={open ? 'Recolher' : 'Ver conteúdo enviado'}>
          <button
            type="button"
            onClick={() => setOpen(!open)}
            aria-label={open ? 'Recolher' : 'Ver conteúdo enviado'}
            className="rounded-md p-1 text-subtle hover:bg-hover hover:text-fg"
          >
            <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} />
          </button>
        </Tip>
      </div>
      {open && (
        <pre className="mt-1.5 max-h-72 animate-fade-in overflow-auto rounded-xl border border-border bg-bg/70 p-3 text-left font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-fg/85">
          {body}
        </pre>
      )}
    </div>
  )
}
