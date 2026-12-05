// Configurações → Conectores (servidores MCP), em páginas:
//   Conectores — a lista com o estado deste aparelho; "Ativar neste computador" (com o comando
//     exato) e "Entrar" (OAuth) direto na linha; a linha abre o conector. Adicionar conector (`new`)
//     e Importar… (`import`) abrem subpáginas.
//   <conector> — estado e ações (ativar/desativar, entrar/sair, reconectar; editar e apagar no
//     cabeçalho), a aprovação padrão e as tools (o que o servidor declara + aprovação por tool com ★
//     no padrão do conector). Mais específico em subpáginas: Instruções do servidor, Ajustes deste
//     computador (stdio) e Log; Editar (`edit`) é o formulário.
// Um link de fora ("Configurações → Conectores" de um card/painel, `mcpFocus`) abre o conector.
import {
  ChevronRight,
  FileJson,
  FileText,
  LogIn,
  LogOut,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  ScrollText,
  ShieldAlert,
  SlidersHorizontal,
  Trash2
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { mcpLabel, type McpApprovalMode, type McpServerDef, type McpServerView } from '@shared/mcp'
import { api } from '../../lib/api'
import { cn } from '../../lib/format'
import {
  mcpOverrideDraftOf,
  mcpOverrideOf,
  mcpRunsHere,
  mcpToolTitle,
  mcpTransportLabel,
  type McpOverrideDraft
} from '../../lib/mcp'
import { settingsTabShape } from '../../lib/settingsNav'
import { useStore } from '../../store'
import { OptionRow } from '../panel/fields'
import { Chip } from '../ui/Chip'
import { AutoTextarea, Button, Spinner, Switch } from '../ui/controls'
import { buildPages, usePageNav, type PageNode } from '../ui/pageNodes'
import { PageSection } from '../ui/pages'
import { SettingsPages } from '../SettingsPages'
import { KvRows, McpHintChips, McpModeSelector, McpStatusLine } from './McpControls'
import { McpImport } from './McpImport'
import { McpServerForm } from './McpServerForm'
import { cancelMcpLogin, mcpLogin, useMcpLogin } from './mcpLogin'

/** Configurações → Conectores: a lista, um conector por subpágina, Novo conector e Importar. */
export function McpPages(): React.JSX.Element {
  const views = useStore((s) => s.mcp)
  const loadMcp = useStore((s) => s.loadMcp)
  const focus = useStore((s) => s.mcpFocus)
  const go = useStore((s) => s.setSettingsPath)

  useEffect(() => {
    void loadMcp()
  }, [loadMcp])

  // link "Configurações → Conectores" vindo de um card/painel: abre a página daquele conector
  useEffect(() => {
    if (!focus) return
    go([focus])
    useStore.setState({ mcpFocus: null })
  }, [focus, go])

  const names = views?.map((v) => v.server.name) ?? []
  const root = buildPages(settingsTabShape('mcp'), {
    '': {
      title: 'Conectores · Servidores MCP',
      help: <McpHelpText />,
      helpWide: true,
      links: 'none',
      render: () => <McpList />,
      child: (id) => {
        const v = views?.find((x) => x.server.id === id)
        return v ? connectorPage(v, names, go) : null
      }
    },
    new: {
      help: 'Local (stdio): um programa que roda neste computador. Remoto (HTTP): um endereço, com cabeçalhos ou login OAuth.',
      render: () => <McpServerForm taken={names} onDone={(v) => go(v ? [v.server.id] : [])} />
    },
    import: {
      help: 'Lê o JSON de outro app (formato "mcpServers") e mostra o que vai entrar antes de gravar. Os locais ainda precisam ser ativados neste computador.',
      render: () => <McpImport onDone={() => go([])} />
    }
  })!
  return <SettingsPages root={root} />
}

/** (?) do título da aba. */
function McpHelpText(): React.JSX.Element {
  return (
    <>
      <p>
        Servidores MCP (Model Context Protocol) dão ao agente ferramentas de outros programas e
        serviços. O modelo vê cada uma como <span className="font-mono">mcp__nome__tool</span>.
      </p>
      <p>
        <b className="text-fg">Local (stdio)</b>: um programa que roda neste computador — só depois
        de “Ativar neste computador” (cada computador ativa o seu).{' '}
        <b className="text-fg">Remoto (HTTP)</b>: um endereço; com OAuth, cada aparelho entra uma
        vez.
      </p>
      <p>
        O cadastro sincroniza entre os aparelhos; a ativação, os ajustes e os logins ficam neste.
        Cada chat ou persona escolhe os conectores que usa (Tools → Conectores).
      </p>
    </>
  )
}

const stdioNeedsActivation = (v: McpServerView): boolean =>
  v.server.transport.type === 'stdio' &&
  (v.status.unavailable === 'not-activated' || v.status.unavailable === 'command-changed')

/** Ação com "ocupado" no botão; recarrega a lista no fim. */
function useMcpAct(): {
  busy: string | null
  act: (key: string, fn: () => Promise<unknown>, err: string) => Promise<void>
} {
  const run = useStore((st) => st.run)
  const loadMcp = useStore((st) => st.loadMcp)
  const [busy, setBusy] = useState<string | null>(null)
  const act = async (key: string, fn: () => Promise<unknown>, err: string): Promise<void> => {
    setBusy(key)
    await run(fn, err)
    await loadMcp()
    setBusy(null)
  }
  return { busy, act }
}

// ── Lista ───────────────────────────────────────────────────────────────────

function McpList(): React.JSX.Element {
  const views = useStore((s) => s.mcp)
  const { open } = usePageNav()
  if (!views) return <Spinner />
  // uma lista = um card agrupado (uma linha por conector); adicionar/importar = botões no topo
  return (
    <div data-testid="mcp-settings" className="space-y-3">
      <div className="flex justify-end gap-1.5">
        <Button
          size="sm"
          variant="ghost"
          icon={<FileJson className="size-3.5" />}
          onClick={() => open('import')}
        >
          Importar…
        </Button>
        <Button
          size="sm"
          variant="secondary"
          icon={<Plus className="size-3.5" />}
          onClick={() => open('new')}
        >
          Adicionar conector
        </Button>
      </div>
      <div className="group-card">
        {views.length === 0 && (
          <div className="settings-row text-[13px] text-subtle">Nenhum conector ainda.</div>
        )}
        {views.map((v) => (
          <McpServerRow key={v.server.id} view={v} onOpen={() => open(v.server.id)} />
        ))}
      </div>
    </div>
  )
}

/** Linha da lista: nome, transporte e estado; "Ativar"/"Entrar" à direita; o resto abre a página. */
function McpServerRow({
  view,
  onOpen
}: {
  view: McpServerView
  onOpen: () => void
}): React.JSX.Element {
  const s = view.server
  const { busy, act } = useMcpAct()
  const [confirm, setConfirm] = useState(false)
  const needsActivation = stdioNeedsActivation(view)
  return (
    <div
      data-testid="mcp-server"
      data-name={s.name}
      data-state={view.status.unavailable ?? view.status.state}
      className="settings-row p-0!"
    >
      <div className="group relative flex min-h-[56px] items-center gap-3 px-4 py-2.5 hover:bg-hover">
        <span className="icon-tile group-hover:text-fg">
          <Plug />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            {/* o botão cobre a linha toda (after:inset-0); as ações ficam por cima (z-10) */}
            <button
              type="button"
              data-testid="mcp-open"
              onClick={onOpen}
              className="min-w-0 truncate text-left text-[14px] leading-5 text-fg outline-none after:absolute after:inset-0 focus-visible:after:ring-[1.5px] focus-visible:after:ring-subtle focus-visible:after:ring-inset"
            >
              {mcpLabel(s)}
            </button>
            {s.title && <span className="shrink-0 text-[12px] text-subtle">{s.name}</span>}
            <Chip testId="mcp-transport">{mcpTransportLabel(s)}</Chip>
            {s.oauth && <Chip>OAuth</Chip>}
          </div>
          <McpStatusLine view={view} className="mt-0.5 text-[13px]" />
        </div>
        <div className="relative z-10 flex shrink-0 items-center gap-1">
          {needsActivation && <ActivateButton view={view} onClick={() => setConfirm(true)} />}
          <McpLoginButtons view={view} />
        </div>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-faint group-hover:text-muted" />
      </div>
      <McpLoginError id={s.id} />
      {confirm && view.commandText && (
        <ActivateConfirm
          view={view}
          busy={busy === 'activate'}
          onCancel={() => setConfirm(false)}
          onConfirm={() =>
            void act('activate', () => api.mcp.activate(s.id), 'Erro ao ativar').then(() =>
              setConfirm(false)
            )
          }
        />
      )}
    </div>
  )
}

function ActivateButton({
  view,
  onClick
}: {
  view: McpServerView
  onClick: () => void
}): React.JSX.Element {
  return (
    <Button
      size="sm"
      variant={view.status.unavailable === 'command-changed' ? 'warning' : 'secondary'}
      icon={<ShieldAlert className="size-3.5" />}
      onClick={onClick}
    >
      Ativar neste computador
    </Button>
  )
}

/** Entrar / aguardando o navegador + Cancelar / Sair (`logout`: só na página do conector). */
function McpLoginButtons({
  view,
  logout
}: {
  view: McpServerView
  logout?: boolean
}): React.JSX.Element | null {
  const s = view.server
  const login = useMcpLogin(s.id)
  const { busy, act } = useMcpAct()
  if (!s.oauth) return null
  if (login.waiting)
    return (
      <span className="flex items-center gap-1.5">
        <span
          data-testid="mcp-login-waiting"
          className="flex items-center gap-1.5 text-[12px] text-accent-strong"
        >
          <Spinner className="size-3 text-accent-strong" /> Aguardando o navegador…
        </span>
        <Button size="sm" variant="ghost" onClick={() => cancelMcpLogin(s.id)}>
          Cancelar
        </Button>
      </span>
    )
  if (view.hasLogin)
    return logout ? (
      <Button
        size="sm"
        variant="ghost"
        icon={<LogOut className="size-3.5" />}
        loading={busy === 'logout'}
        onClick={() => void act('logout', () => api.mcp.logout(s.id), 'Erro ao sair')}
      >
        Sair
      </Button>
    ) : null
  return (
    <Button
      size="sm"
      variant={view.status.state === 'needs-auth' ? 'warning' : 'secondary'}
      icon={<LogIn className="size-3.5" />}
      onClick={() => void mcpLogin(s.id)}
    >
      Entrar
    </Button>
  )
}

function McpLoginError({ id }: { id: string }): React.JSX.Element | null {
  const { error } = useMcpLogin(id)
  if (!error) return null
  return (
    <div className="px-4 pb-3">
      <p data-testid="mcp-login-error" className="alert alert-danger text-danger">
        {error}
      </p>
    </div>
  )
}

/** Confirmação de "Ativar neste computador": o comando EXATO que vai rodar + o aviso. */
function ActivateConfirm({
  view,
  busy,
  onCancel,
  onConfirm
}: {
  view: McpServerView
  busy: boolean
  onCancel: () => void
  onConfirm: () => void
}): React.JSX.Element {
  const t = view.server.transport
  const env =
    t.type === 'stdio' ? Object.keys({ ...t.env, ...(view.local.override?.env ?? {}) }) : []
  return (
    <div className="px-4 pb-3">
      <div
        data-testid="mcp-activate-confirm"
        className="alert alert-warning block animate-fade-in space-y-2.5"
      >
        <div className="text-[13px] text-fg">
          Ativar <b className="font-medium">{mcpLabel(view.server)}</b> neste computador?
        </div>
        <pre
          data-testid="mcp-activate-command"
          className="overflow-x-auto rounded-lg bg-control px-3 py-2 font-mono text-[12.5px] whitespace-pre-wrap break-all text-fg"
        >
          {view.commandText}
        </pre>
        <div className="flex flex-wrap items-center gap-2">
          <p className="flex items-center gap-1.5 text-[13px] text-warning">
            <ShieldAlert className="size-4 shrink-0" />
            Roda como um programa neste computador, com as suas permissões.
          </p>
          {env.length > 0 && (
            <Chip tip={`Variáveis de ambiente (valores não mostrados): ${env.join(', ')}`}>
              + {env.length} {env.length === 1 ? 'variável' : 'variáveis'}
            </Chip>
          )}
          <span className="ml-auto flex gap-1.5">
            <Button size="sm" variant="ghost" onClick={onCancel}>
              Cancelar
            </Button>
            <Button
              size="sm"
              variant="primary"
              loading={busy}
              data-testid="mcp-activate-apply"
              onClick={onConfirm}
            >
              Ativar
            </Button>
          </span>
        </div>
      </div>
    </div>
  )
}

// ── Um conector ─────────────────────────────────────────────────────────────

const overrideParts = (v: McpServerView): string[] => {
  const o = v.local.override
  return [
    o?.args && 'argumentos',
    o?.env &&
      `${Object.keys(o.env).length} ${Object.keys(o.env).length === 1 ? 'variável' : 'variáveis'}`,
    o?.cwd !== undefined && 'pasta'
  ].filter(Boolean) as string[]
}

/** Página de um conector (filho dinâmico da lista) com as subpáginas dele. */
function connectorPage(v: McpServerView, names: string[], go: (path: string[]) => void): PageNode {
  const s = v.server
  const instructions = s.tools?.instructions
  const log = v.status.log
  const parts = overrideParts(v)
  const children: PageNode[] = []
  if (instructions)
    children.push({
      id: 'instructions',
      title: 'Instruções do servidor',
      icon: FileText,
      description: 'Como o servidor pede que as tools sejam usadas',
      summary: `${instructions.length.toLocaleString('pt-BR')} caracteres`,
      help: 'Texto que o servidor manda junto com as tools. Só vai ao modelo nos chats e personas que ligarem “Instruções do servidor” (Tools → Conectores).',
      render: () => (
        <pre
          data-testid="mcp-instructions"
          className="overflow-auto rounded-lg bg-control px-3 py-2.5 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap text-fg"
        >
          {instructions}
        </pre>
      )
    })
  if (s.transport.type === 'stdio')
    children.push({
      id: 'override',
      title: 'Ajustes deste computador',
      icon: SlidersHorizontal,
      description: 'Outros argumentos, variáveis ou pasta só aqui',
      summary: { text: parts.length ? parts.join(' · ') : 'sem ajustes', changed: !!parts.length },
      help: 'Caminhos que mudam entre máquinas: valem só neste computador (nunca sincronizam). Mudar o comando efetivo pede ativar de novo.',
      render: () => <McpOverrideEditor key={s.id} view={v} />
    })
  if (log.length || v.status.error)
    children.push({
      id: 'log',
      title: 'Log',
      icon: ScrollText,
      description: 'O que o servidor escreveu e os eventos da conexão',
      summary: v.status.error
        ? { text: 'com erro', changed: true }
        : `${log.length} ${log.length === 1 ? 'linha' : 'linhas'}`,
      help: 'Últimas linhas do stderr (local) e eventos da conexão, neste computador.',
      render: () => <McpLog view={v} />
    })
  const edit: PageNode = {
    id: 'edit',
    title: 'Editar',
    render: () => (
      <McpServerForm
        key={s.id}
        server={s}
        taken={names.filter((n) => n !== s.name)}
        onDone={() => go([s.id])}
      />
    )
  }
  return {
    id: s.id,
    title: mcpLabel(s),
    aside: <McpServerHeadActions view={v} />,
    render: () => <McpServerPage view={v} />,
    children,
    // editar abre pelo botão do cabeçalho (não vira linha)
    child: (seg) => (seg === 'edit' ? edit : null)
  }
}

/** Editar / Apagar à direita do título da página do conector. */
function McpServerHeadActions({ view }: { view: McpServerView }): React.JSX.Element {
  const s = view.server
  const { open, go } = usePageNav()
  const { busy, act } = useMcpAct()
  const [confirm, setConfirm] = useState(false)
  return (
    <div className="ml-auto flex items-center gap-1" onMouseLeave={() => setConfirm(false)}>
      <Button
        size="sm"
        variant="ghost"
        icon={<Pencil className="size-3.5" />}
        onClick={() => open('edit')}
      >
        Editar
      </Button>
      {confirm ? (
        <>
          <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
            Cancelar
          </Button>
          <Button
            size="sm"
            variant="danger"
            loading={busy === 'delete'}
            onClick={() =>
              void act('delete', () => api.mcp.delete(s.id), 'Erro ao apagar').then(() => go([]))
            }
          >
            Apagar conector?
          </Button>
        </>
      ) : (
        <Button
          size="sm"
          variant="ghost"
          className="text-danger hover:text-danger"
          icon={<Trash2 className="size-3.5" />}
          onClick={() => setConfirm(true)}
        >
          Apagar
        </Button>
      )}
    </div>
  )
}

function McpServerPage({ view }: { view: McpServerView }): React.JSX.Element {
  const s = view.server
  const run = useStore((st) => st.run)
  const loadMcp = useStore((st) => st.loadMcp)
  const { busy, act } = useMcpAct()
  const [confirm, setConfirm] = useState(false)
  const stdio = s.transport.type === 'stdio'
  const needsActivation = stdioNeedsActivation(view)
  const runsHere = mcpRunsHere(view)
  const tools = s.tools?.tools ?? []
  const target = s.transport.type === 'stdio' ? view.commandText : s.transport.url
  const info = [
    s.tools?.server &&
      `${s.tools.server.title || s.tools.server.name}${s.tools.server.version ? ` ${s.tools.server.version}` : ''}`,
    view.status.protocolVersion && `protocolo ${view.status.protocolVersion}`
  ].filter(Boolean) as string[]
  const saveApproval = (approval: McpServerDef['approval']): void =>
    void run(async () => {
      await api.mcp.update(s.id, { approval })
      await loadMcp()
    }, 'Erro ao salvar a aprovação')
  const setToolMode = (tool: string, m: McpApprovalMode): void => {
    const next = { ...(s.approval.tools ?? {}) }
    if (m === s.approval.mode) delete next[tool]
    else next[tool] = m
    saveApproval({ mode: s.approval.mode, ...(Object.keys(next).length ? { tools: next } : {}) })
  }

  return (
    <>
      <div
        data-testid="mcp-server"
        data-name={s.name}
        data-state={view.status.unavailable ?? view.status.state}
        className="group-card"
      >
        <div className="settings-row flex-row! flex-wrap items-center gap-x-3 gap-y-2">
          <div className="min-w-0 flex-1 space-y-1.5">
            <McpStatusLine view={view} className="text-[14px]" />
            <div className="flex flex-wrap items-center gap-1.5">
              <Chip testId="mcp-transport">{mcpTransportLabel(s)}</Chip>
              <Chip tip={`O modelo vê as tools deste conector como mcp__${s.name}__…`}>
                <span className="font-mono">{s.name}</span>
              </Chip>
              {s.oauth && <Chip tip="Login OAuth por aparelho">OAuth</Chip>}
              {info.map((i) => (
                <Chip key={i}>{i}</Chip>
              ))}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1">
            {needsActivation && <ActivateButton view={view} onClick={() => setConfirm(true)} />}
            {stdio && !needsActivation && (
              <Button
                size="sm"
                variant="ghost"
                loading={busy === 'deactivate'}
                onClick={() =>
                  void act('deactivate', () => api.mcp.deactivate(s.id), 'Erro ao desativar')
                }
              >
                Desativar
              </Button>
            )}
            <McpLoginButtons view={view} logout />
            {runsHere && (
              <Button
                size="sm"
                variant="ghost"
                icon={
                  <RefreshCw className={cn('size-3.5', busy === 'reconnect' && 'animate-spin')} />
                }
                disabled={busy === 'reconnect'}
                onClick={() =>
                  void act('reconnect', () => api.mcp.reconnect(s.id), 'Erro ao reconectar')
                }
              >
                Reconectar
              </Button>
            )}
          </div>
        </div>
        {target && (
          <div className="settings-row flex-row! items-center gap-4">
            <span className="shrink-0 text-[14px] leading-5 text-fg">
              {stdio ? 'Comando' : 'URL'}
            </span>
            <code
              title={target}
              className="ml-auto min-w-0 truncate font-mono text-[12.5px] text-subtle"
            >
              {target}
            </code>
          </div>
        )}
        <McpLoginError id={s.id} />
        {confirm && view.commandText && (
          <ActivateConfirm
            view={view}
            busy={busy === 'activate'}
            onCancel={() => setConfirm(false)}
            onConfirm={() =>
              void act('activate', () => api.mcp.activate(s.id), 'Erro ao ativar').then(() =>
                setConfirm(false)
              )
            }
          />
        )}
      </div>

      <div data-testid="mcp-server-body">
        <PageSection
          first
          title="Aprovação padrão"
          help="Vale para as tools deste conector sem exceção própria (a ★ nas tools marca este padrão). Smart-Approve usa o juiz do chat; sem modelo, pergunta. As dicas do servidor nunca liberam nada sozinhas."
        >
          <McpModeSelector
            value={s.approval.mode}
            onChange={(mode) => saveApproval({ ...s.approval, mode })}
            label={`Aprovação padrão: ${mcpLabel(s)}`}
            testId="mcp-default-mode"
          />
        </PageSection>

        <PageSection
          title={
            <>
              Tools{' '}
              <span className="ml-0.5 text-[13px] font-normal text-faint tabular-nums">
                {tools.length}
              </span>
            </>
          }
          aside={
            tools.length > 0 && (
              <Chip tip="Nomes, títulos, descrições e dicas vêm do servidor — não confiáveis; vão ao modelo como o servidor mandou.">
                declaradas pelo servidor
              </Chip>
            )
          }
        >
          {tools.length === 0 ? (
            <p className="text-[13px] text-subtle">
              Nenhuma tool vista ainda{runsHere ? ' — reconecte para listar.' : '.'}
            </p>
          ) : (
            <ul data-testid="mcp-tools" className="group-card">
              {tools.map((t) => {
                const own = s.approval.tools?.[t.name] ?? null
                const title = mcpToolTitle(t)
                return (
                  <li
                    key={t.name}
                    data-testid="mcp-tool"
                    data-tool={t.name}
                    className="settings-row"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[13px] text-fg">{t.name}</span>
                      {title !== t.name && (
                        <span className="truncate text-[13px] text-muted">{title}</span>
                      )}
                      <McpHintChips tool={t} />
                      <div className="ml-auto max-w-full">
                        <McpModeSelector
                          size="sm"
                          value={own}
                          defaultMode={s.approval.mode}
                          onChange={(m) => setToolMode(t.name, m)}
                          label={`Aprovação: ${t.name}`}
                          testId={`mcp-tool-mode-${t.name}`}
                        />
                      </div>
                    </div>
                    {t.description && (
                      <p
                        title={t.description}
                        className="mt-1 line-clamp-2 text-[13px] leading-[18px] text-subtle"
                      >
                        {t.description}
                      </p>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
        </PageSection>
      </div>
    </>
  )
}

/** Log do conector: o erro atual (se houver) e as linhas guardadas. */
function McpLog({ view }: { view: McpServerView }): React.JSX.Element {
  const { error, log } = view.status
  return (
    <div className="space-y-2.5">
      {error && (
        <p
          data-testid="mcp-log-error"
          className="alert alert-danger whitespace-pre-wrap text-danger"
        >
          {error}
        </p>
      )}
      {log.length > 0 && (
        <pre
          data-testid="mcp-log"
          className="overflow-auto rounded-lg bg-control px-3 py-2.5 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-muted"
        >
          {log.join('\n')}
        </pre>
      )}
    </div>
  )
}

/** Ajustes deste computador (stdio): argumentos, variáveis e pasta só deste aparelho. */
function McpOverrideEditor({ view }: { view: McpServerView }): React.JSX.Element {
  const s = view.server
  const run = useStore((st) => st.run)
  const loadMcp = useStore((st) => st.loadMcp)
  const [d, setD] = useState<McpOverrideDraft>(() => mcpOverrideDraftOf(view.local.override))
  const [saving, setSaving] = useState(false)
  const o = view.local.override
  const t = s.transport.type === 'stdio' ? s.transport : null
  const needsActivation = stdioNeedsActivation(view)
  const save = async (override: ReturnType<typeof mcpOverrideOf>): Promise<void> => {
    setSaving(true)
    await run(() => api.mcp.setOverride(s.id, override), 'Erro ao salvar os ajustes')
    await loadMcp()
    setSaving(false)
  }
  return (
    <div data-testid="mcp-override">
      <PageSection
        first
        title="Comando neste computador"
        help="O que roda aqui: o cadastro com os ajustes abaixo."
        aside={
          needsActivation && (
            <Chip tone="warning" tip="Volte ao conector e use “Ativar neste computador”.">
              precisa ativar de novo
            </Chip>
          )
        }
      >
        <code className="block rounded-lg bg-control px-3 py-2.5 font-mono text-[12.5px] break-all whitespace-pre-wrap text-fg">
          {view.commandText}
        </code>
      </PageSection>
      {/* opção = linha de card agrupado: título + valor herdado como descrição, switch à direita */}
      <div className="page-section">
        <OptionRow
          label="Outros argumentos neste computador"
          status={!d.useArgs && <FromRegistry value={t?.args.join(' ') || '(nenhum)'} />}
          control={
            <Switch
              checked={d.useArgs}
              label="Outros argumentos neste computador"
              onChange={(useArgs) => setD({ ...d, useArgs })}
            />
          }
        >
          {d.useArgs && (
            <AutoTextarea
              value={d.args}
              aria-label="Argumentos deste computador (um por linha)"
              placeholder="um por linha"
              spellCheck={false}
              minRows={2}
              maxRows={8}
              onChange={(e) => setD({ ...d, args: e.target.value })}
              className="field mt-2 font-mono text-[12.5px]"
            />
          )}
        </OptionRow>
      </div>
      <PageSection title="Variáveis" help="Somadas às do cadastro (as daqui vencem).">
        <KvRows
          rows={d.env}
          what="variável deste computador"
          keyPlaceholder="NOME"
          valuePlaceholder="valor"
          addLabel="Adicionar variável"
          onChange={(env) => setD({ ...d, env })}
        />
      </PageSection>
      <div className="page-section">
        <OptionRow
          label="Outra pasta neste computador"
          status={!d.useCwd && <FromRegistry value={t?.cwd || 'pasta pessoal'} />}
          control={
            <Switch
              checked={d.useCwd}
              label="Outra pasta neste computador"
              onChange={(useCwd) => setD({ ...d, useCwd })}
            />
          }
        >
          {d.useCwd && (
            <input
              value={d.cwd}
              aria-label="Pasta deste computador"
              placeholder="pasta pessoal"
              spellCheck={false}
              onChange={(e) => setD({ ...d, cwd: e.target.value })}
              className="field mt-2 h-8 w-full py-0 font-mono text-[12.5px]"
            />
          )}
        </OptionRow>
      </div>
      <div className="page-section flex justify-end gap-1.5">
        {o && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setD(mcpOverrideDraftOf(undefined))
              void save(null)
            }}
          >
            Remover ajustes
          </Button>
        )}
        <Button
          size="sm"
          variant="primary"
          loading={saving}
          onClick={() => void save(mcpOverrideOf(d))}
        >
          Salvar ajustes
        </Button>
      </div>
    </div>
  )
}

/** Valor do cadastro (sincronizado) quando o ajuste daqui está desligado. */
function FromRegistry({ value }: { value: string }): React.JSX.Element {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Chip tip="Vem do cadastro do conector (igual em todos os aparelhos).">do cadastro</Chip>
      <code title={value} className="truncate font-mono text-[12.5px] text-subtle">
        {value}
      </code>
    </span>
  )
}
