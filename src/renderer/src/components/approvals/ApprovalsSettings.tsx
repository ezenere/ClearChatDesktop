// Configurações → Aprovações: modo GLOBAL por item (Sempre / Smart-Approve / Listas ou Perguntar)
// — é aqui que se define o padrão (★ na aba Tools do chat) — e, em subpáginas, os padrões do
// Smart-Approve e as listas globais (whitelist/blacklist) de comandos, processos e páginas, com
// busca, edição e "Testar".
import {
  Ban,
  Check,
  CornerDownRight,
  FlaskConical,
  Lock,
  Pencil,
  Plus,
  Search,
  Trash2,
  TriangleAlert,
  X
} from 'lucide-react'
import { Fragment, useEffect, useRef, useState } from 'react'
import {
  APPROVAL_ITEM_GROUPS,
  evaluateLists,
  ITEM_LABEL,
  ITEM_TOOL_LABEL
} from '@shared/approvalPolicy'
import { analyzeShell, groupHeadings } from '@shared/shellParse'
import type { ApprovalItem, ApprovalListItem, ApprovalMode } from '@shared/types'
import { api } from '../../lib/api'
import { cn } from '../../lib/format'
import {
  capturePromptsSummary,
  capturePromptsWarning,
  normalizeCapture
} from '@shared/contextCapture'
import { SMART_APPROVE_DEFAULTS } from '@shared/smartApprove'
import {
  CaptureFields,
  CapturePromptsFields,
  ENVIRONMENT_PLACEHOLDER
} from '../panel/SmartContextFields'
import { NumberInput } from '../panel/fields'
import { AutoTextarea, Button, IconButton, Label, Switch } from '../ui/controls'
import { SettingsGroup, SettingsRow } from '../ui/settingsRows'
import { useStore } from '../../store'
import { C, HelpTip } from '../ui/Tooltip'
import { ListEntryEditor, ModeSelector } from './ApprovalControls'
import { SettingsPages } from '../SettingsPages'
import { buildPages, type PageSpec } from '../ui/pageNodes'
import { settingsTabShape } from '../../lib/settingsNav'
import { changedSummary, shortModel } from '../../lib/configSummary'

const ITEM_DESC: Record<ApprovalItem, string> = {
  commands:
    'Tool shell em primeiro plano — cada comando é desmontado em sub-comandos (|, &&, ;, $(…), bash -c…).',
  processes:
    'Tool shell com background ou wait_for (começa em segundo plano) — mesma análise dos comandos, com listas próprias.',
  pages: 'Tool browse_url — domínio (github.com, *.github.com) ou prefixo de URL.',
  search: 'Tool web_search — sem listas: no modo “Perguntar”, cada busca pede sua confirmação.',
  writeFile: 'Tool write_file — cria ou sobrescreve arquivos.',
  editFile: 'Tool edit_file — substitui trechos de um arquivo.',
  sendToChat:
    'Tool send_to_chat — manda uma mensagem a outro chat (que pode rodar o agente de lá).',
  delegate: 'Tool delegate_task — cria um subagente (com as tools e aprovações deste chat).',
  memory_write: 'Tool memory_write — cria ou atualiza uma memória na coleção de escrita.',
  memory_rewrite:
    'Tool memory_rewrite — cria uma versão corrigida de uma memória só de leitura (a substitui).',
  memory_delete: 'Tool memory_delete — apaga uma memória de uma coleção gravável.',
  schedule:
    'Tool schedule — lembrete ou tool num horário/intervalo, sem ninguém olhando. Com tool, vale o mais restritivo entre este item e o da tool; aprovado, cada disparo roda sem perguntar.'
}

