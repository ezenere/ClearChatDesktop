// Confirmação destrutiva inline (DESIGN.md §5): "Apagar …?" + Cancelar (ghost) + Apagar (danger),
// à direita, gap 6. Uma forma só no chat (mensagem, resumo da compactação, card da extração).
import { Button } from '../ui/controls'

export function ConfirmDelete({
  question,
  onCancel,
  onConfirm
}: {
  question: string
  onCancel: () => void
  onConfirm: () => void
}): React.JSX.Element {
  return (
    <span data-confirm className="flex shrink-0 animate-fade-in items-center gap-1.5">
      <span className="text-[13px] whitespace-nowrap text-muted">{question}</span>
      <Button
        size="sm"
        variant="ghost"
        onClick={(e) => {
          e.stopPropagation()
          onCancel()
        }}
      >
        Cancelar
      </Button>
      <Button
        size="sm"
        variant="danger"
        onClick={(e) => {
          e.stopPropagation()
          onConfirm()
        }}
      >
        Apagar
      </Button>
    </span>
  )
}
