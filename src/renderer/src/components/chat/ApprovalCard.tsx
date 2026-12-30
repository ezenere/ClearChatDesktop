// Card de aprovação (dentro do ToolCard). Pergunta simples: Permitir / Negar. Modo Listas: um item
// por sub-comando (ou a URL) — os já liberados aparecem marcados (✓ whitelist "…"), cada pendente
// tem [Sim] [Sim + whitelist] [Não] [Não + blacklist]; "+ lista" abre o campo editável
// pré-preenchido (prefixo `programa sub *` ou o domínio). Só executa quando todos forem "Sim";
// qualquer "Não" responde na hora (nada roda). "Sim para todos" atalho. Decomposição em árvore:
// os comandos internos de ssh/sudo/docker exec… ficam indentados sob o cabeçalho do grupo
// ("no servidor deploy@host (via ssh)"), cada um com o próprio veredito.
import {
  AlarmClock,
  AlertTriangle,
  Ban,
  Check,
  ChevronRight,
  CornerDownRight,
  FileCode,
  Hand,
  Lock,
  ShieldCheck
} from 'lucide-react'
import { Fragment, useState } from 'react'
import { groupHeadings } from '@shared/shellParse'
import {
  isListItem,
  ITEM_LABEL,
  ITEM_TOOL_LABEL,
  type ApprovalItemDecision
} from '@shared/approvalPolicy'
import { isEnvironment } from '@shared/mcpEnvironment'
import type {
  ApprovalCheckItem,
  ApprovalListItem,
  ApprovalRequest,
  ApprovalScript
} from '@shared/types'
import { cn, formatBytes, relativeTime } from '../../lib/format'
import { useStore } from '../../store'
import { ListEntryEditor, SmartMissingNote } from '../approvals/ApprovalControls'
import { Button } from '../ui/controls'
import { Chip } from '../ui/Chip'
import { C } from '../ui/Tooltip'
import { SmartApproveLine } from './SmartApprove'
import { isMcpToolName } from '@shared/mcp'
import { McpApprovalPrompt } from '../mcp/McpCards'
import {
  fmtLocalDateTime,
  fmtRelative,
  fmtRepeat,
  parseScheduleArgs,
  scheduleWhenSummary
} from '@shared/schedule'

/** O que o card do `schedule` mostra: quando (primeiro disparo e repetição) e o quê. */
function scheduleApprovalView(
  args: unknown
): { when: string; tool?: string; message?: string } | null {
  const a = args && typeof args === 'object' ? (args as Record<string, unknown>) : null
  if (!a) return null
  const now = Date.now()
  const r = parseScheduleArgs(a, { now, toolAvailable: () => true })
  const toolName = typeof a.tool === 'string' ? a.tool : ''
  const message = typeof a.message === 'string' && a.message.trim() ? a.message.trim() : undefined
  const toolText = toolName ? `${toolName} ${JSON.stringify(a.args ?? {}, null, 2)}` : undefined
  if ('error' in r) return { when: scheduleWhenSummary(a) || '?', tool: toolText, message }
  const s = r.ok
  const first = `${fmtLocalDateTime(s.startAt)} (${fmtRelative(s.startAt, now)})`
  return {
    when: s.everyMs ? `${fmtRepeat(s)}, a partir de ${first}` : `Uma vez, em ${first}`,
    ...(toolText ? { tool: toolText } : {}),
    ...(message ? { message } : {})
  }
}

type Choice = { allow: boolean; pattern?: string }

