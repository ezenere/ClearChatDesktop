import { LoaderCircle } from 'lucide-react'
import {
  forwardRef,
  useLayoutEffect,
  useRef,
  type ButtonHTMLAttributes,
  type ReactNode,
  type TextareaHTMLAttributes
} from 'react'
import { cn } from '../../lib/format'
import { HelpTip, Tip } from './Tooltip'

type Variant = 'primary' | 'secondary' | 'ghost' | 'ghost-danger' | 'danger' | 'warning'

const variants: Record<Variant, string> = {
  // OpenBot: a ação principal é a cor do tema cheia; secundário = controle translúcido; hover instantâneo
  primary: 'bg-accent text-on-accent hover:bg-accent-hover',
  secondary: 'bg-hover text-fg hover:bg-active aria-expanded:bg-active',
  ghost: 'text-muted hover:bg-hover hover:text-fg aria-expanded:bg-hover',
  // destrutivo secundário: só o texto em vermelho (nunca bloco vermelho)
  'ghost-danger': 'text-danger hover:bg-danger/12 aria-expanded:bg-danger/12',
  danger: 'bg-danger/15 text-danger hover:bg-danger/25',
  // estado que pede ação mora no próprio botão da ação ("⚠ Clipes desatualizados · Gerar de novo")
  warning: 'bg-warning/15 text-warning hover:bg-warning/25'
}

export const Button = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & {
    variant?: Variant
    size?: 'sm' | 'md' | 'lg'
    loading?: boolean
    icon?: ReactNode
  }
>(function Button(
  { variant = 'secondary', size = 'md', loading, icon, className, children, disabled, ...rest },
  ref
) {
  return (
    <button
      ref={ref}
      type="button"
      disabled={disabled || loading}
      className={cn(
        'press no-drag inline-flex shrink-0 items-center justify-center gap-1.5 rounded-lg border border-transparent font-medium whitespace-nowrap select-none disabled:pointer-events-none disabled:opacity-[.42]',
        size === 'sm' && 'h-7 px-2.5 text-[12.5px]',
        size === 'md' && 'h-8 px-3 text-[13px]',
        size === 'lg' && 'h-9 px-4 text-[14px]',
        variants[variant],
        className
      )}
      {...rest}
    >
      {loading ? <LoaderCircle className="size-3.5 animate-spin" /> : icon}
      {children}
    </button>
  )
})

export const IconButton = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement> & {
    label: string
    shortcut?: string
    active?: boolean
    size?: 'xs' | 'sm' | 'md'
    side?: 'top' | 'bottom' | 'left' | 'right'
    /** `danger`: ação destrutiva (hover em vermelho). */
    tone?: 'default' | 'danger'
  }
>(function IconButton(
  { label, shortcut, active, size = 'md', side, tone = 'default', className, children, ...rest },
  ref
) {
  return (
    <Tip label={label} shortcut={shortcut} side={side}>
      <button
        ref={ref}
        type="button"
        aria-label={label}
        className={cn(
          'no-drag inline-flex shrink-0 items-center justify-center rounded-lg text-subtle hover:bg-hover disabled:pointer-events-none disabled:opacity-40 [&_svg]:stroke-[1.75]',
          tone === 'danger' ? 'hover:text-danger' : 'hover:text-fg',
          size === 'xs' && 'size-6 rounded-md [&_svg]:size-3.5',
          size === 'sm' && 'size-7 [&_svg]:size-4',
          size === 'md' && 'size-8 [&_svg]:size-4',
          active && 'bg-active text-fg',
          className
        )}
        {...rest}
      >
        {children}
      </button>
    </Tip>
  )
})

