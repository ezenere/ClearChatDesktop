// Aviso de versão nova (SPEC → "Atualizações"): item discreto no rodapé da sidebar e linha de versão
// no rodapé das Configurações. Só avisa — "Baixar" abre a página da release no navegador.
import { ArrowUpCircle, Download, RefreshCw, X } from 'lucide-react'
import { isNewer, shouldShowUpdateNotice } from '@shared/updates'
import { useStore } from '../store'
import { Button, IconButton } from './ui/controls'
import { Tip } from './ui/Tooltip'

/** Rodapé da sidebar: "Nova versão X disponível" + Baixar + dispensar (lembrado por versão). */
export function UpdateNotice(): React.JSX.Element | null {
  const update = useStore((s) => s.update)
  const dismissed = useStore((s) => s.settings.updateDismissedVersion)
  const openRelease = useStore((s) => s.openRelease)
  const dismissUpdate = useStore((s) => s.dismissUpdate)
  if (!update?.latest || !shouldShowUpdateNotice(update, dismissed)) return null
  // alerta compacto (DESIGN §5 `.alert`): raio 12, fundo do tom, sem borda; ação = Button sm ghost
  return (
    <div
      data-testid="update-notice"
      className="alert alert-accent mb-1.5 animate-fade-in items-center gap-2 py-1 pr-1 pl-3"
    >
      <ArrowUpCircle />
      <span className="min-w-0 flex-1 py-1.5 leading-snug text-fg">
        Nova versão <span className="font-medium tabular-nums">{update.latest.version}</span>{' '}
        disponível
      </span>
      <Tip label="Abre a página da versão no navegador">
        <Button
          size="sm"
          variant="ghost"
          className="!text-accent-strong"
          onClick={() => void openRelease()}
        >
          Baixar
        </Button>
      </Tip>
      <IconButton
        label="Dispensar (volta numa versão mais nova)"
        size="xs"
        aria-label="Dispensar"
        onClick={() => void dismissUpdate()}
      >
        <X />
      </IconButton>
    </div>
  )
}

/** Rodapé das Configurações: versão instalada, estado da checagem e "Verificar atualizações". */
export function VersionFooter(): React.JSX.Element {
  const update = useStore((s) => s.update)
  const checkUpdates = useStore((s) => s.checkUpdates)
  const openRelease = useStore((s) => s.openRelease)
  const checking = update?.state === 'checking'
  const available = !!update && isNewer(update.latest, update.current)

  const state = checking ? (
    <span className="text-subtle">Verificando…</span>
  ) : available ? (
    <span className="text-accent-strong">Nova versão {update!.latest!.version} disponível</span>
  ) : update?.state === 'error' ? (
    <Tip label={update.error ?? 'Falha ao consultar o GitHub'}>
      <span className="text-subtle">Não foi possível verificar agora</span>
    </Tip>
  ) : update?.state === 'latest' ? (
    <span className="text-subtle">Você está na versão mais recente</span>
  ) : null

  return (
    <div data-testid="version-footer" className="flex w-full items-center gap-2 text-xs">
      <span className="text-muted">
        ClearChat <span className="tabular-nums">{update?.current ?? '—'}</span>
      </span>
      {state && <span className="text-faint">·</span>}
      {state}
      <div className="ml-auto flex items-center gap-2">
        {available && !checking && (
          <Button
            size="sm"
            variant="primary"
            icon={<Download className="size-3.5" />}
            onClick={() => void openRelease()}
          >
            Baixar
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          loading={checking}
          icon={<RefreshCw className="size-3.5" />}
          onClick={() => void checkUpdates()}
        >
          Verificar atualizações
        </Button>
      </div>
    </div>
  )
}