/** (?) ao lado do título "Aprovações". */
function ApprovalsHelp(): React.JSX.Element {
  return (
    <>
      <p>Modo padrão de cada item em todos os chats.</p>
      <p>
        Cada chat (configurações do chat → Tools) e cada persona pode ajustar; lá a opção igual ao
        padrão daqui aparece com ★, e quem não ajustou segue este padrão.{' '}
        <strong className="text-fg">shell_stop</strong> nunca pede confirmação: o agente só enxerga
        e encerra comandos em segundo plano do próprio chat. As demais tools (leitura, apresentar
        arquivos, histórico, controle de subagentes, perguntas ao usuário) também nunca pedem.
      </p>
      <p>
        <strong className="text-fg">Sempre permitir</strong>: roda sem perguntar (a blacklist não
        vale).
      </p>
      <p>
        <strong className="text-fg">Smart-Approve</strong>: o modelo juiz escolhido no chat (Tools →
        Smart-Approve) aprova ou pergunta; em Comandos/Processos/Páginas ele só complementa as
        listas (blacklist bloqueia, o que a whitelist libera roda sem ele); sem modelo → pergunta.
      </p>
      <p>
        <strong className="text-fg">Listas</strong> (Comandos, Processos, Páginas): blacklist
        bloqueia (tem precedência), whitelist libera, o resto pergunta.
      </p>
      <p>
        <strong className="text-fg">Perguntar</strong> (demais itens): cada chamada pede sua
        confirmação.
      </p>
    </>
  )
}

const LIST_ITEMS = ['commands', 'processes', 'pages'] as const

/** Linha de cada lista (Aprovações › Listas). */
const LIST_DESC: Record<ApprovalListItem, string> = {
  commands: 'shell — cada sub-comando (|, &&, ;, $(…), bash -c…) passa pelas listas',
  processes: 'shell com background/wait_for — mesma análise dos comandos, com listas próprias',
  pages: 'browse_url — domínio (github.com, *.github.com) ou prefixo de URL'
}

/** Página Aprovações: o modo de cada item, nos 4 grupos. */
function ApprovalModes(): React.JSX.Element {
  const settings = useStore((s) => s.approvalSettings)
  const update = useStore((s) => s.updateApprovalSettings)
  const setMode = (item: ApprovalItem, mode: ApprovalMode): void =>
    void update({ modes: { ...settings.modes, [item]: mode } })
  const smart = settings.smart
  // um card agrupado por grupo (DESIGN §7 "Opções simples"): item à esquerda (nome + id da tool),
  // o segmentado do modo à direita
  return (
    <div className="space-y-6" data-testid="approvals-settings">
      {APPROVAL_ITEM_GROUPS.map((g) => (
        <SettingsGroup key={g.title} title={g.title}>
          {g.items.map((item) => (
            <Fragment key={item}>
              <SettingsRow
                title={
                  <span className="inline-flex items-center gap-1.5">
                    {ITEM_LABEL[item]}
                    <HelpTip label={ITEM_LABEL[item]}>{ITEM_DESC[item]}</HelpTip>
                  </span>
                }
                description={<span className="font-mono text-[12px]">{ITEM_TOOL_LABEL[item]}</span>}
                control={
                  <ModeSelector
                    item={item}
                    value={settings.modes[item]}
                    onChange={(m) => setMode(item, m)}
                    label={`Modo global: ${ITEM_LABEL[item]}`}
                    testId={`global-mode-${item}`}
                  />
                }
              />
              {item === 'editFile' && (
                <SettingsRow
                  testId="accept-edits-in-root"
                  title={
                    <span className="inline-flex items-center gap-1.5">
                      Aceitar edições dentro da raiz do chat
                      <HelpTip label="Aceitar edições dentro da raiz do chat">
                        {
                          'Desligado (padrão).\nLigado: write_file/edit_file com caminho (após seguir links) dentro da raiz do chat rodam sem perguntar e sem o juiz, qualquer que seja o modo acima. Caminhos protegidos continuam perguntando.\nCada chat e persona pode ajustar.'
                        }
                      </HelpTip>
                    </span>
                  }
                  control={
                    <Switch
                      label="Aceitar edições dentro da raiz do chat"
                      checked={smart.acceptEditsInRoot}
                      onChange={(acceptEditsInRoot) =>
                        void update({ smart: { ...smart, acceptEditsInRoot } })
                      }
                    />
                  }
                />
              )}
            </Fragment>
          ))}
        </SettingsGroup>
      ))}
    </div>
  )
}

