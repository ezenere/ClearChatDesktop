// Chip "N processos" no header do chat (comandos do shell em segundo plano) + popover
// com nome, comando, tempo, Parar e "Ver logs" (últimas linhas). A lista vem do main: rodando +
// encerrados sozinhos (com o código); Parar/Remover tira da lista (= shell_stop; Parar daqui avisa o
// agente com a mensagem shell-done).
import { Activity, ChevronRight, CircleStop, ScrollText, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { ProcessInfo } from '@shared/types'
import type { ProcessLogsResult } from '@shared/ipc'
import { cn } from '../../lib/format'
import { api, errorMessage } from '../../lib/api'
import { selectProcesses, useStore } from '../../store'
import { useRemoteChat } from '../../lib/chatEnv'
import { Button } from '../ui/controls'
import { Popover } from '../ui/layers'
import { Tip } from '../ui/Tooltip'
import { barAttrs, useBarLevel } from '../../lib/useBarCollapse'
import { CopyButton } from './Markdown'
import { processesChip, processState } from './processFormat'

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [active])
  return now
}

function ProcessRow({
  chatId,
  p,
  now
}: {
  chatId: string
  p: ProcessInfo
  now: number
}): React.JSX.Element {
  const stopProcess = useStore((s) => s.stopProcess)
  // chat que roda em outro dispositivo: os logs e o Parar seriam DESTE aparelho — só a lista do host
  const remote = !!useRemoteChat(chatId)
  const [logs, setLogs] = useState<ProcessLogsResult | null>(null)
  const [open, setOpen] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const [stopping, setStopping] = useState(false)
  const running = p.status === 'running'
  // logs abertos: recarrega a cada 1,5 s enquanto roda
  useEffect(() => {
    if (!open) return
    let alive = true
    const load = (): void => {
      api.processes
        .logs(chatId, p.id, 200)
        .then((r) => alive && (setLogs(r), setErr(null)))
        .catch((e) => alive && setErr(errorMessage(e)))
    }
    load()
    const t = running ? setInterval(load, 1500) : null
    return () => {
      alive = false
      if (t) clearInterval(t)
    }
  }, [open, chatId, p.id, running])
  const text = logs ? logs.lines.map((l) => `${l.n}\t${l.text}`).join('\n') : ''
  return (
    // linha do popover: raio 8, hover bg-hover; separação por espaço (sem divisor por item)
    <div data-testid="process-item" className="rounded-lg px-2.5 py-2 hover:bg-hover">
      <div className="flex items-center gap-2">
        <span
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            running ? 'animate-pulse-soft bg-success' : p.exitCode === 0 ? 'bg-faint' : 'bg-danger'
          )}
        />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg">
          {p.name || p.command.split(/\s+/)[0]}
        </span>
        <span className="shrink-0 font-mono text-[12px] text-faint">{p.id}</span>
        <span className="shrink-0 text-[12px] text-subtle tabular-nums">
          {processState(p, now)}
        </span>
      </div>
      <Tip label={`${p.command}\n(cwd: ${p.cwd})`}>
        <p className="mt-1 truncate pl-3.5 font-mono text-[12px] text-muted">$ {p.command}</p>
      </Tip>
      {p.lastLine && !open && (
        <p className="mt-0.5 truncate pl-3.5 font-mono text-[12px] text-faint">{p.lastLine}</p>
      )}
      {!remote && (
        <div className="mt-1 -mb-1 flex items-center gap-1 pl-1">
          <Button
            size="sm"
            variant="ghost"
            icon={
              <ChevronRight className={cn('size-3.5 transition-transform', open && 'rotate-90')} />
            }
            onClick={() => setOpen((o) => !o)}
          >
            Ver logs
            <span className="font-normal text-faint">
              · {p.lines.toLocaleString('pt-BR')} linhas
            </span>
          </Button>
          <span className="flex-1" />
          {running ? (
            <Tip label="Encerrar o comando (o agente recebe o aviso de término)">
              <Button
                size="sm"
                variant="ghost"
                data-testid="process-stop"
                disabled={stopping}
                className="!text-danger"
                icon={<CircleStop className="size-3.5" />}
                onClick={() => {
                  setStopping(true)
                  void stopProcess(chatId, p.id).finally(() => setStopping(false))
                }}
              >
                {stopping ? 'Parando…' : 'Parar'}
              </Button>
            </Tip>
          ) : (
            <Tip label="Tirar da lista (o arquivo de log continua no disco)">
              <Button
                size="sm"
                variant="ghost"
                data-testid="process-dismiss"
                disabled={stopping}
                icon={<X className="size-3.5" />}
                onClick={() => {
                  setStopping(true)
                  void stopProcess(chatId, p.id).finally(() => setStopping(false))
                }}
              >
                Remover
              </Button>
            </Tip>
          )}
        </div>
      )}
      {open && !remote && (
        <div className="mt-2">
          <div className="mb-1 flex items-center gap-2 text-[12px] text-faint">
            <ScrollText className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate font-mono" title={p.logFile}>
              {p.logFile || 'log só em memória'}
            </span>
            <CopyButton text={text} className="-my-1" />
          </div>
          {/* bloco dentro do popover: um tom só, sem segunda borda (P1) */}
          <pre
            data-testid="process-logs"
            className="max-h-64 overflow-auto rounded-lg bg-control px-2.5 py-2 font-mono text-[12px] leading-relaxed whitespace-pre-wrap text-fg"
          >
            {err ? (
              <span className="text-danger">{err}</span>
            ) : logs ? (
              text || <span className="text-faint italic">(sem saída)</span>
            ) : (
              <span className="text-faint italic">carregando…</span>
            )}
          </pre>
        </div>
      )}
    </div>
  )
}

