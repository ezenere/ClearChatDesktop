// Configurações → Conta, em páginas. Sem conta pronta: entrar (servidor oficial ou self-host), numa
// página só. Pronta: a conta, Sincronizar agora, problemas, Skills (abre a aba) e Bloquear/Sair; em
// subpáginas com resumo: Dispositivos, Notificações no celular e Segurança (senha de criptografia,
// chave de recuperação). Ver docs/SYNC_PROTOCOL.md.
import {
  Bot,
  Check,
  CircleAlert,
  CircleCheck,
  Cloud,
  CloudOff,
  Copy,
  Download,
  KeyRound,
  Laptop,
  Lightbulb,
  Lock,
  LogOut,
  Monitor,
  Pencil,
  RefreshCw,
  Smartphone,
  TriangleAlert,
  X
} from 'lucide-react'
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import type { SyncDevice, SyncStatus } from '@shared/sync'
import { api, errorMessage } from '../../lib/api'
import { cn, relativeTime } from '../../lib/format'
import { useStore } from '../../store'
import { Button, IconButton, Label, Spinner, Switch } from '../ui/controls'
import { Chip } from '../ui/Chip'
import { HelpTip, Tip } from '../ui/Tooltip'
import { SecretInput } from '../ProviderForm'
import { AccountFlow } from './AccountFlow'
import { McpAccessSettings } from './McpAccess'
import { connectionLabel, mcpSummary } from '../../lib/sync'
import { settingsTabShape } from '../../lib/settingsNav'
import { buildPages } from '../ui/pageNodes'
import { PageLinkRow, PageLinks, PageSection } from '../ui/pages'
import { SettingsPages } from '../SettingsPages'

const TONE: Record<string, string> = {
  ok: 'bg-success',
  busy: 'bg-accent-strong animate-pulse-soft',
  off: 'bg-faint',
  err: 'bg-danger'
}

function DeviceIcon({ d }: { d: SyncDevice }): React.JSX.Element {
  const Icon = d.client === 'mobile' ? Smartphone : d.client === 'web' ? Monitor : Laptop
  return <Icon className="size-3.5 text-muted" />
}

interface SyncDevices {
  list: SyncDevice[] | null
  error: string | null
  reload: () => Promise<void>
}

