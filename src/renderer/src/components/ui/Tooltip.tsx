import * as RT from '@radix-ui/react-tooltip'
import { ChevronsLeftRightEllipsis, CircleQuestionMark, Info } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '../../lib/format'

type Side = 'top' | 'right' | 'bottom' | 'left'

/** Tooltip simples de texto (rótulo de botões etc.). */
export function Tip({
  label,
  children,
  side = 'top',
  shortcut,
  open
}: {
  label: ReactNode
  children: ReactNode
  side?: Side
  shortcut?: string
  /** Controlado: aberto só quando `true` (sem hover) — ex.: aviso de valor inválido no campo. */
  open?: boolean
}): React.JSX.Element {
  return (
    <RT.Root open={open}>
      <RT.Trigger asChild>{children}</RT.Trigger>
      <RT.Portal>
        <RT.Content
          side={side}
          sideOffset={6}
          collisionPadding={8}
          className="z-[100] flex animate-pop-in items-center gap-2 rounded-md bg-elevated/90 px-2 py-1 text-[12px] leading-4 font-medium text-fg shadow-popover backdrop-blur-2xl select-none"
        >
          {label}
          {/* atalho como texto apagado, sem caixa (DESIGN §5 "Atalho de teclado") */}
          {shortcut && (
            <kbd className="font-sans text-[12px] font-normal text-subtle">{shortcut}</kbd>
          )}
        </RT.Content>
      </RT.Portal>
    </RT.Root>
  )
}

/** Código inline para usar dentro dos textos de (i) e (?). */
export function C({ children }: { children: ReactNode }): React.JSX.Element {
  return (
    <code className="rounded bg-hover px-1 py-px font-mono text-[12px] text-accent-strong">
      {children}
    </code>
  )
}

/**
 * Ícone </> (ChevronsLeftRightEllipsis) que explica exatamente o que é enviado para a API e como.
 * Use em TODO lugar que vira parte do prompt/request. A ajuda da opção (o que ela faz) vai no
 * `HelpTip` (?), antes dele.
 */
export function ApiInfo({
  title,
  children,
  code,
  codeLabel,
  side = 'top',
  className,
  wide
}: {
  title?: ReactNode
  children?: ReactNode
  /** Texto exato enviado (mostrado em bloco mono). */
  code?: string
  codeLabel?: string
  side?: Side
  className?: string
  wide?: boolean
}): React.JSX.Element {
  return (
    <RT.Root delayDuration={120}>
      <RT.Trigger asChild>
        <button
          type="button"
          aria-label="O que é enviado para a API"
          onClick={(e) => e.preventDefault()}
          className={cn(
            'no-drag inline-flex size-4 shrink-0 items-center justify-center rounded-full text-faint hover:text-accent-strong focus-visible:text-accent-strong',
            className
          )}
        >
          <ChevronsLeftRightEllipsis data-icon="api" className="size-3.5" strokeWidth={2} />
        </button>
      </RT.Trigger>
      <RT.Portal>
        <RT.Content
          side={side}
          sideOffset={6}
          collisionPadding={12}
          className={cn(
            'z-[100] max-h-[min(70vh,520px)] animate-pop-in overflow-y-auto rounded-card bg-elevated/90 p-3.5 text-[12.5px] backdrop-blur-2xl leading-relaxed text-muted shadow-popover',
            wide || code ? 'w-[min(460px,90vw)]' : 'w-[300px]'
          )}
        >
          <div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-accent-strong">
            <span className="size-1.5 rounded-full bg-accent" />
            Enviado à API
          </div>
          {title && <div className="mb-1 text-[13px] font-medium text-fg">{title}</div>}
          {children && <div className="space-y-1.5">{children}</div>}
          {code !== undefined && (
            <div className="mt-2">
              {codeLabel && (
                <div className="mb-1 text-[12px] font-medium text-subtle">{codeLabel}</div>
              )}
              {/* bloco dentro do card: um tom só, sem segunda borda (P1) */}
              <pre className="max-h-72 overflow-auto rounded-lg bg-control p-2.5 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-fg">
                {code === '' ? <span className="text-subtle italic">(vazio)</span> : code}
              </pre>
            </div>
          )}
        </RT.Content>
      </RT.Portal>
    </RT.Root>
  )
}

/** Texto com quebras de linha → um parágrafo por linha (ex.: "Desligado (padrão): …\nLigado: …"). */
function paragraphs(children: ReactNode): ReactNode {
  if (typeof children !== 'string' || !children.includes('\n')) return children
  return children
    .split('\n')
    .filter((l) => l.trim())
    .map((l, i) => <p key={i}>{l}</p>)
}

/**
 * Ícone (?) com a ajuda de uma opção/campo/seção: o que ela faz e como funciona (descrição estática
 * — também listas de modelos aceitos, limites, de onde vem uma lista, o que acontece por baixo).
 * Fica logo depois do rótulo (antes do </> do `ApiInfo`, se houver). Texto com "\n" vira
 * parágrafos. Regra das telas de configuração (2026-11-14, "texto solto polui"): nada de parágrafo
 * explicativo à vista — o que repete o campo some; o que explica vai aqui; um fato curto da seleção
 * atual (capacidade, transporte, idioma, contagem) vira `Chip` (detalhe no tooltip); dica de como
 * preencher vai no placeholder/lista do controle; estado que pede ação fica à vista NO botão da ação
 * (`Button variant="warning"`, detalhe no tooltip) e só aviso sem ação fica como linha curta.
 */
export function HelpTip({
  title,
  children,
  label,
  side = 'top',
  className,
  wide,
  icon = 'help',
  testId = 'help-tip'
}: {
  title?: ReactNode
  children: ReactNode
  /** Nome da opção (vai no nome acessível: "Ajuda: <label>" / "Sobre: <label>"). */
  label?: string
  side?: Side
  className?: string
  wide?: boolean
  /** `help` (?) = como a opção funciona; `info` (i) = o estado atual de algo (ex.: a herança da persona). */
  icon?: 'help' | 'info'
  testId?: string
}): React.JSX.Element {
  const Icon = icon === 'info' ? Info : CircleQuestionMark
  const prefix = icon === 'info' ? 'Sobre' : 'Ajuda'
  return (
    <RT.Root delayDuration={120}>
      <RT.Trigger asChild>
        <button
          type="button"
          aria-label={label ? `${prefix}: ${label}` : prefix}
          data-testid={testId}
          onClick={(e) => e.preventDefault()}
          className={cn(
            'no-drag inline-flex size-4 shrink-0 items-center justify-center rounded-full align-middle text-faint normal-case hover:text-accent-strong focus-visible:text-accent-strong',
            className
          )}
        >
          <Icon data-icon={icon} className="size-3.5" strokeWidth={2} />
        </button>
      </RT.Trigger>
      <RT.Portal>
        <RT.Content
          side={side}
          sideOffset={6}
          collisionPadding={12}
          data-testid="help-tip-content"
          className={cn(
            'z-[100] max-h-[min(70vh,520px)] animate-pop-in overflow-y-auto rounded-card bg-elevated/90 p-3.5 text-[12.5px] backdrop-blur-2xl leading-relaxed font-normal tracking-normal text-muted normal-case shadow-popover',
            wide ? 'w-[min(460px,90vw)]' : 'w-[300px]'
          )}
        >
          {title && <div className="mb-1 text-[13px] font-medium text-fg">{title}</div>}
          <div className="space-y-1.5">{paragraphs(children)}</div>
        </RT.Content>
      </RT.Portal>
    </RT.Root>
  )
}

export const TooltipProvider = RT.Provider