export function ApprovalPrompt({
  request,
  fromSubagent,
  detail
}: {
  request: ApprovalRequest
  fromSubagent?: boolean
  /** Resumo dos argumentos (subagente / órfão). */
  detail?: string
}): React.JSX.Element {
  const approve = useStore((s) => s.approve)
  const focusConfig = useStore((s) => s.focusConfig)
  const environment = useStore((s) => isEnvironment(s.chats.find((c) => c.id === request.chatId)))
  const who = environment ? 'o assistente externo' : fromSubagent ? 'o subagente' : 'o agente'
  // conector (MCP): conector · tool, o que o servidor declara e os argumentos formatados
  if (isMcpToolName(request.toolName))
    return <McpApprovalPrompt request={request} fromSubagent={fromSubagent} />
  const sched = request.toolName === 'schedule' ? scheduleApprovalView(request.args) : null
  if (request.check && isListItem(request.check.item))
    return (
      <ListsPrompt
        request={request}
        item={request.check.item}
        items={request.check.items}
        files={request.check.files}
        who={who}
      />
    )
  return (
    <div data-testid="approval-card" className="px-2.5 pt-1.5 pb-2.5">
      <div className="flex min-h-6 items-center gap-2 text-[13px] text-fg">
        <Hand className="size-3.5 shrink-0 text-warning" />
        <span className="min-w-0">
          {sched ? (
            <>Permitir que {who} agende isto?</>
          ) : (
            <>
              Permitir que {who} execute <C>{request.toolName}</C>?
            </>
          )}
        </span>
      </div>
      {sched && (
        <div data-testid="approval-schedule" className="mt-2 space-y-2 text-[13px]">
          <p className="flex items-center gap-1.5 text-fg">
            <AlarmClock className="size-3.5 shrink-0 text-subtle" />
            <span>{sched.when}</span>
          </p>
          {sched.tool && <pre className="step-block max-h-40">{sched.tool}</pre>}
          {sched.message && (
            <p className="rounded-lg bg-control px-3 py-2 text-[13px] whitespace-pre-wrap text-fg">
              {sched.message}
            </p>
          )}
          <p className="text-[12px] leading-snug text-subtle">
            Roda sozinho enquanto o ClearChat estiver aberto — cada disparo
            {sched.tool ? ' roda a ferramenta' : ''} sem perguntar de novo e acorda o agente. Fechar
            o app cancela.
          </p>
        </div>
      )}
      {detail && <pre className="step-block mt-2 max-h-40">{detail}</pre>}
      {request.protectedPath && (
        <p
          data-testid="approval-protected"
          className="mt-2 flex items-start gap-1.5 text-[12px] leading-snug text-warning"
        >
          <Lock className="mt-px size-3.5 shrink-0" />
          <span>
            <strong className="font-medium">caminho protegido</strong>: {request.protectedPath} —
            sempre pergunta (nem “Sempre permitir”, nem o Smart-Approve, nem “Aceitar edições”
            liberam).
          </span>
        </p>
      )}
      {request.outsidePath && (
        <p
          data-testid="approval-outside"
          className="mt-2 flex items-start gap-1.5 text-[12px] leading-snug text-warning"
        >
          <AlertTriangle className="mt-px size-3.5 shrink-0" />
          <span className="min-w-0 break-all">
            <strong className="font-medium">fora da pasta do ambiente</strong>:{' '}
            {request.outsidePath}
          </span>
        </p>
      )}
      {request.smartMissing && (
        <div className="mt-2">
          <SmartMissingNote onConfigure={() => focusConfig('smart-approve')} />
        </div>
      )}
      {request.smartApprove && (
        <div className="mt-2">
          <SmartApproveLine rec={request.smartApprove} pending bare />
        </div>
      )}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <Button variant="primary" size="sm" onClick={() => void approve(request.id, 'allow')}>
          Permitir
        </Button>
        <Button variant="secondary" size="sm" onClick={() => void approve(request.id, 'deny')}>
          Negar
        </Button>
      </div>
    </div>
  )
}

