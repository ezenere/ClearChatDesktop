// Card agrupado das Configurações (DESIGN.md → "Configurações"): título do grupo 15px/600 e um card
// de borda fina (raio 14, sem fundo) com linhas "título + descrição à esquerda, controle à direita"
// separadas por um divisor recuado 16px. Para opções simples (switch, select, swatches); formulários
// longos continuam com Label + campo.
import type { ReactNode } from 'react'
import { cn } from '../../lib/format'

export function SettingsGroup({
  title,
  aside,
  testId,
  className,
  children
}: {
  title?: ReactNode
  /** Ações/estado à direita do título. */
  aside?: ReactNode
  testId?: string
  className?: string
  children: ReactNode
}): React.JSX.Element {
  return (
    <section data-testid={testId} className={cn('space-y-2', className)}>
      {(title || aside) && (
        <div className="flex items-end gap-3 px-0.5">
          {title && <h3 className="text-[15px] leading-[22px] font-semibold text-fg">{title}</h3>}
          {aside && <div className="ml-auto flex items-center gap-2">{aside}</div>}
        </div>
      )}
      <div className="group-card">{children}</div>
    </section>
  )
}

export function SettingsRow({
  title,
  description,
  control,
  testId,
  align = 'center',
  children
}: {
  title: ReactNode
  description?: ReactNode
  /** Controle à direita (switch, select, botões). */
  control?: ReactNode
  testId?: string
  /** `start` para controles altos (ex.: grade de cores). */
  align?: 'center' | 'start'
  /** Conteúdo extra abaixo do título (ocupa a largura toda). */
  children?: ReactNode
}): React.JSX.Element {
  return (
    <div data-testid={testId} className="settings-row">
      <div className={cn('flex gap-4', align === 'center' ? 'items-center' : 'items-start')}>
        <div className="min-w-0 flex-1">
          <div className="text-[14px] leading-5 text-fg">{title}</div>
          {description && (
            <div className="mt-0.5 text-[13px] leading-[18px] text-subtle">{description}</div>
          )}
        </div>
        {control && <div className="flex shrink-0 items-center gap-2">{control}</div>}
      </div>
      {children}
    </div>
  )
}
