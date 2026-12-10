// Seção "Conectores" da aba Tools (painel do chat e editor de personas): liga/desliga cada conector
// do cadastro (`ChatConfig.mcpServers[id]`, uma unidade da herança por servidor) e, em "Ajustes dos
// conectores", as tools de cada um, as instruções do servidor (desligadas por padrão — nada
// escondido) e os conectores nos subagentes. O cadastro é global (Configurações → Conectores).
import { ArrowUpRight, Plug } from 'lucide-react'
import { useEffect, useMemo } from 'react'
import { compactToolsOn, sendsCompact, sentToolDefinition } from '@shared/compactTools'
import {
  mcpInstructionsBlock,
  mcpLabel,
  mcpToolDefinition,
  type McpServerChoice,
  type McpServerView,
  type McpToolEntry
} from '@shared/mcp'
import { isNativeMode, messagesApiTool, type ToolSearchModeView } from '@shared/toolSearch'
import type { ChatConfig } from '@shared/types'
import { cn } from '../../lib/format'
import {
  mcpChoiceOf,
  mcpChoicesOf,
  mcpDetailsSummary,
  mcpEntriesHere,
  mcpHintChips,
  mcpRunsHere,
  mcpSummary,
  mcpToolTitle,
  mcpUnavailableReason,
  withMcpChoice,
  withMcpTool
} from '../../lib/mcp'
import { useToolSearchMode } from '../../lib/useToolSearchMode'
import { useStore } from '../../store'
import { useChatEnv } from '../../lib/chatEnv'
import { hostMcpViews } from '../../lib/hostEnv'
import type { CfgProps } from '../panel/editors'
import { CollapsibleSection, OptionRow, ToggleRow } from '../panel/fields'
import { ToolFullChip } from '../panel/ToolFullChip'
import { Chip } from '../ui/Chip'
import { Button, IconButton, Switch } from '../ui/controls'
import { ApiInfo, C, Tip } from '../ui/Tooltip'

const unit = (id: string): string => `mcpServers.${id}`