export function Switch({
  checked,
  onChange,
  disabled,
  label,
  size = 'md',
  indeterminate,
  testId
}: {
  checked: boolean
  onChange: (v: boolean) => void
  disabled?: boolean
  label?: string
  size?: 'sm' | 'md'
  /** Estado parcial (ex.: "todos" com só alguns ligados). */
  indeterminate?: boolean
  /** data-testid do botão (role=switch — o Playwright usa check()/uncheck() nele). */
  testId?: string
}): React.JSX.Element {
  const md = size === 'md'
  // OpenBot: 36×20 (thumb 16, inset 2) · sm 28×16 (thumb 12, inset 2)
  const x = indeterminate
    ? md
      ? 'translate-x-[10px]'
      : 'translate-x-[8px]'
    : checked
      ? md
        ? 'translate-x-[18px]'
        : 'translate-x-[14px]'
      : 'translate-x-[2px]'
  return (
    <button
      type="button"
      role="switch"
      aria-checked={indeterminate ? 'mixed' : checked}
      aria-label={label}
      data-testid={testId}
      disabled={disabled}
      onClick={() => onChange(indeterminate ? true : !checked)}
      className={cn(
        'no-drag relative inline-flex shrink-0 items-center rounded-full transition-colors duration-150 disabled:opacity-[.42]',
        md ? 'h-5 w-9' : 'h-4 w-7',
        indeterminate
          ? 'bg-accent/45'
          : checked
            ? 'bg-accent'
            : 'bg-active shadow-[inset_0_0_0_1px_var(--color-border-strong)] hover:bg-border-strong'
      )}
    >
      <span
        className={cn(
          'block rounded-full shadow-[0_1px_2px_rgb(0_0_0/0.25)] transition-transform duration-150 ease-[cubic-bezier(0.23,1,0.32,1)]',
          checked || indeterminate ? 'bg-on-accent' : 'bg-fg',
          md ? 'size-4' : 'size-3',
          x
        )}
      />
    </button>
  )
}

export function Spinner({ className }: { className?: string }): React.JSX.Element {
  return <LoaderCircle className={cn('size-3.5 animate-spin text-subtle', className)} />
}

/** Textarea que cresce com o conteúdo até `maxRows`. */
export const AutoTextarea = forwardRef<
  HTMLTextAreaElement,
  TextareaHTMLAttributes<HTMLTextAreaElement> & { minRows?: number; maxRows?: number }
>(function AutoTextarea({ minRows = 1, maxRows = 12, className, value, ...rest }, outerRef) {
  const inner = useRef<HTMLTextAreaElement | null>(null)
  useLayoutEffect(() => {
    const el = inner.current
    if (!el) return
    const cs = getComputedStyle(el)
    const line = parseFloat(cs.lineHeight) || 20
    const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
    const border = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderBottomWidth)
    el.style.height = 'auto'
    const h = Math.min(Math.max(el.scrollHeight, line * minRows + pad), line * maxRows + pad)
    el.style.height = `${h + border}px`
    el.style.overflowY = el.scrollHeight > line * maxRows + pad ? 'auto' : 'hidden'
  }, [value, minRows, maxRows])
  return (
    <textarea
      ref={(el) => {
        inner.current = el
        if (typeof outerRef === 'function') outerRef(el)
        else if (outerRef) outerRef.current = el
      }}
      value={value}
      rows={minRows}
      className={cn('resize-none', className)}
      {...rest}
    />
  )
})

export function Label({
  children,
  info,
  help,
  hint,
  className
}: {
  children: ReactNode
  info?: ReactNode
  /** Ajuda estática do campo → (?) depois do rótulo (antes do `info`). */
  help?: ReactNode
  hint?: ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <div className={cn('mb-1.5 flex items-center gap-1.5', className)}>
      <span className="text-[13px] leading-[18px] font-medium text-muted">{children}</span>
      {help && (
        <HelpTip label={typeof children === 'string' ? children : undefined}>{help}</HelpTip>
      )}
      {info}
      {hint && <span className="ml-auto text-[11px] text-subtle">{hint}</span>}
    </div>
  )
}

export function Kbd({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded bg-hover px-1 font-sans text-[10.5px] font-medium text-muted">
      {children}
    </kbd>
  )
}