function ListsPrompt({
  request,
  item,
  items,
  files = [],
  who
}: {
  request: ApprovalRequest
  item: ApprovalListItem
  items: ApprovalCheckItem[]
  files?: string[]
  who: string
}): React.JSX.Element {
  const approve = useStore((s) => s.approve)
  const openFile = useStore((s) => s.openFile)
  const [choices, setChoices] = useState<Record<number, Choice>>({})
  const [editing, setEditing] = useState<{ index: number; list: 'allow' | 'deny' } | null>(null)
  const [busy, setBusy] = useState(false)
  const pending = items
    .map((it, index) => ({ it, index }))
    .filter(({ it }) => it.verdict !== 'allow')
  const multi = items.length > 1
  const heads = groupHeadings(items)

  const submit = async (next: Record<number, Choice>): Promise<void> => {
    const decided = pending.filter(({ index }) => next[index])
    const anyNo = decided.some(({ index }) => !next[index].allow)
    // envia quando todos decidiram — ou já no primeiro "Não" (nada vai rodar mesmo)
    if (!anyNo && decided.length < pending.length) return
    const list: ApprovalItemDecision[] = decided.map(({ index }) => ({
      index,
      allow: next[index].allow,
      ...(next[index].pattern ? { pattern: next[index].pattern } : {})
    }))
    setBusy(true)
    const ok = await approve(request.id, anyNo ? 'deny' : 'allow', list)
    if (!ok) setBusy(false)
  }
  const decide = (index: number, c: Choice): void => {
    const next = { ...choices, [index]: c }
    setChoices(next)
    setEditing(null)
    void submit(next)
  }

  return (
    <div data-testid="approval-card" className="px-2.5 pt-1.5 pb-2.5">
      <div className="flex min-h-6 items-center gap-2 text-[13px] text-fg">
        <Hand className="size-3.5 shrink-0 text-warning" />
        <span className="min-w-0">
          {item === 'pages'
            ? `Permitir que ${who} abra esta página?`
            : multi
              ? `Permitir que ${who} execute estes ${items.length} sub-comandos?`
              : `Permitir que ${who} execute este comando?`}
        </span>
        <span className="ml-auto shrink-0 text-[12px] text-faint">
          {ITEM_LABEL[item]} · {request.smartApprove ? 'listas + Smart-Approve' : 'listas'} ·{' '}
          <span className="font-mono">{ITEM_TOOL_LABEL[item]}</span>
        </span>
      </div>
      {request.smartApprove && (
        <div className="mt-2">
          <SmartApproveLine rec={request.smartApprove} pending bare />
        </div>
      )}
      <div className="mt-1.5">
        {items.map((it, index) => {
          const c = choices[index]
          const indent = { marginLeft: `${(it.depth ?? 0) * 14}px` }
          return (
            <Fragment key={index}>
              {heads[index] && (
                <div
                  data-testid="approval-group"
                  style={indent}
                  className="flex min-h-7 items-center gap-1 pt-1 text-[12px] font-medium text-subtle"
                >
                  <CornerDownRight className="size-3 shrink-0 text-faint" />
                  {heads[index]}
                </div>
              )}
              {/* linha sem anel: comando mono à esquerda, decisão/estado à direita; divisor entre
                  as linhas (nada de caixa dentro da moldura de aviso) */}
              <div
                data-testid="approval-sub"
                style={indent}
                className={cn('py-1', index > 0 && !heads[index] && 'border-t border-border')}
              >
                <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1">
                  <code className="min-w-[min(12rem,100%)] flex-1 font-mono text-[12.5px] break-all whitespace-pre-wrap text-fg">
                    {it.text || '(vazio)'}
                  </code>
                  {it.protectedPath && (
                    <Chip
                      tone="danger"
                      testId="sub-protected"
                      tip={`Sempre pergunta: ${it.protectedPath}`}
                      icon={<Lock className="size-3" />}
                    >
                      caminho protegido
                    </Chip>
                  )}
                  {it.verdict === 'allow' && it.readOnly ? (
                    <span
                      data-testid="sub-readonly"
                      className="inline-flex shrink-0 items-center gap-1 text-[12px] text-success"
                    >
                      <Check className="size-3.5" /> leitura (sempre liberada)
                    </span>
                  ) : it.verdict === 'allow' ? (
                    <span
                      data-testid="sub-whitelisted"
                      className="inline-flex shrink-0 items-center gap-1 text-[12px] text-success"
                    >
                      <Check className="size-3.5" /> liberado pela lista “{it.entry}”
                    </span>
                  ) : c ? (
                    <span
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1 text-[12px]',
                        c.allow ? 'text-success' : 'text-danger'
                      )}
                    >
                      {c.allow ? <Check className="size-3.5" /> : <Ban className="size-3.5" />}
                      {c.allow ? 'Sim' : 'Não'}
                      {c.pattern && ` + ${c.allow ? 'whitelist' : 'blacklist'} “${c.pattern}”`}
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          const n = { ...choices }
                          delete n[index]
                          setChoices(n)
                        }}
                        className="ml-1 text-faint underline hover:text-fg"
                      >
                        desfazer
                      </button>
                    </span>
                  ) : (
                    <span className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={busy}
                        onClick={() => decide(index, { allow: true })}
                      >
                        Sim
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy || !!it.reason || !it.suggestion}
                        title={
                          it.reason
                            ? 'Este sub-comando nunca é liberado automaticamente'
                            : 'Permitir e salvar um padrão na whitelist global'
                        }
                        onClick={() => setEditing({ index, list: 'allow' })}
                      >
                        Sim + whitelist
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy}
                        onClick={() => decide(index, { allow: false })}
                      >
                        Não
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost-danger"
                        disabled={busy || !it.suggestion}
                        title="Negar e salvar um padrão na blacklist global"
                        onClick={() => setEditing({ index, list: 'deny' })}
                      >
                        Não + blacklist
                      </Button>
                    </span>
                  )}
                </div>
                {((it.note && it.note !== it.group) || it.reason) && (
                  <p className="mt-0.5 flex items-start gap-1 text-[12px] leading-snug text-subtle">
                    {it.reason && <AlertTriangle className="mt-px size-3 shrink-0 text-warning" />}
                    <span>
                      {[
                        it.note !== it.group && it.note,
                        it.reason && `pergunta sempre: ${it.reason}`
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </p>
                )}
                {it.script && <ScriptPreview script={it.script} />}
                {editing?.index === index && (
                  <ListEntryEditor
                    item={item}
                    list={editing.list}
                    initial={it.suggestion}
                    onCancel={() => setEditing(null)}
                    onConfirm={(pattern) =>
                      decide(index, { allow: editing.list === 'allow', pattern })
                    }
                  />
                )}
              </div>
            </Fragment>
          )
        })}
      </div>
      {files.length > 0 && (
        <div data-testid="approval-files" className="mt-2 text-[12px] leading-snug text-subtle">
          O assistente gravou e ninguém viu ainda (o comando pode executar):
          <div className="mt-1 flex max-h-32 flex-wrap gap-x-3 gap-y-0.5 overflow-y-auto">
            {files.map((path) => (
              <button
                key={path}
                type="button"
                className="font-mono break-all text-accent-strong hover:underline"
                onClick={() =>
                  openFile(
                    request.chatId,
                    { chatId: request.chatId, source: 'browse', path },
                    path,
                    path.split(/[\\/]/).pop() || path
                  )
                }
              >
                {path}
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {pending.length > 1 && (
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            icon={<ShieldCheck className="size-3.5" />}
            onClick={() => {
              const next = { ...choices }
              for (const { index } of pending) next[index] ??= { allow: true }
              setChoices(next)
              setEditing(null)
              void submit(next)
            }}
          >
            Sim para todos
          </Button>
        )}
        <span className="text-[12px] text-faint">
          {pending.length > 1
            ? 'Executa só quando todos forem “Sim”; qualquer “Não” cancela tudo.'
            : '“+ whitelist/blacklist” salva um padrão nas listas globais (Configurações → Aprovações).'}
        </span>
      </div>
    </div>
  )
}

const SCRIPT_NOTE: Partial<Record<ApprovalScript['status'], string>> = {
  missing: 'arquivo não encontrado',
  binary: 'binário',
  notfile: 'não é um arquivo',
  remote: 'arquivo remoto (não lido)',
  error: 'não foi possível ler',
  pending: 'não lido'
}

/**
 * Começo do script que o sub-comando executa (lido no main, ≤ 64 KiB) ou o código inline: até
 * 15 linhas, recolhível. Arquivo inexistente/binário/remoto → só um aviso.
 */
function ScriptPreview({ script }: { script: ApprovalScript }): React.JSX.Element {
  const [open, setOpen] = useState(true)
  // como escrito no comando (curto); o caminho resolvido fica no title
  const path = script.path ?? ''
  const full = script.resolved ?? path
  const note = script.exe
    ? `programa compilado (${formatBytes(script.exe.bytes)}, gerado ${relativeTime(script.exe.at)})`
    : SCRIPT_NOTE[script.status]
  if (note)
    return (
      <p
        data-testid="script-preview"
        data-status={script.status}
        className="mt-1 flex min-w-0 items-center gap-1 text-[12px] text-subtle"
      >
        <FileCode className="size-3 shrink-0 text-faint" />
        <span className="shrink-0">{note}:</span>
        <span className="min-w-0 truncate font-mono" title={full}>
          {path}
        </span>
      </p>
    )
  const label =
    script.status === 'inline'
      ? `código inline (${script.interpreter}${script.lines ? ` · ${script.lines} ${script.lines === 1 ? 'linha' : 'linhas'}` : ''})`
      : `${script.created ? 'criado neste comando' : 'arquivo'}: ${path} · ${script.lines ?? 0}${script.partial ? '+' : ''} ${script.lines === 1 ? 'linha' : 'linhas'}`
  return (
    <div data-testid="script-preview" data-status={script.status} className="mt-1 min-w-0">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="flex max-w-full min-w-0 items-center gap-1 text-[12px] text-subtle hover:text-fg"
      >
        <ChevronRight
          className={cn('size-3 shrink-0 text-faint transition-transform', open && 'rotate-90')}
        />
        <FileCode className="size-3 shrink-0 text-faint" />
        <span className="min-w-0 truncate font-mono" title={full || label}>
          ({label})
        </span>
      </button>
      {open && (
        <pre data-testid="script-head" className="step-block mt-1 max-h-56 whitespace-pre">
          {script.content}
          {script.truncated ? '\n…' : ''}
        </pre>
      )}
    </div>
  )
}