/** Dispositivos da conta (carrega com a conta pronta e a cada mudança de conexão). */
function useSyncDevices(status: SyncStatus | null): SyncDevices {
  const [list, setList] = useState<SyncDevice[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const ready = status?.phase === 'ready'
  const connection = status?.connection
  const reload = useCallback(async () => {
    try {
      setList(await api.sync.devices())
      setError(null)
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [])
  useEffect(() => {
    if (!ready) return
    // eslint-disable-next-line react-hooks/set-state-in-effect -- carga assíncrona da lista
    void reload()
  }, [reload, ready, connection])
  return { list, error, reload }
}

function devicesSummary({ list, error }: SyncDevices): string | null {
  if (error) return 'lista indisponível'
  if (!list) return null
  const online = list.filter((d) => d.online).length
  return `${list.length} ${list.length === 1 ? 'dispositivo' : 'dispositivos'} · ${online} online`
}

function DevicesList({ devices }: { devices: SyncDevices }): React.JSX.Element {
  const { list, error, reload: load } = devices
  const [editing, setEditing] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [confirm, setConfirm] = useState<string | null>(null)
  const run = useStore((s) => s.run)
  if (error) return <p className="text-[13px] text-subtle">Lista indisponível: {error}</p>
  if (!list) return <Spinner className="size-3.5" />
  return (
    // lista = um card agrupado com divisor recuado (DESIGN §7), não `divide-y` de ponta a ponta
    <div data-testid="sync-devices" className="group-card">
      {list.map((d) => (
        <div
          key={d.id}
          data-testid="sync-device"
          className="settings-row group flex-row! items-center gap-3 hover:bg-hover"
          onMouseLeave={() => setConfirm(null)}
        >
          <div className="icon-tile relative">
            <DeviceIcon d={d} />
            <span
              className={cn(
                'absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-bg',
                d.online ? 'bg-success' : 'bg-faint'
              )}
            />
          </div>
          <div className="min-w-0 flex-1">
            {editing === d.id ? (
              <form
                className="flex gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault()
                  void run(async () => {
                    await api.sync.renameDevice(d.id, name)
                    setEditing(null)
                    await load()
                  }, 'Erro ao renomear')
                }}
              >
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="field h-8 text-[13px]"
                  autoFocus
                />
                <IconButton size="md" type="submit" label="Salvar">
                  <Check />
                </IconButton>
                <IconButton size="md" label="Cancelar" onClick={() => setEditing(null)}>
                  <X />
                </IconButton>
              </form>
            ) : (
              <>
                <div className="flex items-center gap-2 text-[14px] leading-5 text-fg">
                  {d.name}
                  {d.current && <Chip tone="accent">este dispositivo</Chip>}
                  {d.push && <Chip>notificações</Chip>}
                </div>
                <div className="mt-0.5 truncate text-[13px] leading-[18px] text-subtle">
                  {d.platform} · {d.client}
                  {d.appVersion ? ` ${d.appVersion}` : ''} ·{' '}
                  {d.online
                    ? 'online agora'
                    : d.lastSeenAt
                      ? `visto ${relativeTime(Date.parse(d.lastSeenAt))}`
                      : 'nunca conectado'}
                </div>
              </>
            )}
          </div>
          {editing !== d.id && (
            <div
              className={cn(
                'flex items-center gap-1.5 group-focus-within:opacity-100 group-hover:opacity-100',
                confirm !== d.id && 'opacity-0'
              )}
            >
              <IconButton
                size="sm"
                label="Renomear"
                onClick={() => {
                  setEditing(d.id)
                  setName(d.name)
                }}
              >
                <Pencil />
              </IconButton>
              {confirm === d.id && (
                <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>
                  Cancelar
                </Button>
              )}
              {confirm === d.id ? (
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() =>
                    void run(async () => {
                      await api.sync.revokeDevice(d.id)
                      await load()
                    }, 'Erro ao desconectar')
                  }
                >
                  {d.current ? 'Sair?' : 'Desconectar?'}
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="hover:text-danger"
                  onClick={() => setConfirm(d.id)}
                >
                  Desconectar
                </Button>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}

function PasswordChange(): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [a, setA] = useState('')
  const [b, setB] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  if (!open)
    return (
      <Button
        variant="secondary"
        icon={<KeyRound className="size-3.5" />}
        onClick={() => setOpen(true)}
      >
        Trocar senha de criptografia
      </Button>
    )
  return (
    <form
      className="card space-y-3 p-4"
      onSubmit={(e) => {
        e.preventDefault()
        if (a !== b) return setMsg({ ok: false, text: 'As senhas não conferem.' })
        setBusy(true)
        setMsg(null)
        void api.sync
          .changePassword(a)
          .then(() => {
            setMsg({
              ok: true,
              text: 'Senha trocada. Os outros dispositivos continuam funcionando.'
            })
            setA('')
            setB('')
          })
          .catch((err) => setMsg({ ok: false, text: errorMessage(err) }))
          .finally(() => setBusy(false))
      }}
    >
      <div className="grid grid-cols-2 gap-2">
        <div>
          <Label>Senha nova</Label>
          <SecretInput value={a} onChange={setA} placeholder="mín. 10 caracteres" autoFocus />
        </div>
        <div>
          <Label>Repita</Label>
          <SecretInput value={b} onChange={setB} />
        </div>
      </div>
      {msg && (
        <p className={cn('alert', msg.ok ? 'alert-success' : 'alert-danger')}>
          {msg.ok ? <CircleCheck /> : <CircleAlert />}
          <span>{msg.text}</span>
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" onClick={() => setOpen(false)}>
          Fechar
        </Button>
        <Button type="submit" variant="primary" loading={busy} disabled={!a}>
          Trocar senha
        </Button>
      </div>
    </form>
  )
}

function RecoveryKey(): React.JSX.Element {
  const [key, setKey] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [saved, setSaved] = useState(false)
  const run = useStore((s) => s.run)
  const toast = useStore((s) => s.toast)
  if (key)
    return (
      // um card só: o aviso é uma linha de texto em tom de aviso e a chave um bloco de um tom,
      // sem borda (nada de caixa com borda dentro de alerta — CFG-47)
      <div className="card space-y-3 p-4" data-testid="recovery-key">
        <p className="flex items-start gap-2 text-[13px] text-warning">
          <TriangleAlert className="mt-px size-4 shrink-0" />
          Guarde esta chave num lugar seguro — ela é mostrada só agora. A anterior deixou de valer.
        </p>
        <code className="block rounded-lg bg-control px-3 py-2.5 text-center font-mono text-[14px] select-all">
          {key}
        </code>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            icon={<Copy className="size-3.5" />}
            onClick={() => {
              void navigator.clipboard.writeText(key)
              toast('Chave copiada.', 'success')
            }}
          >
            Copiar
          </Button>
          <Button
            size="sm"
            variant="secondary"
            icon={<Download className="size-3.5" />}
            onClick={() => {
              const a = document.createElement('a')
              a.href = URL.createObjectURL(
                new Blob([`Chave de recuperação do ClearChat\n\n${key}\n`], { type: 'text/plain' })
              )
              a.download = 'clearchat-chave-de-recuperacao.txt'
              a.click()
              URL.revokeObjectURL(a.href)
            }}
          >
            Baixar .txt
          </Button>
          <label className="ml-auto flex cursor-pointer items-center gap-2 text-[13px] text-muted">
            <Switch size="sm" label="Guardei a chave" checked={saved} onChange={setSaved} />
            Guardei a chave
          </label>
          <Button size="sm" variant="primary" disabled={!saved} onClick={() => setKey(null)}>
            Concluir
          </Button>
        </div>
      </div>
    )
  return confirm ? (
    <div className="alert alert-warning items-center! py-2!">
      <TriangleAlert />
      <span className="flex-1">A chave atual deixa de funcionar.</span>
      <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
        Cancelar
      </Button>
      <Button
        size="sm"
        variant="primary"
        loading={busy}
        onClick={() => {
          setBusy(true)
          void run(() => api.sync.newRecoveryKey(), 'Erro ao gerar a chave')
            .then((r) => r && setKey(r.recoveryKey))
            .finally(() => {
              setBusy(false)
              setConfirm(false)
            })
        }}
      >
        Gerar nova chave
      </Button>
    </div>
  ) : (
    <Button
      variant="secondary"
      icon={<KeyRound className="size-3.5" />}
      onClick={() => setConfirm(true)}
    >
      Gerar nova chave de recuperação
    </Button>
  )
}

/** Linha "Skills" (abre Configurações → Skills → Skills na nuvem). */
function SkillsLink(): React.JSX.Element {
  const tick = useStore((s) => s.skillsTick)
  const setSettingsOpen = useStore((s) => s.setSettingsOpen)
  const [n, setN] = useState<{ cloud: number; here: number } | null>(null)
  useEffect(() => {
    void Promise.all([api.sync.cloudSkills(), api.sync.trackedSkills()])
      .then(([c, t]) => setN({ cloud: c.length, here: t.length }))
      .catch(() => setN(null))
  }, [tick])
  return (
    <div className="group-card">
      <PageLinkRow
        node={{
          id: 'skills',
          title: 'Skills',
          icon: Lightbulb,
          description: 'Na aba Skills — nenhuma sobe sem você ligar “Sincronizar” nela',
          summary: n ? `${n.cloud} na nuvem · ${n.here} daqui` : null
        }}
        onOpen={() => setSettingsOpen(true, 'skills/cloud')}
      />
    </div>
  )
}

/** Conta pronta: o cartão da conta, problemas, as subpáginas, Skills e Bloquear/Sair. */
function AccountHome({ status }: { status: SyncStatus }): React.JSX.Element {
  const refreshSync = useStore((s) => s.refreshSync)
  const run = useStore((s) => s.run)
  const [syncing, setSyncing] = useState(false)
  const [confirmLogout, setConfirmLogout] = useState(false)
  const conn = connectionLabel(status)
  return (
    <div className="space-y-6" data-testid="account-tab">
      {/* cabeçalho da conta como o "Perfil" do OpenBot: avatar + nome sobre a folha, sem caixa */}
      <div className="flex items-center gap-3.5">
        <div className="flex size-12 shrink-0 items-center justify-center rounded-full bg-accent-soft text-[17px] font-semibold text-accent-strong uppercase">
          {(status.account?.name || status.account?.email || '?').slice(0, 1)}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-[15px] leading-[22px] font-semibold text-fg">
            {status.account?.name || status.account?.email}
          </div>
          <div className="truncate text-[13px] text-subtle">{status.account?.email}</div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted">
            <span className="flex items-center gap-1.5" data-testid="sync-connection">
              <span className={cn('size-1.5 rounded-full', TONE[conn.tone])} />
              {conn.text}
            </span>
            <Tip label={status.server.url}>
              <span className="flex items-center gap-1">
                <Cloud className="size-3.5" /> {status.server.name ?? status.server.url}
              </span>
            </Tip>
            {status.lastSyncAt && (
              <span>última sincronização {relativeTime(status.lastSyncAt)}</span>
            )}
          </div>
        </div>
        <Button
          size="sm"
          variant="secondary"
          icon={<RefreshCw className={cn('size-3.5', syncing && 'animate-spin')} />}
          disabled={syncing}
          onClick={() => {
            setSyncing(true)
            void run(() => api.sync.syncNow(), 'Falha ao sincronizar').finally(() =>
              setSyncing(false)
            )
          }}
        >
          Sincronizar agora
        </Button>
      </div>

      {(status.error ||
        status.quota ||
        status.protocolError ||
        status.connection === 'offline') && (
        <div className="space-y-2">
          {status.protocolError && <Problem text={status.protocolError} />}
          {status.quota && <Problem text={status.quota} />}
          {status.error && <Problem text={status.error} />}
          {status.connection === 'offline' && !status.protocolError && (
            <p className="alert">
              <CloudOff />
              Sem conexão com o servidor. Você continua usando o app normalmente; as mudanças
              {status.pending
                ? ` (${status.pending} pendente${status.pending > 1 ? 's' : ''})`
                : ''}{' '}
              sobem quando a conexão voltar.
            </p>
          )}
        </div>
      )}

      <PageLinks />
      <SkillsLink />

      <div className="page-section flex flex-wrap items-center gap-2">
        <Button
          variant="ghost"
          icon={<Lock className="size-3.5" />}
          onClick={() =>
            void run(async () => {
              await api.sync.lock()
              await refreshSync()
            })
          }
        >
          Bloquear neste computador
        </Button>
        {confirmLogout ? (
          <>
            <span className="ml-auto text-[13px] text-muted">Os dados deste computador ficam.</span>
            <Button variant="ghost" onClick={() => setConfirmLogout(false)}>
              Cancelar
            </Button>
            <Button
              variant="danger"
              icon={<LogOut className="size-3.5" />}
              onClick={() =>
                void run(async () => {
                  await api.sync.logout()
                  await refreshSync()
                  setConfirmLogout(false)
                })
              }
            >
              Sair da conta
            </Button>
          </>
        ) : (
          <Button
            variant="ghost"
            className="ml-auto hover:text-danger"
            icon={<LogOut className="size-3.5" />}
            onClick={() => setConfirmLogout(true)}
          >
            Sair da conta
          </Button>
        )}
      </div>
    </div>
  )
}

/** "Avisar no celular" (mesmo layout do ToggleRow, com `disabled` quando o servidor não tem push). */
function PushNotify({ status }: { status: SyncStatus }): React.JSX.Element {
  const refreshSync = useStore((s) => s.refreshSync)
  const run = useStore((s) => s.run)
  return (
    <div className="group-card">
      <div className="settings-row flex-row! items-center gap-4" data-testid="push-notify">
        <div className="min-w-0 flex-1">
          <div className="text-[14px] leading-5 text-fg">
            Avisar no celular quando eu estiver ausente ou quando o pedido vier do celular
            <HelpTip label="Avisar no celular" className="ml-1.5 -translate-y-px">
              Aprovações, perguntas e respostas prontas. Ausente = tela bloqueada ou sem uso há 5
              minutos.
            </HelpTip>
          </div>
          {!status.push.available && (
            <div className="mt-1">
              <Chip tip="Este servidor não tem notificações push configuradas.">
                indisponível neste servidor
              </Chip>
            </div>
          )}
        </div>
        <div>
          <Switch
            checked={status.push.enabled}
            disabled={!status.push.available}
            label="Avisar no celular"
            onChange={(on) => {
              void run(async () => {
                await api.sync.setPushNotify(on)
                await refreshSync()
              })
            }}
          />
        </div>
      </div>
    </div>
  )
}

function Security(): React.JSX.Element {
  return (
    <>
      <PageSection
        first
        title="Senha de criptografia"
        help="Protege a chave que cifra os seus dados. Trocar a senha não troca essa chave: os outros dispositivos continuam funcionando."
      >
        <div>
          <PasswordChange />
        </div>
      </PageSection>
      <PageSection
        title="Chave de recuperação"
        help="Abre a conta se você esquecer a senha (depois pede uma senha nova). É mostrada uma vez só; gerar outra invalida a anterior."
      >
        <div>
          <RecoveryKey />
        </div>
      </PageSection>
    </>
  )
}

function Problem({ text }: { text: string }): React.JSX.Element {
  return (
    <p className="alert alert-danger">
      <CircleAlert />
      <span>{text}</span>
    </p>
  )
}

/** Configurações → Conta: entrar (sem conta pronta) ou a conta com as subpáginas. */
export function AccountPages(): React.JSX.Element {
  const status = useStore((s) => s.sync)
  const refreshSync = useStore((s) => s.refreshSync)
  const [, force] = useState(0)
  const ready = status?.phase === 'ready' ? status : null
  const devices = useSyncDevices(ready)

  useEffect(() => {
    void refreshSync()
    // "última sincronização há N min" / "visto há N min" andam sozinhos
    const t = setInterval(() => force((x) => x + 1), 30_000)
    return () => clearInterval(t)
  }, [refreshSync])

  const root = buildPages(settingsTabShape('account'), {
    '': {
      aside: (
        <Chip
          tone="success"
          tip="Zero-knowledge: tudo é cifrado (AES-256-GCM) neste computador com uma chave que só existe nos seus dispositivos. O servidor guarda apenas dados cifrados e o e-mail da conta."
        >
          cifrado ponta a ponta
        </Chip>
      ),
      links: 'none',
      render: (): ReactNode =>
        !status ? (
          <Spinner className="size-4" />
        ) : ready ? (
          <AccountHome status={ready} />
        ) : (
          // sem card em volta (CFG-46): o fluxo fica direto na folha, como as outras páginas
          <div data-testid="account-tab">
            <AccountFlow />
          </div>
        )
    },
    devices: ready && {
      icon: Laptop,
      description: 'Onde a conta está conectada — renomear ou desconectar',
      summary: devicesSummary(devices),
      help: 'Cada chat roda num dispositivo (o host); os outros viram controle remoto enquanto ele está online.',
      render: () => <DevicesList devices={devices} />
    },
    notifications: ready && {
      icon: Smartphone,
      description: 'Aprovações, perguntas e respostas prontas enquanto você está longe',
      summary: !ready.push.available
        ? 'indisponível neste servidor'
        : ready.push.enabled
          ? 'ligadas'
          : { text: 'desligadas', changed: true },
      help: 'O aviso vai cifrado de ponta a ponta para o app do celular (o servidor não lê o conteúdo). Vale para os chats que este computador executa.',
      render: () => <PushNotify status={ready} />
    },
    mcp: ready && {
      icon: Bot,
      description: 'Deixar um assistente de fora, como o Claude Duet, trabalhar neste computador',
      summary: mcpSummary(ready),
      help: 'O assistente usa o terminal e os arquivos dos chats que você escolher, ou manda mensagens a eles. As ações passam pelas mesmas aprovações do app, e ele nunca aprova nada.',
      render: () => <McpAccessSettings status={ready} />
    },
    security: ready && {
      icon: KeyRound,
      description: 'Senha de criptografia e chave de recuperação',
      summary: ready.remember ? 'chave no chaveiro' : 'chave só na memória',
      aside: (
        <Chip
          tip={
            ready.remember
              ? 'A chave de decifragem está guardada no chaveiro deste computador.'
              : 'A chave de decifragem fica só na memória: o app pede a senha a cada abertura.'
          }
        >
          {ready.remember ? 'chave no chaveiro' : 'chave só na memória'}
        </Chip>
      ),
      render: () => <Security />
    }
  })!
  return <SettingsPages root={root} />
}