/** Uma lista (Aprovações › Listas › Comandos…): aviso do modo, busca, whitelist, blacklist e teste. */
function ListPage({ item }: { item: ApprovalListItem }): React.JSX.Element {
  const mode = useStore((s) => s.approvalSettings.modes[item])
  return (
    <div className="space-y-4" data-testid="approval-list-page" data-item={item}>
      {mode === 'always' && (
        <p data-testid="lists-inactive" className="alert alert-warning">
          <TriangleAlert />
          <span>
            {ITEM_LABEL[item]} está em “Sempre permitir”: estas listas só valem nos modos Listas e
            Smart-Approve.
          </span>
        </p>
      )}
      <ListsEditor key={item} item={item} />
    </div>
  )
}

function ListsEditor({ item }: { item: ApprovalListItem }): React.JSX.Element {
  const [query, setQuery] = useState('')
  return (
    <div className="space-y-4">
      {/* busca sempre visível (gruda no topo da aba ao rolar) */}
      <div data-testid="lists-search" className="sticky top-0 z-10 -mx-1 bg-bg px-1 pt-1 pb-2">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-subtle" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && query && (e.stopPropagation(), setQuery(''))}
            placeholder={`Buscar nas listas de ${ITEM_LABEL[item].toLowerCase()}…`}
            aria-label="Buscar nas listas"
            className="field h-9 pl-9 text-[13px]"
          />
          {query && (
            <IconButton
              size="xs"
              label="Limpar busca"
              onClick={() => setQuery('')}
              className="absolute top-1/2 right-1.5 -translate-y-1/2"
            >
              <X />
            </IconButton>
          )}
        </div>
      </div>
      <ListTable item={item} list="allow" query={query} />
      <ListTable item={item} list="deny" query={query} />
      <Tester item={item} />
    </div>
  )
}

/** Texto com os trechos que casam com a busca destacados (sem caixa). */
function Highlight({ text, query }: { text: string; query: string }): React.JSX.Element {
  const q = query.trim().toLowerCase()
  if (!q) return <>{text}</>
  const parts: React.ReactNode[] = []
  const low = text.toLowerCase()
  let i = 0
  for (let at = low.indexOf(q); at >= 0; at = low.indexOf(q, i)) {
    if (at > i) parts.push(text.slice(i, at))
    parts.push(
      <mark key={at} data-testid="list-match" className="rounded-sm bg-accent-soft px-px text-fg">
        {text.slice(at, at + q.length)}
      </mark>
    )
    i = at + q.length
  }
  if (i < text.length) parts.push(text.slice(i))
  return <>{parts}</>
}

