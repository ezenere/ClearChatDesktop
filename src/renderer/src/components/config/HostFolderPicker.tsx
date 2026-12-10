// "Alterar…" do diretório raiz num chat que roda em OUTRO dispositivo (protocolo 1.28.0, §8.6
// "Ambiente do host"): um seletor de pastas DO HOST — subir, entrar, home, a raiz atual, mostrar as
// ocultas — pelo comando `fs.dirs` (só pastas, fora do confinamento do chat), e "Usar esta pasta"
// grava com `chat.root` (o host aplica como o "Alterar…" da tela dele e publica a raiz nova).
import { ArrowUp, Check, Folder, FolderOpen, House, RotateCcw } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import type { HostDirs } from '@shared/hostEnv'
import { api } from '../../lib/api'
import { cn, shortPath } from '../../lib/format'
import { joinHostPath, withoutOk } from '../../lib/hostEnv'
import { useStore } from '../../store'
import { Button, IconButton, Spinner, Switch } from '../ui/controls'
import { Modal } from '../ui/layers'

export function HostFolderPicker({
  chatId,
  hostName,
  current,
  open,
  onClose
}: {
  chatId: string
  hostName: string
  /** A raiz atual no host (para "Raiz atual" e a marca na lista). */
  current: string | null
  open: boolean
  onClose: () => void
}): React.JSX.Element {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Escolher a pasta raiz"
      subtitle={`Pastas de ${hostName}`}
      width={560}
      height="min(620px, 80vh)"
      bare
      testId="host-folder-picker"
    >
      {open && (
        <PickerBody chatId={chatId} hostName={hostName} current={current} onClose={onClose} />
      )}
    </Modal>
  )
}

function PickerBody({
  chatId,
  hostName,
  current,
  onClose
}: {
  chatId: string
  hostName: string
  current: string | null
  onClose: () => void
}): React.JSX.Element {
  const setHostRoot = useStore((s) => s.setHostRoot)
  const toast = useStore((s) => s.toast)
  const [list, setList] = useState<HostDirs | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [hidden, setHidden] = useState(false)
  const [saving, setSaving] = useState(false)

  const load = useCallback(
    (path: string) =>
      api.sync
        .hostDirs(chatId, path)
        .then((r) => {
          if (r.ok) {
            setList(withoutOk(r))
            setError(null)
          } else setError(r.message)
        })
        .catch((e) => setError(String((e as Error)?.message ?? e)))
        .finally(() => setLoading(false)),
    [chatId]
  )
  const go = (path: string): void => {
    setLoading(true)
    setError(null)
    void load(path)
  }
  // abre na raiz atual do chat no host ('' = a raiz; sem raiz, a home)
  useEffect(() => {
    void load('')
  }, [load])

  const use = async (): Promise<void> => {
    if (!list) return
    setSaving(true)
    const r = await setHostRoot(chatId, list.dir)
    setSaving(false)
    if ('error' in r) {
      setError(r.error)
      return
    }
    toast(`Pasta raiz trocada em ${hostName}.`, 'success')
    onClose()
  }

  const entries = (list?.entries ?? []).filter((e) => hidden || !e.hidden)
  const home = list?.home || null
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="host-folder-body">
      <div className="flex items-center gap-1.5 border-b border-border px-4 py-2.5">
        <IconButton
          size="sm"
          label="Pasta de cima"
          disabled={!list?.parent || loading}
          onClick={() => list?.parent && go(list.parent)}
        >
          <ArrowUp />
        </IconButton>
        <IconButton
          size="sm"
          label={`Home de ${hostName}`}
          disabled={loading}
          onClick={() => go('~')}
        >
          <House />
        </IconButton>
        <IconButton size="sm" label="Raiz atual do chat" disabled={loading} onClick={() => go('')}>
          <RotateCcw />
        </IconButton>
        <span
          data-testid="host-folder-path"
          className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-muted"
          title={list?.dir}
        >
          {list ? shortPath(list.dir, home) : '…'}
        </span>
        {loading && <Spinner className="size-3.5" />}
      </div>
      <div
        className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5"
        role="listbox"
        aria-label="Pastas"
      >
        {error ? (
          <div className="px-2 py-3 text-[13px] text-warning" data-testid="host-folder-error">
            {error}
          </div>
        ) : !list ? null : entries.length === 0 ? (
          <div className="px-2 py-3 text-[13px] text-subtle">Nenhuma pasta aqui.</div>
        ) : (
          entries.map((e) => {
            const path = joinHostPath(list.dir, e.name)
            const isCurrent = current === path
            return (
              <button
                key={e.name}
                type="button"
                role="option"
                aria-selected={isCurrent}
                data-testid="host-folder-entry"
                onClick={() => go(path)}
                className={cn(
                  'flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-[13px] hover:bg-hover',
                  e.hidden ? 'text-subtle' : 'text-fg'
                )}
              >
                <Folder className="size-4 shrink-0 text-subtle" />
                <span className="min-w-0 flex-1 truncate">{e.name}</span>
                {isCurrent && <Check className="size-3.5 shrink-0 text-accent-strong" />}
              </button>
            )
          })
        )}
        {list?.truncated && (
          <div className="px-2 py-2 text-[12px] text-subtle">
            Pasta com mais itens do que cabem numa resposta — parte da lista não aparece.
          </div>
        )}
      </div>
      <div className="flex items-center gap-3 border-t border-border px-4 py-3">
        <label className="flex items-center gap-2 text-[13px] text-muted">
          <Switch size="sm" checked={hidden} onChange={setHidden} label="Mostrar pastas ocultas" />
          Ocultas
        </label>
        <span className="ml-auto" />
        <Button variant="ghost" onClick={onClose}>
          Cancelar
        </Button>
        <Button
          variant="primary"
          icon={<FolderOpen className="size-3.5" />}
          loading={saving}
          disabled={!list || loading || list.dir === current}
          data-testid="host-folder-use"
          onClick={() => void use()}
        >
          Usar esta pasta
        </Button>
      </div>
    </div>
  )
}
