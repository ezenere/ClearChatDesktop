// Configurações → Conta → Assistente externo (MCP): liga o acesso aos ambientes MCP DESTE computador
// (criados na barra lateral — components/environment) e gera a chave que se cola no assistente (ex.:
// conector personalizado do Claude, que o Duet usa). Ver docs/SYNC_PROTOCOL.md §25.
import { Copy, KeyRound, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { McpKeyInfo, SyncStatus } from '@shared/sync'
import { api, errorMessage } from '../../lib/api'
import { relativeTime } from '../../lib/format'
import { useStore } from '../../store'
import { Button, Spinner, Switch } from '../ui/controls'
import { PageSection } from '../ui/pages'

function CopyRow({ label, value }: { label: string; value: string }): React.JSX.Element {
  const toast = useStore((s) => s.toast)
  return (
    <div className="settings-row flex-row! items-center gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] leading-[18px] text-subtle">{label}</div>
        <code className="block truncate font-mono text-[13px] text-fg select-all">{value}</code>
      </div>
      <Button
        size="sm"
        variant="secondary"
        icon={<Copy className="size-3.5" />}
        onClick={() => {
          void navigator.clipboard.writeText(value)
          toast('Copiado.', 'success')
        }}
      >
        Copiar
      </Button>
    </div>
  )
}

function KeySection(): React.JSX.Element {
  const run = useStore((s) => s.run)
  const [info, setInfo] = useState<McpKeyInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    let gone = false
    api.sync
      .mcpKey()
      .then((r) => !gone && setInfo(r))
      .catch((e) => !gone && setError(errorMessage(e)))
    return () => {
      gone = true
    }
  }, [])
  if (error) return <p className="text-[13px] text-subtle">Indisponível: {error}</p>
  if (!info) return <Spinner className="size-3.5" />
  const act = (fn: () => Promise<McpKeyInfo | null>): void => {
    setBusy(true)
    void run(async () => {
      const next = await fn()
      if (next) setInfo(next)
      else setInfo((cur) => cur && { url: cur.url, created_at: null, last_used_at: null })
    }).finally(() => setBusy(false))
  }
  return (
    <div className="space-y-3">
      <div className="group-card" data-testid="mcp-key">
        <CopyRow label="URL do servidor" value={info.url} />
        {info.key && <CopyRow label="Chave (mostrada só agora)" value={info.key} />}
        <div className="settings-row flex-row! items-center gap-3">
          <p className="min-w-0 flex-1 text-[13px] text-subtle">
            {info.created_at
              ? `Chave criada ${relativeTime(Date.parse(info.created_at))} · ${
                  info.last_used_at
                    ? `usada ${relativeTime(Date.parse(info.last_used_at))}`
                    : 'nunca usada'
                }`
              : 'Nenhuma chave ainda. A mesma chave vale para todos os seus computadores e cai se você desconectar este dispositivo.'}
          </p>
          {info.created_at && (
            <Button
              size="sm"
              variant="ghost"
              className="hover:text-danger"
              disabled={busy}
              onClick={() => act(() => api.sync.deleteMcpKey().then(() => null))}
            >
              Revogar
            </Button>
          )}
          <Button
            size="sm"
            variant={info.created_at ? 'secondary' : 'primary'}
            icon={<KeyRound className="size-3.5" />}
            loading={busy}
            onClick={() => act(() => api.sync.newMcpKey())}
          >
            {info.created_at ? 'Trocar chave' : 'Gerar chave'}
          </Button>
        </div>
      </div>
      <p className="text-[13px] text-subtle">
        No Claude: Personalizar → Conectores → Adicionar conector personalizado. Cole a URL,
        continue e troque o nome para “ClearChat” (o Claude sugere outro, tirado do endereço).
        Escolha “Chave de API” como forma de entrar e envie como “Authorization: Bearer”. Para mudar
        o nome depois, remova o conector e adicione de novo.
      </p>
    </div>
  )
}

export function McpAccessSettings({ status }: { status: SyncStatus }): React.JSX.Element {
  const refreshSync = useStore((s) => s.refreshSync)
  const run = useStore((s) => s.run)
  const mcp = status.mcp ?? { available: false, enabled: false }
  return (
    <>
      <PageSection first title="Acesso a este computador">
        <div className="space-y-3">
          <div className="group-card">
            <div className="settings-row flex-row! items-center gap-4" data-testid="mcp-access">
              <div className="min-w-0 flex-1">
                <div className="text-[14px] leading-5 text-fg">
                  Deixar um assistente externo usar os ambientes MCP
                </div>
                <div className="mt-0.5 text-[13px] text-subtle">
                  {mcp.available || mcp.enabled
                    ? 'Crie os ambientes na barra lateral. Cada um é uma pasta, com as próprias aprovações.'
                    : status.connection === 'online'
                      ? 'Este servidor ainda não tem esse recurso.'
                      : 'Sem conexão com o servidor.'}
                </div>
              </div>
              <Switch
                checked={mcp.enabled}
                disabled={!mcp.available && !mcp.enabled}
                label="Acesso por MCP"
                onChange={(on) =>
                  void run(async () => {
                    await api.sync.setMcpAccess(on)
                    await refreshSync()
                  })
                }
              />
            </div>
          </div>
          <p className="alert alert-warning">
            <TriangleAlert />
            <span>
              O que o assistente lê sai deste computador, e o servidor do ClearChat vê o que passa
              por esse acesso (o resto continua cifrado). Ele pode agir influenciado por um e-mail
              ou site malicioso: prefira aprovações que perguntem.
            </span>
          </p>
        </div>
      </PageSection>
      {(mcp.enabled || mcp.available) && (
        <PageSection title="Conectar o assistente">
          <KeySection />
        </PageSection>
      )}
    </>
  )
}