function ListTable({
  item,
  list,
  query
}: {
  item: ApprovalListItem
  list: 'allow' | 'deny'
  query: string
}): React.JSX.Element {
  const settings = useStore((s) => s.approvalSettings)
  const update = useStore((s) => s.updateApprovalSettings)
  const entries = settings.lists[item][list]
  const [editing, setEditing] = useState<number | 'new' | null>(null)
  const [justAdded, setJustAdded] = useState<string | null>(null)
  const box = useRef<HTMLDivElement>(null)
  const q = query.trim().toLowerCase()
  const shown = entries
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => !q || e.toLowerCase().includes(q))
  const save = async (next: string[], added?: string): Promise<boolean> => {
    const ok = await update({
      lists: { ...settings.lists, [item]: { ...settings.lists[item], [list]: next } }
    })
    if (ok) {
      setEditing(null)
      if (added) setJustAdded(added)
    }
    return ok
  }
  // entrada nova (ou o editor de "Adicionar") rola para dentro da caixa
  useEffect(() => {
    if (!box.current) return
    const target =
      editing === 'new'
        ? box.current.querySelector('[data-testid="list-entry-editor"]')
        : justAdded
          ? box.current.querySelector(`[data-entry="${CSS.escape(justAdded)}"]`)
          : null
    target?.scrollIntoView({ block: 'nearest' })
  }, [editing, justAdded, entries.length])
  const allow = list === 'allow'
  const count = q
    ? `${shown.length} de ${entries.length}`
    : `${entries.length} ${entries.length === 1 ? 'entrada' : 'entradas'}`
  return (
    <div data-testid={`list-${item}-${list}`}>
      <div data-testid="list-header" className="mb-2 flex items-center gap-1.5 px-0.5">
        {allow ? <Check className="size-4 text-success" /> : <Ban className="size-4 text-danger" />}
        <span className="text-[13px] font-medium text-fg">{allow ? 'Whitelist' : 'Blacklist'}</span>
        <span
          data-testid="list-count"
          className={cn('text-[12px]', q ? 'text-accent-strong' : 'text-subtle')}
        >
          {count}
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon={<Plus className="size-3.5" />}
          className="ml-auto"
          onClick={() => setEditing('new')}
        >
          Adicionar
        </Button>
      </div>
      {/* card agrupado com divisor recuado (DESIGN §7); linhas de 40 px numa lista longa */}
      <div
        ref={box}
        data-testid="list-box"
        className="group-card max-h-[34vh] overflow-y-auto overscroll-contain"
      >
        {shown.length === 0 && editing !== 'new' && (
          <p data-testid="list-empty" className="settings-row min-h-10! text-[13px] text-subtle">
            {entries.length ? `Nenhuma entrada contém “${query.trim()}”.` : 'Vazia.'}
          </p>
        )}
        {shown.map(({ e, i }) =>
          editing === i ? (
            <div key={i} className="settings-row min-h-10! py-1.5!">
              <ListEntryEditor
                item={item}
                list={list}
                initial={e}
                confirmLabel="Salvar"
                onCancel={() => setEditing(null)}
                onConfirm={(v) =>
                  void save(
                    entries.map((x, k) => (k === i ? v : x)),
                    v
                  )
                }
              />
            </div>
          ) : (
            <div
              key={i}
              data-testid="list-entry"
              data-entry={e}
              className={cn(
                'settings-row group min-h-10! flex-row! items-center gap-2 py-1.5! hover:bg-hover focus-within:bg-hover',
                justAdded === e && 'bg-accent-soft'
              )}
            >
              <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-fg" title={e}>
                <Highlight text={e} query={query} />
              </span>
              <span className="flex items-center gap-0.5 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
                <IconButton size="xs" label={`Editar ${e}`} onClick={() => setEditing(i)}>
                  <Pencil />
                </IconButton>
                <IconButton
                  size="xs"
                  label={`Remover ${e}`}
                  className="hover:text-danger"
                  onClick={() => void save(entries.filter((_, k) => k !== i))}
                >
                  <Trash2 />
                </IconButton>
              </span>
            </div>
          )
        )}
        {editing === 'new' && (
          <div className="settings-row min-h-10! py-1.5!">
            <ListEntryEditor
              item={item}
              list={list}
              initial=""
              confirmLabel="Adicionar"
              onCancel={() => setEditing(null)}
              onConfirm={(v) => void save(entries.includes(v) ? entries : [...entries, v], v)}
            />
          </div>
        )}
      </div>
    </div>
  )
}

