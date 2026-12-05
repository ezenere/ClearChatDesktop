// Peças de layout da aba Áudio no padrão das outras abas de Configurações (Novos chats → "Título
// automático", Pesquisa na web, Skills): seção com cabeçalho `h3` 15px/600 + (?) + `</>` separada por
// 24px, cartão `rounded-card bg-surface`, linha "rótulo à esquerda, número à direita"
// (o mesmo desenho do "Limite de tokens de saída") e a nota de aviso/erro.
import { TriangleAlert } from 'lucide-react'
import { useContext, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { cn } from '../../lib/format'
import { OptionRow } from '../panel/fields'
import { PageHeaderSlot } from '../ui/pageNodes'
import { HelpTip } from '../ui/Tooltip'

/** Seção da aba: `h3` + (?) + extras (ex.: `</>`), separada da anterior por uma borda. */
export function AudioSection({
  title,
  help,
  aside,
  info,
  testId,
  first,
  children,
  className,
  bare
}: {
  title: ReactNode
  help?: ReactNode
  /** Ações/estado à direita do título. */
  aside?: ReactNode
  /** Ícones depois do (?) — ex.: `ApiInfo`. */
  info?: ReactNode
  testId?: string
  /** Primeira seção (sem a borda de cima). */
  first?: boolean
  children: ReactNode
  className?: string
  /**
   * Seção que é a página inteira (subpágina das Configurações): sem título nem (?) — o cabeçalho da
   * página já os mostra (`help` vai para a página); os `info`/`aside` ficam numa linha à direita.
   */
  bare?: boolean
}): React.JSX.Element {
  if (bare)
    return (
      <BareSection
        testId={testId}
        className={className}
        head={
          (info || aside) && (
            <>
              {info}
              {aside}
            </>
          )
        }
      >
        {children}
      </BareSection>
    )
  return (
    <section data-testid={testId} className={cn('space-y-3', !first && 'page-section', className)}>
      <div className="flex items-center gap-1.5">
        <h3 className="text-[15px] leading-[22px] font-semibold text-fg">{title}</h3>
        {help && <HelpTip label={typeof title === 'string' ? title : undefined}>{help}</HelpTip>}
        {info}
        {aside && <div className="ml-auto flex items-center gap-2">{aside}</div>}
      </div>
      {children}
    </section>
  )
}

/**
 * Seção que é a página inteira: os ícones (`</>`) e extras vão para o cabeçalho da página (ao lado
 * do título — nada de linha vazia só com um ícone); fora de uma página, numa linha à direita.
 */
function BareSection({
  testId,
  className,
  head,
  children
}: {
  testId?: string
  className?: string
  head: ReactNode
  children: ReactNode
}): React.JSX.Element {
  const slot = useContext(PageHeaderSlot)
  return (
    <section data-testid={testId} className={cn('space-y-3', className)}>
      {head &&
        (slot ? (
          createPortal(head, slot)
        ) : (
          <div className="flex items-center justify-end gap-2">{head}</div>
        ))}
      {children}
    </section>
  )
}

/**
 * `<summary>` de um `<details>` (editar frases/preâmbulos) com a cara de `Button sm ghost` + chevron
 * 12 que gira (o `<details>` pai precisa da classe `group`); sem o triângulo nativo.
 */
export const DISCLOSURE =
  '-ml-2 inline-flex h-7 cursor-pointer list-none items-center gap-1.5 rounded-lg px-2 text-[13px] font-medium text-muted select-none hover:bg-hover hover:text-fg [&::-webkit-details-marker]:hidden'

/** Rótulo de um grupo dentro da seção: 13 px 500 `subtle`, sem linha (a separação é o card). */
export function SubHeading({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <div className="px-0.5 pt-2 text-[13px] leading-[18px] font-medium text-subtle">{children}</div>
  )
}

/** Linha "rótulo (?) ……… [número]" com commit no blur/Enter (padrão do "Limite de tokens"). */
export function NumberRow({
  label,
  help,
  value,
  min,
  max,
  step,
  testId,
  ariaLabel,
  disabled,
  unit,
  status,
  onCommit
}: {
  label: string
  help?: ReactNode
  value: number
  min: number
  max?: number
  step: number
  testId: string
  ariaLabel?: string
  disabled?: boolean
  /** Unidade depois do campo (ex.: "ms"). */
  unit?: string
  /** Linha de estado abaixo do rótulo (dinâmica). */
  status?: ReactNode
  onCommit: (v: number) => void
}): React.JSX.Element {
  const [draft, setDraft] = useState<string | null>(null)
  const text = draft ?? String(value)
  const commit = (): void => {
    const n = Number(text)
    let v = Number.isFinite(n) && text.trim() ? n : value
    v = Math.max(min, max != null ? Math.min(max, v) : v)
    setDraft(null)
    if (v !== value) onCommit(v)
  }
  // linha de opção (card agrupado, como as outras): desabilitada = só o campo a .42
  return (
    <OptionRow
      label={label}
      help={help}
      status={status}
      control={
        <>
          <input
            type="number"
            min={min}
            max={max}
            step={step}
            value={text}
            disabled={disabled}
            aria-label={ariaLabel ?? label}
            data-testid={testId}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => e.key === 'Enter' && commit()}
            className="field h-8 w-24 px-2.5 py-0 text-right text-[13px] tabular-nums disabled:opacity-[.42] [&::-webkit-inner-spin-button]:opacity-0 hover:[&::-webkit-inner-spin-button]:opacity-100 focus:[&::-webkit-inner-spin-button]:opacity-100"
          />
          <span className="w-5 text-[13px] text-subtle">{unit}</span>
        </>
      }
    />
  )
}

/** Aviso visível (amarelo) com ícone — estado, nunca ajuda estática. */
export function WarnNote({
  children,
  testId,
  role = 'alert'
}: {
  children: ReactNode
  testId?: string
  role?: 'alert' | 'note' | 'status'
}): React.JSX.Element {
  return (
    <p
      role={role}
      data-testid={testId}
      className="flex items-start gap-1.5 text-[12px] leading-snug text-warning"
    >
      <TriangleAlert className="mt-px size-3.5 shrink-0" />
      <span className="min-w-0">{children}</span>
    </p>
  )
}
