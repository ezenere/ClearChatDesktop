import { X } from 'lucide-react'
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject
} from 'react'
import { createPortal } from 'react-dom'
import { cn } from '../../lib/format'
import { useEscapeLayer } from './escape'
import { IconButton } from './controls'

// ---- Modal ----
export function Modal({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  width = 560,
  height,
  bodyClassName,
  bare,
  floatingHeader,
  testId
}: {
  open: boolean
  onClose: () => void
  title: ReactNode
  subtitle?: ReactNode
  children: ReactNode
  footer?: ReactNode
  width?: number
  /** Altura fixa (CSS — ex.: `min(800px, 84vh)`); sem ela o modal cresce com o conteúdo. */
  height?: string
  bodyClassName?: string
  /** Corpo sem padding nem rolagem própria (o conteúdo monta o próprio layout — ex.: Configurações). */
  bare?: boolean
  /**
   * Sem faixa de título (janela larga): o título fica só para leitores de tela e o × flutua no canto
   * do conteúdo — o conteúdo mostra o próprio título (ex.: Configurações, título na barra lateral).
   * Abaixo de 960 px o cabeçalho normal volta. Estilo em styles.css (`[data-modal-header]`).
   */
  floatingHeader?: boolean
  testId?: string
}): React.JSX.Element | null {
  useEscapeLayer(open, onClose)
  const titleId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  // o foco entra no modal ao abrir (APG): sem isso ficava no botão de trás (ex.: menu do microfone
  // → Configurações), com o tooltip dele aberto por cima e o 1º Esc indo para o tooltip. Um campo
  // com autofoco lá dentro já pegou o foco (efeitos dos filhos rodam antes) e fica com ele.
  useEffect(() => {
    if (!open) return
    const el = dialogRef.current
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true })
  }, [open])
  if (!open) return null
  return createPortal(
    <div
      className="no-drag fixed inset-0 z-50 flex animate-fade-in items-start justify-center bg-overlay px-6 pt-[9vh] pb-6 backdrop-blur-[4px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid={testId}
        data-modal-header={floatingHeader ? 'floating' : undefined}
        className="relative flex max-h-[84vh] w-full animate-modal-in flex-col overflow-hidden rounded-card bg-bg shadow-modal outline-none"
        style={{ maxWidth: width, height }}
      >
        <div className="modal-head flex shrink-0 items-start gap-3 px-5 pt-4 pb-3">
          <div className="modal-head-title min-w-0 flex-1">
            <h2 id={titleId} className="text-[16px] leading-[22px] font-semibold tracking-[-0.1px]">
              {title}
            </h2>
            {subtitle && (
              <p className="mt-0.5 text-[13px] leading-[18px] text-subtle">{subtitle}</p>
            )}
          </div>
          <IconButton
            label="Fechar"
            shortcut="Esc"
            size="sm"
            onClick={onClose}
            className="modal-head-close -mr-1.5"
          >
            <X />
          </IconButton>
        </div>
        <div
          className={cn(
            'min-h-0 flex-1',
            bare ? 'flex overflow-hidden' : 'overflow-y-auto px-5 pb-5',
            bodyClassName
          )}
        >
          {children}
        </div>
        {footer && (
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body
  )
}

// ---- Popover ancorado (portal + posição fixa) ----
export function Popover({
  open,
  onClose,
  anchor,
  children,
  width = 'anchor',
  align = 'start',
  className,
  maxHeight = 360,
  minWidth = 0
}: {
  open: boolean
  onClose: () => void
  anchor: RefObject<HTMLElement | null>
  children: ReactNode
  width?: 'anchor' | number
  align?: 'start' | 'end'
  className?: string
  maxHeight?: number
  /** Com `width="anchor"`: largura mínima (limitada à janela). */
  minWidth?: number
}): React.JSX.Element | null {
  const ref = useRef<HTMLDivElement>(null)
  const [style, setStyle] = useState<CSSProperties | null>(null)
  useEscapeLayer(open, onClose)

  useLayoutEffect(() => {
    if (!open) return
    const place = (): void => {
      const a = anchor.current
      if (!a) return
      const r = a.getBoundingClientRect()
      const w = Math.min(
        window.innerWidth - 16,
        width === 'anchor' ? Math.max(r.width, minWidth) : width
      )
      const below = window.innerHeight - r.bottom - 12
      const above = r.top - 12
      const up = below < 220 && above > below
      let left = align === 'start' ? r.left : r.right - w
      left = Math.max(8, Math.min(left, window.innerWidth - w - 8))
      setStyle({
        position: 'fixed',
        left,
        width: w,
        ...(up ? { bottom: window.innerHeight - r.top + 4 } : { top: r.bottom + 4 }),
        maxHeight: Math.min(maxHeight, up ? above : below)
      })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open, anchor, width, align, maxHeight, minWidth])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node
      if (ref.current?.contains(t) || anchor.current?.contains(t)) return
      // clique num popover aberto de dentro deste (ex.: a lista do seletor de modelo no popover da
      // pílula do modelo): ele cuida de si; este continua aberto
      if (t instanceof Element && t.closest('[data-popover]')) return
      onClose()
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [open, onClose, anchor])

  if (!open || !style) return null
  return createPortal(
    <div
      ref={ref}
      style={style}
      data-popover
      className={cn(
        'no-drag z-[60] flex origin-top animate-pop-in flex-col overflow-hidden rounded-xl bg-elevated/90 shadow-popover backdrop-blur-2xl',
        className
      )}
    >
      {children}
    </div>,
    document.body
  )
}