export function McpSection({
  cfg,
  patch,
  chatScope,
  chatId,
  part
}: CfgProps & {
  chatScope?: boolean
  chatId?: string
  /** Pedaço mostrado numa página das configurações (sem = tudo). */
  part?: 'main' | 'details'
}): React.JSX.Element {
  const localViews = useStore((s) => s.mcp)
  const loadMcp = useStore((s) => s.loadMcp)
  const openMcp = useStore((s) => s.openMcp)
  const tsView = useToolSearchMode(cfg, chatId)
  useEffect(() => {
    if (!localViews) void loadMcp()
  }, [localViews, loadMcp])
  // chat que roda em outro dispositivo (1.28.0): o estado de cada conector é o do HOST; ativar /
  // entrar seria neste aparelho (não vale lá) e a prévia da request seria a montada aqui — somem
  const { remote, env, phone } = useChatEnv()
  const views = useMemo(
    () => (remote ? hostMcpViews(localViews, env, phone) : localViews),
    [remote, localViews, env, phone]
  )
  const list = views ?? []
  const choices = mcpChoicesOf(cfg)
  const set = (id: string, c: McpServerChoice): void =>
    patch({ mcpServers: withMcpChoice(cfg, id, c) } as Partial<ChatConfig>)
  const entries = mcpEntriesHere(cfg, list)
  const where = chatScope ? 'neste chat' : 'nesta persona'
  const anyOn = list.some((v) => choices[v.server.id]?.on)

  return (
    <CollapsibleSection
      id="mcp"
      title="Conectores"
      section="conectores"
      focusIds={['mcp-subagentes']}
      summary={mcpSummary(cfg, views)}
      inherit={[...list.map((v) => unit(v.server.id)), 'mcpSubagents']}
      inheritClosed
      help="Servidores MCP do cadastro (Configurações → Conectores). Ligado: as tools dele vão na request como mcp__<nome>__<tool>, com a aprovação definida no conector."
      aside={
        remote ? undefined : <McpSendInfo cfg={cfg} views={list} entries={entries} view={tsView} />
      }
    >
      <div data-testid={chatScope ? 'mcp-panel' : 'preset-mcp'} className="space-y-3">
        {part !== 'details' && (
          <>
            {list.length === 0 ? (
              <div className="group-card">
                <div className="settings-row flex-row! items-center gap-2 text-[13px] text-subtle">
                  Nenhum conector cadastrado.
                  {!remote && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="ml-auto flex-row-reverse"
                      icon={<ArrowUpRight className="size-3.5" />}
                      onClick={() => openMcp()}
                    >
                      Adicionar
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <div className="group-card">
                {list.map((v) => (
                  <ServerRow
                    key={v.server.id}
                    view={v}
                    choice={mcpChoiceOf(cfg, v.server.id)}
                    onChange={(c) => set(v.server.id, c)}
                    onOpen={remote ? undefined : () => openMcp(v.server.id)}
                    host={remote?.hostName}
                  />
                ))}
              </div>
            )}
            {list.length > 0 && (
              <div className="flex min-h-7 items-center px-0.5 text-[13px] text-subtle">
                <span>
                  {anyOn ? (
                    <>
                      <span className="text-fg tabular-nums">{entries.length}</span>{' '}
                      {entries.length === 1 ? 'tool vai' : 'tools vão'} {where}
                    </>
                  ) : (
                    `Nenhum conector ligado ${where}`
                  )}
                </span>
                {!remote && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="-mr-2 ml-auto flex-row-reverse"
                    icon={<ArrowUpRight className="size-3.5" />}
                    onClick={() => openMcp()}
                  >
                    Conectores
                  </Button>
                )}
              </div>
            )}
          </>
        )}

        {part !== 'main' && (
          <CollapsibleSection
            id="mcp-details"
            level="sub"
            title="Ajustes dos conectores"
            summary={mcpDetailsSummary(cfg, views)}
            focusIds={['mcp-subagentes']}
          >
            {list
              .filter((v) => v.server.tools?.tools.length || v.server.tools?.instructions)
              .map((v) => (
                <ServerDetails
                  key={v.server.id}
                  view={v}
                  cfg={cfg}
                  patch={patch}
                  choice={mcpChoiceOf(cfg, v.server.id)}
                  onChange={(c) => set(v.server.id, c)}
                  mode={tsView?.mode}
                  entries={entries}
                />
              ))}
            <div data-section="mcp-subagentes" className="pt-3">
              <ToggleRow
                label="Conectores nos subagentes"
                help="Subagentes recebem as mesmas tools dos conectores ligados (com a mesma aprovação)."
                checked={cfg.mcpSubagents === true}
                onChange={(mcpSubagents) => patch({ mcpSubagents })}
                inherit={['mcpSubagents']}
              />
            </div>
          </CollapsibleSection>
        )}
      </div>
    </CollapsibleSection>
  )
}

function ServerRow({
  view,
  choice,
  onChange,
  onOpen,
  host
}: {
  view: McpServerView
  choice: McpServerChoice
  onChange: (c: McpServerChoice) => void
  /** Abrir o conector nas Configurações deste aparelho (sem = chat remoto). */
  onOpen?: () => void
  /** Chat remoto: o nome do host (o estado da linha é o de lá). */
  host?: string
}): React.JSX.Element {
  const s = view.server
  const localReason = mcpUnavailableReason(view)
  const reason = host && localReason ? localReason.replace(/ aqui$/, ` no ${host}`) : localReason
  const total = s.tools?.tools.length ?? 0
  const off = new Set(choice.off ?? [])
  const active = s.tools?.tools.filter((t) => !off.has(t.name)).length ?? 0
  const label = mcpLabel(s)
  // linha do card agrupado: plug + nome 14 + id 12 `subtle` à esquerda; estado, abrir e o switch à
  // direita (desligado/indisponível = título `subtle`, sem opacidade)
  return (
    <OptionRow
      testId="mcp-choice"
      data={{ server: s.name, on: choice.on ? 'true' : undefined }}
      className="min-h-[44px]! py-[6px]!"
      muted={!!reason || !choice.on}
      label={
        <>
          <Plug
            aria-hidden
            className={cn(
              'mr-2 inline size-4 -translate-y-px stroke-[1.75]',
              choice.on && !reason ? 'text-accent-strong' : 'text-faint'
            )}
          />
          {label}
          {!reason && <span className="ml-2 font-mono text-[12px] text-subtle">{s.name}</span>}
        </>
      }
      inherit={[unit(s.id)]}
      control={
        <>
          {reason ? (
            <Chip
              testId="mcp-reason"
              tone="warning"
              tip={
                host
                  ? localReason === 'só no computador'
                    ? `O host deste chat (${host}) é um celular: conectores locais (stdio) não rodam lá.`
                    : localReason === 'precisa entrar'
                      ? `Entre no conector em ${host} (Configurações → Conectores de lá).`
                      : `Ative em ${host} (Configurações → Conectores de lá) — sem isso as tools dele não vão.`
                  : reason === 'precisa entrar'
                    ? 'Entre em Configurações → Conectores (o login fica neste aparelho).'
                    : 'Ative em Configurações → Conectores — sem isso as tools dele não vão daqui.'
              }
            >
              {reason}
            </Chip>
          ) : (
            choice.on &&
            total > 0 && (
              <Chip tip="Tools que vão (desligue algumas em “Ajustes dos conectores”)">
                {active}/{total}
              </Chip>
            )
          )}
          {onOpen && (
            <IconButton
              size="xs"
              label={`Abrir o conector ${label} nas Configurações`}
              onClick={onOpen}
            >
              <ArrowUpRight />
            </IconButton>
          )}
          <Switch
            checked={choice.on}
            label={`Conector ${label}`}
            onChange={(on) => onChange({ ...choice, on })}
          />
        </>
      }
    />
  )
}