export function ProcessesBadge({ chatId }: { chatId: string }): React.JSX.Element | null {
  const list = useStore(selectProcesses(chatId))
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const chip = processesChip(list)
  const now = useNow(open)
  const level = useBarLevel('processes')
  // lista esvaziou (último removido/parado): fecha o popover junto com o chip (ajuste durante o
  // render — não reabre sozinho quando surgir outro processo)
  if (!chip && open) setOpen(false)
  if (!chip) return null
  const n = chip.count
  const finished = chip.kind === 'finished'
  const failed = finished ? chip.failed : 0
  const s = n === 1 ? '' : 's'
  const tip = finished
    ? `${n} processo${s} encerrado${s}${failed ? ` (${failed} com falha)` : ''} — ver/remover`
    : 'Comandos do shell em segundo plano deste chat'
  return (
    <>
      <Tip side="bottom" label={tip}>
        <button
          ref={anchor}
          type="button"
          data-testid="processes-badge"
          {...barAttrs('processes', level)}
          data-state={finished ? (failed ? 'failed' : 'finished') : 'running'}
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-label={finished ? tip : `${n} processo${s} em segundo plano`}
          className={cn(
            'no-drag flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium whitespace-nowrap',
            finished
              ? 'bg-hover text-muted hover:bg-active hover:text-fg'
              : 'bg-success/12 text-success hover:bg-success/20'
          )}
        >
          <span className="relative flex">
            <Activity className="size-3.5" />
            {failed > 0 && (
              <span
                data-testid="processes-badge-warning"
                className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-warning ring-2 ring-bg"
              />
            )}
          </span>
          <span className="tabular-nums">
            {level === 0 ? `${n} ${finished ? `encerrado${s}` : `processo${s}`}` : n}
          </span>
        </button>
      </Tip>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchor={anchor}
        width={420}
        align="end"
        maxHeight={760}
      >
        {/* o Popover limita a altura ao espaço até a borda da janela; só a lista rola
            (título e nota fixos) e ela mesma não passa de ~60% da altura da janela */}
        <div data-testid="processes-popover" className="flex min-h-0 flex-1 flex-col py-1">
          <div className="shrink-0 px-3 pt-1 pb-1.5 text-[13px] font-medium text-subtle">
            Processos em segundo plano
            {list.length > 0 && (
              <span className="ml-1.5 font-normal text-faint">· {list.length}</span>
            )}
          </div>
          <div
            data-testid="processes-list"
            className="max-h-[60vh] min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain border-y border-border px-1.5 py-1.5"
          >
            {list.length === 0 ? (
              <p className="px-1.5 py-2 text-[13px] text-subtle">Nenhum processo.</p>
            ) : (
              [...list]
                .reverse()
                .map((p) => <ProcessRow key={p.id} chatId={chatId} p={p} now={now} />)
            )}
          </div>
          <p className="shrink-0 px-3 pt-2 pb-1 text-[12px] leading-snug text-faint">
            Continuam rodando entre turnos; são encerrados ao fechar o ClearChat ou apagar o chat.
            Os que terminam sozinhos ficam na lista até Remover.
          </p>
        </div>
      </Popover>
    </>
  )
}
