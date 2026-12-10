// "<Provedor> · <modelo>" (provedor esmaecido) — onde quer que um modelo apareça fora do seletor.
import { cn } from '../../lib/format'
import { useStore } from '../../store'

/** Nome do provedor (`null` = id vazio; `undefined` = provedor apagado). */
function useProviderName(providerId: string | null | undefined): string | null | undefined {
  return useStore((s) => (providerId ? s.providers.find((p) => p.id === providerId)?.name : null))
}

export function ModelLabel({
  providerId,
  model,
  className,
  modelClassName,
  short,
  modelName
}: {
  providerId: string | null | undefined
  model: string
  className?: string
  modelClassName?: string
  /** Mostra só o fim do id ("openai/gpt-4.1" → "gpt-4.1"). */
  short?: boolean
  /** Nome legível do modelo (ex.: o do host num chat remoto) — no lugar do id, que vai na dica. */
  modelName?: string
}): React.JSX.Element {
  const name = useProviderName(providerId)
  const shown = modelName || (short ? model.split('/').pop() || model : model)
  return (
    <span className={cn('inline-flex min-w-0 items-baseline gap-1', className)}>
      {name !== null && (
        <>
          <span
            className={cn(
              'max-w-[45%] shrink-0 truncate',
              name === undefined ? 'text-warning' : 'text-subtle'
            )}
          >
            {name ?? 'provedor removido'}
          </span>
          <span className="shrink-0 text-faint">·</span>
        </>
      )}
      <span
        className={cn('min-w-0 truncate', modelClassName)}
        title={modelName && modelName !== model ? model : undefined}
      >
        {shown || 'sem modelo'}
      </span>
    </span>
  )
}