function ServerDetails({
  view,
  cfg,
  patch,
  choice,
  onChange,
  mode,
  entries
}: CfgProps & {
  view: McpServerView
  choice: McpServerChoice
  onChange: (c: McpServerChoice) => void
  mode?: ToolSearchModeView['mode']
  /** Tools que vão daqui (o nome do modelo de cada uma). */
  entries: McpToolEntry[]
}): React.JSX.Element {
  const s = view.server
  const tools = s.tools?.tools ?? []
  const off = new Set(choice.off ?? [])
  const compact = compactToolsOn(cfg)
  const instr = s.tools?.instructions?.trim()
  const block = instr
    ? mcpInstructionsBlock([s], { [s.id]: { on: true, instructions: true } })
    : null
  return (
    // um grupo por servidor: título (sem linha) + um card agrupado com uma linha por tool e, no fim,
    // a linha "Instruções do servidor"
    <div data-testid="mcp-details-server" data-server={s.name} className="[&+&]:pt-3">
      <div className="mb-2 flex items-center gap-1.5 px-0.5">
        <h4 className="truncate text-[15px] leading-[22px] font-semibold text-fg">{mcpLabel(s)}</h4>
        {!choice.on && <Chip>desligado</Chip>}
        <span className="ml-auto text-[13px] text-faint tabular-nums">
          {tools.filter((t) => !off.has(t.name)).length}/{tools.length}
        </span>
      </div>
      <div className="group-card">
        {tools.length > 0 && (
          <div data-testid="mcp-tool-checklist">
            {tools.map((t) => {
              const on = !off.has(t.name)
              const title = mcpToolTitle(t)
              const wire = entries.find((e) => e.serverId === s.id && e.tool.name === t.name)?.wire
              const hints = mcpHintChips(t).map((h) => h.label)
              return (
                <OptionRow
                  key={t.name}
                  data={{ tool: t.name }}
                  className="min-h-[40px]! py-[6px]!"
                  label={
                    <Tip
                      label={
                        <span className="block max-w-[300px] leading-snug">
                          <span className="block font-mono text-[12px]">{t.name}</span>
                          {t.description && (
                            <span className="mt-0.5 block text-subtle">{t.description}</span>
                          )}
                          {hints.length > 0 && (
                            <span className="mt-0.5 block text-subtle">
                              {hints.join(' · ')} (declarado pelo servidor)
                            </span>
                          )}
                        </span>
                      }
                    >
                      <span
                        tabIndex={0}
                        className={cn(
                          'outline-none',
                          title === t.name && 'font-mono text-[13px]',
                          on && choice.on ? 'text-fg' : 'text-subtle'
                        )}
                      >
                        {title}
                      </span>
                    </Tip>
                  }
                  control={
                    <>
                      {compact && on && choice.on && wire && (
                        <ToolFullChip name={wire} cfg={cfg} patch={patch} mode={mode} />
                      )}
                      <Switch
                        checked={on}
                        label={`Tool ${t.name} (${mcpLabel(s)})`}
                        onChange={(v) => onChange(withMcpTool(choice, t.name, v))}
                      />
                    </>
                  }
                />
              )
            })}
          </div>
        )}
        {/* divisor recuado (16 px) entre a lista de tools e a linha das instruções */}
        {block && tools.length > 0 && <div aria-hidden className="mx-4 h-px bg-border" />}
        {block && (
          <ToggleRow
            label="Instruções do servidor"
            help={
              'Desligado (padrão): o texto que o servidor manda para orientar o modelo não vai.\nLigado: vai no fim do system prompt, como está no (</>).'
            }
            checked={!!choice.instructions}
            onChange={(instructions) => onChange({ ...choice, instructions })}
            info={
              <ApiInfo
                title={`Instruções de ${mcpLabel(s)}`}
                code={block}
                codeLabel="Texto exato (anexado ao fim do system prompt, separado por \n\n):"
                side="left"
              >
                <p>
                  Declaradas pelo servidor (não confiáveis). Só vão com o conector e esta opção
                  ligados.
                </p>
              </ApiInfo>
            }
          />
        )}
      </div>
    </div>
  )
}