/** "Testar comando/URL": decomposição em sub-comandos + veredito de cada um com as listas atuais. */
function Tester({ item }: { item: ApprovalListItem }): React.JSX.Element {
  const lists = useStore((s) => s.approvalSettings.lists)
  const [text, setText] = useState('')
  const [home, setHome] = useState<string | undefined>()
  useEffect(() => {
    void api.fs.homeDir().then(setHome, () => {})
  }, [])
  const isPages = item === 'pages'
  // caminhos relativos: a partir do home (o "Testar" não tem chat; o card usa o diretório do comando)
  const ev = text.trim()
    ? evaluateLists(item, isPages ? { url: text } : { command: text }, lists, {
        home,
        cwd: home
      })
    : null
  const parseError = !isPages && text.trim() ? analyzeShell(text).error : undefined
  const heads = ev ? groupHeadings(ev.check.items) : []
  return (
    <section data-testid="approval-tester" className="page-section space-y-2">
      <div className="flex items-center gap-1.5 px-0.5 text-[13px] font-medium text-fg">
        <FlaskConical className="size-4 text-subtle" />
        {isPages ? 'Testar URL' : 'Testar comando'}
      </div>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={isPages ? 1 : 2}
        placeholder={isPages ? 'https://github.com/…' : 'git status && npm test | tee log.txt'}
        aria-label={isPages ? 'URL para testar' : 'Comando para testar'}
        className="field resize-y font-mono text-[12.5px]"
      />
      {ev && (
        <div className="space-y-2">
          {parseError && <p className="text-[12px] text-warning">Não analisável: {parseError}</p>}
          {ev.blocked && (
            <p data-testid="tester-blocked" className="text-[13px] text-danger">
              Bloqueado: <C>{ev.blocked.entry}</C> casou com <C>{ev.blocked.text}</C> — nada roda.
            </p>
          )}
          {ev.check.items.length > 0 && (
            <div className="group-card">
              {ev.check.items.map((it, i) => (
                <Fragment key={i}>
                  {heads[i] && (
                    <div
                      data-testid="tester-group"
                      style={{ paddingLeft: `${16 + (it.depth ?? 0) * 14}px` }}
                      className="settings-row min-h-8! flex-row! items-center justify-start! gap-1 py-1.5! text-[12px] font-medium text-subtle"
                    >
                      <CornerDownRight className="size-3.5 shrink-0 text-faint" />
                      {heads[i]}
                    </div>
                  )}
                  <div
                    data-testid="tester-item"
                    style={{ paddingLeft: `${16 + (it.depth ?? 0) * 14}px` }}
                    className="settings-row min-h-10! flex-row! items-start gap-3 py-2!"
                  >
                    <span
                      data-testid="tester-verdict"
                      data-kind={
                        it.readOnly ? 'readonly' : it.protectedPath ? 'protected' : it.verdict
                      }
                      className={cn(
                        'inline-flex w-[150px] shrink-0 items-center gap-1 pt-px text-[12px] font-medium',
                        it.verdict === 'allow'
                          ? 'text-success'
                          : it.protectedPath
                            ? 'text-danger'
                            : 'text-warning'
                      )}
                    >
                      {it.protectedPath && <Lock className="size-3.5" />}
                      {it.readOnly
                        ? '✓ leitura (sempre liberada)'
                        : it.verdict === 'allow'
                          ? '✓ liberado'
                          : it.protectedPath
                            ? 'caminho protegido'
                            : 'pergunta'}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block font-mono text-[12.5px] leading-[18px] break-all text-fg">
                        {it.text || '(vazio)'}
                      </span>
                      <span className="block text-[12px] text-subtle empty:hidden">
                        {[
                          it.entry && `whitelist “${it.entry}”`,
                          it.note !== it.group && it.note,
                          it.reason && `nunca automático: ${it.reason}`,
                          it.suggestion && `sugestão: ${it.suggestion}`
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </span>
                  </div>
                </Fragment>
              ))}
            </div>
          )}
          {!ev.blocked && (
            <p className="px-0.5 text-[12px] text-subtle">
              {ev.readOnly
                ? 'Resultado: só leitura — roda sem perguntar em qualquer modo (sem juiz).'
                : ev.allAllowed
                  ? 'Resultado: roda sem perguntar (modo Listas).'
                  : ev.protected
                    ? 'Resultado: toca um caminho protegido — sempre pergunta (whitelist e juiz não liberam).'
                    : 'Resultado: pede sua decisão para os itens pendentes.'}
            </p>
          )}
        </div>
      )}
    </section>
  )
}

/**
 * Aprovações › Smart-Approve: padrões globais do juiz (setting `smartApproveDefaults`,
 * sincronizado) — descrição do ambiente e max_tokens da resposta. Cada chat/persona pode ajustar.
 */
function SmartJudgeFields(): React.JSX.Element {
  const smart = useStore((s) => s.approvalSettings.smart)
  const update = useStore((s) => s.updateApprovalSettings)
  const [env, setEnv] = useState(smart.environment)
  const [prevEnv, setPrevEnv] = useState(smart.environment)
  if (prevEnv !== smart.environment) {
    setPrevEnv(smart.environment)
    setEnv(smart.environment)
  }
  const set = (p: Partial<typeof smart>): void => void update({ smart: { ...smart, ...p } })
  return (
    <div data-testid="smart-defaults" className="space-y-6">
      <div>
        <Label
          help={
            <>
              O que o juiz precisa saber para decidir: o que é seu, o que é produção, o que pode ou
              não. Vai para o juiz de todos os chats (salvo ajuste no chat ou na persona) e
              sincroniza entre os seus dispositivos (com o sync ligado).
            </>
          }
        >
          Descrição do ambiente
        </Label>
        <AutoTextarea
          value={env}
          aria-label="Descrição do ambiente global"
          placeholder={ENVIRONMENT_PLACEHOLDER}
          onChange={(e) => setEnv(e.target.value)}
          onBlur={() => env !== smart.environment && set({ environment: env })}
          minRows={3}
          maxRows={12}
          className="field text-[13px] leading-relaxed"
        />
      </div>
      <SettingsGroup>
        <SettingsRow
          title={
            <span className="inline-flex items-center gap-1.5">
              Máx. de tokens da resposta do juiz
              <HelpTip label="Máx. de tokens do juiz">
                <code>max_tokens</code> da chamada ao juiz do Smart-Approve em todos os chats (vazio
                = {SMART_APPROVE_DEFAULTS.maxTokens}). A persona e o chat podem sobrescrever. Em
                modelo que sempre raciocina, os “Tokens de pensamento” somam a ele.
              </HelpTip>
            </span>
          }
          control={
            <NumberInput
              value={smart.judgeMaxTokens ?? undefined}
              disabled={false}
              step={50}
              min={SMART_APPROVE_DEFAULTS.minMaxTokens}
              int
              label="Máximo de tokens do juiz"
              placeholder={String(SMART_APPROVE_DEFAULTS.maxTokens)}
              onCommit={(v) =>
                v >= SMART_APPROVE_DEFAULTS.minMaxTokens && set({ judgeMaxTokens: v })
              }
              onClear={() => set({ judgeMaxTokens: null })}
            />
          }
        />
      </SettingsGroup>
    </div>
  )
}

/**
 * Configurações → Aprovações em páginas (2026-12-04): na página, o modo de cada item (Terminal e
 * web, Arquivos e agentes — com "Aceitar edições dentro da raiz" —, Memória, Agendamentos); em
 * "Ajustes dos modos", Smart-Approve (padrões do juiz › Coleta de contexto › Prompts do resumidor)
 * e Listas (Comandos, Processos, Páginas — whitelist, blacklist e "Testar").
 */
export function ApprovalsPages(): React.JSX.Element {
  const settings = useStore((s) => s.approvalSettings)
  const update = useStore((s) => s.updateApprovalSettings)
  const smart = settings.smart
  const capture = normalizeCapture(smart.capture)
  const promptsText = capturePromptsSummary(smart.capturePrompts)
  const promptsWarning = capturePromptsWarning(smart.capturePrompts)
  const counts = (item: ApprovalListItem): { allow: number; deny: number } => ({
    allow: settings.lists[item].allow.length,
    deny: settings.lists[item].deny.length
  })
  const total = LIST_ITEMS.reduce((n, it) => n + counts(it).allow + counts(it).deny, 0)
  const listSpec = (item: ApprovalListItem): PageSpec => {
    const c = counts(item)
    return {
      description: LIST_DESC[item],
      summary: `${c.allow} ${c.allow === 1 ? 'permitido' : 'permitidos'} · ${c.deny} ${c.deny === 1 ? 'bloqueado' : 'bloqueados'}`,
      help: ITEM_DESC[item],
      render: () => <ListPage item={item} />
    }
  }
  const root = buildPages(settingsTabShape('approvals'), {
    '': {
      help: <ApprovalsHelp />,
      helpWide: true,
      render: () => <ApprovalModes />
    },
    smart: {
      group: 'Ajustes dos modos',
      description: 'Padrões do juiz — cada chat e persona pode ajustar',
      summary: changedSummary(
        [
          smart.environment.trim() ? 'ambiente descrito' : '',
          smart.judgeMaxTokens != null ? `juiz ${smart.judgeMaxTokens} tokens` : '',
          capture.enabled ? 'coleta ligada' : '',
          promptsText !== 'padrão' ? 'prompts do resumidor' : ''
        ].filter(Boolean)
      ),
      help: (
        <>
          O juiz é o modelo escolhido em cada chat (Tools → Smart-Approve): ele decide os itens no
          modo Smart-Approve. Estes são os padrões de todos os chats — cada persona e chat pode
          ajustar — e sincronizam entre os seus dispositivos (com o sync ligado).
        </>
      ),
      render: () => <SmartJudgeFields />
    },
    'smart/capture': {
      description: 'Um modelo barato resume o que você quer e permite, para o juiz ler',
      summary: !capture.enabled
        ? 'desligada'
        : capture.model
          ? { text: `ligada · ${shortModel(capture.model)}`, changed: true }
          : { text: 'ligada · sem modelo', changed: true },
      render: () => (
        <CaptureFields
          value={smart.capture}
          onChange={(c) => void update({ smart: { ...smart, capture: normalizeCapture(c) } })}
          testId="global-capture-fields"
        />
      )
    },
    'smart/capture/prompts': {
      description: 'Prompt do resumo, template da mensagem e prompt da derivação',
      summary: promptsWarning
        ? { text: promptsWarning, changed: true }
        : { text: promptsText, changed: promptsText !== 'padrão' },
      render: () => (
        <CapturePromptsFields
          value={smart.capturePrompts}
          onChange={(capturePrompts) => void update({ smart: { ...smart, capturePrompts } })}
          testId="global-capture-prompts"
        />
      )
    },
    lists: {
      group: 'Ajustes dos modos',
      description:
        'O que a whitelist libera e a blacklist bloqueia em comandos, processos e páginas',
      summary: `${total} ${total === 1 ? 'entrada' : 'entradas'}`,
      help: (
        <>
          Valem para Comandos, Processos e Páginas nos modos Listas e Smart-Approve: a blacklist
          bloqueia (tem precedência), a whitelist libera e o resto pergunta (ou vai ao juiz). No
          modo Sempre permitir nem a blacklist vale. Cada lista tem busca e um “Testar” que mostra o
          veredito de cada sub-comando.
        </>
      )
    },
    'lists/commands': listSpec('commands'),
    'lists/processes': listSpec('processes'),
    'lists/pages': listSpec('pages')
  })!
  return <SettingsPages root={root} />
}