/** (</>) da seção: as definições EXATAS das tools que vão daqui + as instruções ligadas. */
function McpSendInfo({
  cfg,
  views,
  entries,
  view
}: {
  cfg: ChatConfig
  views: McpServerView[]
  entries: McpToolEntry[]
  view: ToolSearchModeView | null
}): React.JSX.Element {
  const choices = mcpChoicesOf(cfg)
  const on = views.filter((v) => choices[v.server.id]?.on)
  const notHere = on.filter((v) => !mcpRunsHere(v))
  const native = !!view && isNativeMode(view.mode)
  const defs = entries.map((e) => {
    const def = mcpToolDefinition(e)
    if (!native) return sentToolDefinition(def, cfg)
    return (
      view?.items[e.wire] ??
      messagesApiTool(def, sendsCompact(e.wire, cfg), view?.mode === 'native-anthropic')
    )
  })
  const instructions = mcpInstructionsBlock(
    views.filter(mcpRunsHere).map((v) => v.server),
    choices
  )
  const compact = compactToolsOn(cfg)
  return (
    <ApiInfo
      title="Conectores na request"
      side="left"
      wide
      code={entries.length ? JSON.stringify(defs, null, 2) : undefined}
      codeLabel={
        native
          ? 'Itens exatos do array tools (formato da Messages API):'
          : compact
            ? 'Definições exatas (itens do array tools; compactas onde marcado):'
            : 'Definições exatas (itens do array tools):'
      }
    >
      {!on.length ? (
        <p>
          Desligados: <strong className="text-fg">nada</strong> de conectores vai para a API.
        </p>
      ) : (
        <>
          <p>
            {entries.length} {entries.length === 1 ? 'tool vai' : 'tools vão'}{' '}
            {cfg.nativeTools ? (
              <>
                no campo <C>tools</C>
              </>
            ) : (
              <>no texto das tools (tools nativas desligadas)</>
            )}
            , com o nome <C>mcp__servidor__tool</C> e a descrição e o esquema como o servidor mandou
            {native
              ? ' (adiadas para a busca nativa, salvo as marcadas “carregada”).'
              : compact
                ? ' (compactas: a completa volta pela tool_search, salvo as marcadas “completa”).'
                : '.'}
          </p>
          {notHere.length > 0 && (
            <p>
              Não vão daqui: {notHere.map((v) => mcpLabel(v.server)).join(', ')} (não ativado neste
              computador).
            </p>
          )}
          <p>Subagentes: {cfg.mcpSubagents ? 'recebem as mesmas tools' : 'não recebem'}.</p>
          {instructions ? (
            <div>
              <div className="mb-1.5 text-[13px] text-subtle">
                Instruções dos servidores (fim do system prompt):
              </div>
              <pre className="max-h-48 overflow-auto rounded-lg bg-control p-2.5 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap text-fg">
                {instructions}
              </pre>
            </div>
          ) : (
            <p>Instruções dos servidores: nenhuma ligada.</p>
          )}
        </>
      )}
    </ApiInfo>
  )
}
