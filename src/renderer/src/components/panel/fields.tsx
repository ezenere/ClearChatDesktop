// Peças visuais compartilhadas pelas abas do painel e pelo editor de personas.
import { AlertCircle, AlertTriangle, ChevronRight, Info, RotateCcw } from 'lucide-react'
import { useCallback, useContext, useId, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { validateJson, type SectionSummary } from '../../lib/configSummary'
import {
  SectionErrorContext,
  useSectionError,
  type ReportSectionError
} from '../../lib/sectionError'
import { cn } from '../../lib/format'
import { useFlatSections, type FlatSections } from '../../lib/flatSections'
import { useStore } from '../../store'
import { PageHeaderSlot } from '../ui/pageNodes'
import { Button, Switch } from '../ui/controls'
import { Chip } from '../ui/Chip'
import { HelpTip, Tip } from '../ui/Tooltip'
import { InheritMark } from './inherit'

// ---------------- seção recolhível ----------------

export interface CollapsibleSectionProps {
  /** Id estável da seção (testes: `collapse-<id>`; `data-collapse-id`). */
  id: string
  title: string
  children: ReactNode
  /** Resumo à direita do título com a seção fechada (o que difere do padrão). */
  summary?: SectionSummary | string | null
  /** Ícones (i) / ações que ficam visíveis mesmo fechada. */
  aside?: ReactNode
  /** Ajuda estática da seção → (?) no cabeçalho (visível mesmo fechada), antes do `aside`. */
  help?: ReactNode
  /** `data-section` (destino de focusConfig): focar abre a seção. */
  section?: string
  /** Outros `data-section` dentro dela que também a abrem ao serem focados. */
  focusIds?: string[]
  /** Erro vindo dos dados (ex.: JSON salvo inválido): abre e marca o cabeçalho. */
  error?: string | null
  /** Aviso (não abre): ícone âmbar no cabeçalho com o texto no tooltip. */
  warning?: string | null
  /** Aberta ao montar (padrão e regra do painel: fechada — lib/collapse). */
  defaultOpen?: boolean
  /** `section` = seção do painel; `sub` = disclosure menor dentro de uma seção. */
  level?: 'section' | 'sub'
  /**
   * Unidades da herança da persona (painel do chat): marca "neste chat" + voltar a herdar no
   * cabeçalho. `inheritClosed`: só com a seção fechada (aberta, cada campo tem a sua marca).
   */
  inherit?: readonly string[]
  inheritClosed?: boolean
}

/**
 * Seção recolhível do painel direito e do editor de personas. Cabeçalho = botão com chevron
 * (`aria-expanded`, Enter/Espaço), resumo quando fechada. Começa SEMPRE recolhida e o aberto não é
 * lembrado (trocar de aba ou de chat recolhe — lib/collapse). O conteúdo só é montado aberto; um
 * erro (prop `error` ou `useSectionError` de um campo dentro) a mantém aberta.
 */
export function CollapsibleSection(props: CollapsibleSectionProps): React.JSX.Element {
  const flat = useFlatSections()
  return flat ? <FlatSection {...props} flat={flat} /> : <Collapsible {...props} />
}

/** Mesmo erro dos campos de dentro (lib/sectionError), propagado para a seção de fora. */
function useChildErrors(error?: string | null): {
  err: string | null
  report: ReportSectionError
} {
  const [childErrors, setChildErrors] = useState<Record<string, string>>({})
  const report = useCallback<ReportSectionError>(
    (key, err) =>
      setChildErrors((cur) => {
        if ((cur[key] ?? null) === err) return cur
        const next = { ...cur }
        if (err) next[key] = err
        else delete next[key]
        return next
      }),
    []
  )
  const err = error || Object.values(childErrors)[0] || null
  useSectionError(err)
  return { err, report }
}

function ErrorBadge({ err }: { err: string }): React.JSX.Element {
  return (
    <span title={err} className="inline-flex shrink-0">
      <Chip testId="collapse-error" tone="danger" icon={<AlertCircle className="size-3" />}>
        {err.length > 28 ? 'inválido' : err}
      </Chip>
    </span>
  )
}

function WarnIcon({ warning }: { warning: string }): React.JSX.Element {
  return (
    <span data-testid="collapse-warning" title={warning} className="inline-flex shrink-0">
      <AlertTriangle aria-hidden className="size-3.5 text-warning" />
      <span className="sr-only">{warning}</span>
    </span>
  )
}

/**
 * A seção numa página aninhada (lib/flatSections): sempre aberta. Com `titles`, um título 13px e os
 * ícones ao lado; sem, os ícones vão para o cabeçalho da página (a página é a seção). Uma `sub` vira
 * um subtítulo pequeno, também aberta.
 */
function FlatSection({
  flat,
  id,
  title,
  children,
  aside,
  help,
  section,
  error,
  warning,
  level = 'section',
  inherit,
  inheritClosed = false
}: CollapsibleSectionProps & { flat: FlatSections }): React.JSX.Element | null {
  const { err, report } = useChildErrors(error)
  const slot = useContext(PageHeaderSlot)
  const hidden =
    !!flat.hide?.includes(id) || (level === 'section' && !!flat.only && !flat.only.includes(id))
  if (hidden) return null
  const icons = (
    <>
      {err && <ErrorBadge err={err} />}
      {!err && warning && <WarnIcon warning={warning} />}
      {/* `inheritClosed`: cada campo já tem a marca (a seção aqui está sempre aberta) */}
      {inherit && !inheritClosed && <InheritMark units={inherit} />}
    </>
  )
  const body = (
    <SectionErrorContext.Provider value={report}>{children}</SectionErrorContext.Provider>
  )
  if (level === 'sub' && !flat.pages?.includes(id))
    return (
      <div data-section={section} data-collapse-id={id} data-flat className="space-y-2 pt-1">
        <div className="flex min-h-6 items-center gap-1.5">
          <h4 className="text-[13px] font-medium text-muted">{title}</h4>
          {help && <HelpTip label={title}>{help}</HelpTip>}
          {icons}
          {aside && <div className="ml-auto flex shrink-0 items-center gap-1.5">{aside}</div>}
        </div>
        <div className="space-y-2">{body}</div>
      </div>
    )
  if (!flat.titles || level === 'sub' || flat.untitled?.includes(id)) {
    const head = (
      <>
        {help && <HelpTip label={title}>{help}</HelpTip>}
        {icons}
        {aside}
      </>
    )
    return (
      <section
        data-section={section}
        data-collapse-id={id}
        data-flat
        className="space-y-3 [&+&]:mt-6"
      >
        {slot ? (
          createPortal(head, slot)
        ) : (
          <div className="flex items-center justify-end gap-1.5 empty:hidden">{head}</div>
        )}
        {body}
      </section>
    )
  }
  return (
    <section
      data-section={section}
      data-collapse-id={id}
      data-flat
      className="space-y-3 [&+&]:mt-6"
    >
      <div className="flex min-h-6 items-center gap-1.5">
        <h3 className="text-[15px] leading-[22px] font-semibold text-fg">{title}</h3>
        {help && <HelpTip label={title}>{help}</HelpTip>}
        {icons}
        {aside && <div className="ml-auto flex shrink-0 items-center gap-1.5">{aside}</div>}
      </div>
      {body}
    </section>
  )
}

function Collapsible({
  id,
  title,
  children,
  summary,
  aside,
  help,
  section,
  focusIds,
  error,
  warning,
  defaultOpen = false,
  level = 'section',
  inherit,
  inheritClosed = false
}: CollapsibleSectionProps): React.JSX.Element {
  const [saved, setSaved] = useState(defaultOpen)
  const focus = useStore((s) => s.configFocus)
  const focusMatch = !!focus && (focus === section || !!focusIds?.includes(focus))
  // propaga o erro para a seção de fora (sub dentro de seção)
  const { err, report } = useChildErrors(error)
  const open = saved || focusMatch || !!err
  // focusConfig abriu a seção: fica aberta depois que o foco passa (ajuste no render)
  if (focusMatch && !saved) setSaved(true)

  const uid = useId()
  const btnId = `${uid}-btn`
  const bodyId = `${uid}-body`
  const sum = typeof summary === 'string' ? { text: summary, changed: false } : summary
  const toggle = (): void => {
    if (err) return // corrigir o erro antes de recolher
    setSaved(!open)
  }
  const errorBadge = err && <ErrorBadge err={err} />
  const warnIcon = !err && warning && <WarnIcon warning={warning} />
  const summaryEl = !open && sum && (
    <span
      data-testid="collapse-summary"
      data-changed={sum.changed || undefined}
      title={sum.text}
      className={cn(
        'min-w-0 truncate text-[12.5px] font-normal',
        sum.changed ? 'text-accent-strong' : 'text-faint'
      )}
    >
      {sum.text}
    </span>
  )
  const body = open && (
    <SectionErrorContext.Provider value={report}>
      {/* sem role="region": muitas seções viram landmarks demais (APG) e o nome dela colidiria
          com o rótulo do campo de mesmo nome (ex.: "System prompt") */}
      <div
        id={bodyId}
        className={cn(
          'animate-fade-in',
          level === 'section' ? 'space-y-3 pb-5' : 'mt-1.5 space-y-2'
        )}
      >
        {children}
      </div>
    </SectionErrorContext.Provider>
  )
  const helpEl = help && <HelpTip label={title}>{help}</HelpTip>
  const inheritEl = inherit && (!inheritClosed || !open) && <InheritMark units={inherit} />
  const buttonProps = {
    type: 'button' as const,
    id: btnId,
    'aria-expanded': open,
    'aria-controls': open ? bodyId : undefined,
    'data-testid': `collapse-${id}`,
    title: err ? 'Corrija o erro para recolher' : undefined,
    onClick: toggle
  }

  if (level === 'sub')
    return (
      <div data-section={section} data-collapse-id={id} data-open={open || undefined}>
        <div className="flex min-h-6 items-center gap-1.5 text-[13px] text-subtle">
          <button
            {...buttonProps}
            className="group -ml-0.5 inline-flex min-w-0 shrink-0 items-center gap-1 rounded px-0.5 py-0.5 hover:text-fg"
          >
            <ChevronRight
              className={cn(
                'size-4 shrink-0 text-faint transition-transform duration-150',
                open && 'rotate-90'
              )}
            />
            {title}
          </button>
          {helpEl}
          {errorBadge}
          {warnIcon}
          {inheritEl}
          {summaryEl}
          {aside && <div className="ml-auto flex shrink-0 items-center gap-1.5">{aside}</div>}
        </div>
        {body}
      </div>
    )

  return (
    <section
      data-section={section}
      data-collapse-id={id}
      data-open={open || undefined}
      className="scroll-mt-2 border-b border-border px-4 last:border-b-0"
    >
      <div className="flex items-center gap-2 py-3.5">
        <h3 className="min-w-0 flex-1">
          <button
            {...buttonProps}
            className="group -mx-1 flex w-[calc(100%+0.5rem)] min-w-0 items-center gap-1.5 rounded-md px-1 py-1 text-left text-[14px] font-medium text-fg"
          >
            <ChevronRight
              className={cn(
                'size-3.5 shrink-0 text-faint transition-transform duration-150 group-hover:text-muted',
                open && 'rotate-90'
              )}
            />
            <span className="shrink-0">{title}</span>
            {errorBadge}
            {warnIcon}
            {summaryEl && <span className="ml-auto flex min-w-0 justify-end">{summaryEl}</span>}
          </button>
        </h3>
        {(helpEl || aside || inheritEl) && (
          <div className="flex shrink-0 items-center gap-1.5">
            {inheritEl}
            {helpEl}
            {aside}
          </div>
        )}
      </div>
      {body}
    </section>
  )
}

/**
 * Classes da linha de opção (DESIGN.md §7 "Opções simples"): uma `settings-row` (48 px, 10×16,
 * divisor recuado) que se agrupa sozinha — linhas de opção vizinhas formam UM card agrupado (borda
 * `border`, raio 14) sem precisar de contêiner; dentro de um `group-card`/`SettingsGroup` a linha
 * não desenha borda própria (o card já desenha). Nunca opção solta na folha.
 */
const OPTION_ROW = cn(
  'settings-row option-row border-x border-border',
  // primeira da sequência: borda e cantos de cima; última: de baixo; entre elas, sem respiro
  '[&:not(.option-row+*)]:rounded-t-card [&:not(.option-row+*)]:border-t',
  '[&:not(:has(+.option-row))]:rounded-b-card [&:not(:has(+.option-row))]:border-b',
  '[&:has(+.option-row)]:mb-0',
  '[.group-card_&]:rounded-none! [.group-card_&]:border-0!'
)

/**
 * Linha "título (+ (?) / </> / marca de herança) · estado abaixo · controle à direita" — a forma
 * única das opções simples (switch, número, select) nas Configurações do chat e do app.
 */
export function OptionRow({
  label,
  helpLabel,
  info,
  help,
  status,
  inherit,
  control,
  muted,
  testId,
  className,
  data,
  children
}: {
  label: ReactNode
  /** Nome do (?) quando o rótulo não é texto. */
  helpLabel?: string
  info?: ReactNode
  /** Ajuda estática (o que a opção faz) → (?) depois do rótulo. "\n" separa parágrafos. */
  help?: ReactNode
  /** Linha visível abaixo do rótulo — só estado/aviso (dinâmico), nunca descrição estática. */
  status?: ReactNode
  /** Unidade(s) da herança da persona (painel do chat): marca "neste chat" + voltar a herdar. */
  inherit?: readonly string[]
  /** Controle à direita (switch, número, select, botões). */
  control?: ReactNode
  /** Opção inativa (ex.: tool desligada): título em `text-subtle`. */
  muted?: boolean
  testId?: string
  className?: string
  /** Atributos `data-*` extras da linha (ex.: `{ tool: 'shell' }`). */
  data?: Record<string, string | undefined>
  /** Conteúdo extra abaixo (largura toda). */
  children?: ReactNode
}): React.JSX.Element {
  const attrs = Object.fromEntries(Object.entries(data ?? {}).map(([k, v]) => [`data-${k}`, v]))
  return (
    <div data-testid={testId} {...attrs} className={cn(OPTION_ROW, className)}>
      <div className="flex items-center gap-4">
        <div className="min-w-0 flex-1">
          {/* inline: num rótulo de duas linhas o (?) e o </> ficam logo depois da última palavra */}
          <div className={cn('text-[14px] leading-5', muted ? 'text-subtle' : 'text-fg')}>
            {label}
            {help && (
              <HelpTip
                label={helpLabel ?? (typeof label === 'string' ? label : undefined)}
                className="ml-1.5 -translate-y-px"
              >
                {help}
              </HelpTip>
            )}
            {info && (
              <span className="ml-1.5 inline-flex -translate-y-px align-middle">{info}</span>
            )}
            {inherit && (
              <span className="ml-1.5 inline-flex -translate-y-px align-middle empty:hidden">
                <InheritMark units={inherit} />
              </span>
            )}
          </div>
          {status && <div className="mt-0.5 text-[13px] leading-[18px] text-subtle">{status}</div>}
        </div>
        {control && <div className="flex shrink-0 items-center gap-2">{control}</div>}
      </div>
      {children}
    </div>
  )
}

/** Título de um grupo da lista de ferramentas ("Memória e skills", "Só no celular"). */
export function ToolGroupTitle({
  title,
  children
}: {
  title: string
  children?: ReactNode
}): React.JSX.Element {
  return (
    <div className="mb-2 flex items-center gap-1.5 px-0.5">
      <h4 className="text-[15px] leading-[22px] font-semibold text-fg">{title}</h4>
      {children}
    </div>
  )
}

/**
 * Linha de ferramenta (≥ 40 px, como o card agrupado do OpenBot): nome 14 + id mono 12 (`subtle`)
 * e o </> à esquerda; marca de herança, chip completa/compacta e o switch à direita.
 */
export function ToolRow({
  tool,
  label,
  muted,
  info,
  inherit,
  control,
  deviceOnly,
  labelTitle
}: {
  tool: string
  label: string
  muted?: boolean
  info?: ReactNode
  inherit?: readonly string[]
  control?: ReactNode
  /** `data-device-only` (tools só do celular). */
  deviceOnly?: string
  /** Tooltip nativo do nome. */
  labelTitle?: string
}): React.JSX.Element {
  return (
    <OptionRow
      className="min-h-[40px]! py-[6px]!"
      data={{ tool, 'device-only': deviceOnly }}
      muted={muted}
      label={
        <>
          <span title={labelTitle}>{label}</span>
          <span className="ml-2 font-mono text-[12px] text-subtle">{tool}</span>
        </>
      }
      helpLabel={label}
      info={info}
      inherit={inherit}
      control={control}
    />
  )
}

export function ToggleRow({
  label,
  checked,
  onChange,
  info,
  help,
  status,
  inherit,
  disabled,
  aside,
  testId
}: {
  label: string
  checked: boolean
  onChange: (v: boolean) => void
  info?: ReactNode
  /** Ajuda estática (o que a opção faz) → (?) depois do rótulo. "\n" separa parágrafos. */
  help?: ReactNode
  /** Linha visível abaixo do rótulo — só estado/aviso (dinâmico), nunca descrição estática. */
  status?: ReactNode
  /** Unidade(s) da herança da persona (painel do chat): marca "neste chat" + voltar a herdar. */
  inherit?: readonly string[]
  disabled?: boolean
  /** Ações à esquerda do switch (ex.: "↺ voltar a herdar"). */
  aside?: ReactNode
  testId?: string
}): React.JSX.Element {
  return (
    <OptionRow
      label={label}
      info={info}
      help={help}
      status={status}
      inherit={inherit}
      testId={testId}
      control={
        <>
          {aside}
          <Switch checked={checked} onChange={onChange} label={label} disabled={disabled} />
        </>
      }
    />
  )
}

export function NumberInput({
  value,
  disabled,
  step,
  min,
  max,
  int,
  wide,
  label,
  placeholder,
  onCommit,
  onClear
}: {
  value: number | undefined
  disabled: boolean
  step: number
  min?: number
  max?: number
  int?: boolean
  wide?: boolean
  label?: string
  /** Texto do campo vazio (ex.: o valor herdado — "★ 400"). */
  placeholder?: string
  onCommit: (v: number) => void
  /** O campo ficou vazio (ex.: voltar a herdar / o padrão). Sem ele, vazio não muda nada. */
  onClear?: () => void
}): React.JSX.Element {
  const [text, setText] = useState(value == null ? '' : String(value))
  const [prev, setPrev] = useState(value)
  if (prev !== value) {
    setPrev(value)
    setText(value == null ? '' : String(value))
  }
  // fora do intervalo: os callers não gravam (ou limitam) — o campo avisa em vez de parecer aceito
  // (2026-12-04: "23"/"20" em "Falas do agente" sumiam sem Salvar); sair do campo volta ao valor
  const typed = int ? parseInt(text, 10) : parseFloat(text)
  const outOfRange =
    !disabled &&
    !Number.isNaN(typed) &&
    ((min != null && typed < min) || (max != null && typed > max))
  const range =
    min != null && max != null
      ? `De ${min} a ${max}`
      : min != null
        ? `Mínimo ${min}`
        : `Máximo ${max}`
  return (
    <Tip label={<span className="text-danger">{range} — não salvo</span>} open={outOfRange}>
      <input
        type="number"
        value={text}
        step={step}
        min={min}
        max={max}
        disabled={disabled}
        aria-label={label}
        aria-invalid={outOfRange || undefined}
        placeholder={placeholder}
        onChange={(e) => {
          setText(e.target.value)
          if (!e.target.value.trim()) {
            onClear?.()
            return
          }
          const n = int ? parseInt(e.target.value, 10) : parseFloat(e.target.value)
          if (!Number.isNaN(n)) onCommit(n)
        }}
        onBlur={() => {
          if (outOfRange) setText(value == null ? '' : String(value))
        }}
        className={cn(
          // número dentro da linha (DESIGN §7): 32 px, 96 px, Inter tabular; setas nativas só no
          // hover/foco
          'field h-8 px-2.5 py-0 text-right text-[13px] tabular-nums disabled:opacity-[.42] [&::-webkit-inner-spin-button]:opacity-0 hover:[&::-webkit-inner-spin-button]:opacity-100 focus:[&::-webkit-inner-spin-button]:opacity-100',
          outOfRange && 'border-danger!',
          wide ? 'w-28' : 'w-24'
        )}
      />
    </Tip>
  )
}

export function ExtraBodyEditor({
  value,
  onChange
}: {
  value: string | undefined
  onChange: (v: string | undefined) => void
}): React.JSX.Element {
  const [text, setText] = useState(value ?? '')
  const [prev, setPrev] = useState(value)
  if (prev !== value) {
    setPrev(value)
    if ((value ?? '') !== text && validateJson(text) === null) setText(value ?? '')
  }
  const error = validateJson(text)
  // rascunho inválido (não salvo): a seção recolhível fica aberta e marca o cabeçalho
  useSectionError(error ? 'JSON inválido' : null)
  return (
    <div>
      <textarea
        value={text}
        spellCheck={false}
        aria-label="Body extra (JSON)"
        // exemplo, não valor: o "Nenhum" deixa claro que está vazio
        placeholder={'Nenhum — exemplo:\n{ "provider": { "order": ["anthropic"] } }'}
        onChange={(e) => {
          const t = e.target.value
          setText(t)
          if (validateJson(t) === null) onChange(t.trim() ? t : undefined)
        }}
        className={cn(
          'field min-h-[84px] resize-y font-mono text-[12.5px] leading-relaxed',
          error && 'border-danger!'
        )}
      />
      {/* só o erro fica à vista; vazio/válido é o próprio campo (o (?)/</> da seção explica) */}
      {error && (
        <div className="mt-1 text-[12px]">
          <span className="text-danger">{error} — não salvo</span>
        </div>
      )}
    </div>
  )
}

/** Nota em destaque suave (ex.: subsessão somente leitura) — alerta do tom do tema, sem borda. */
export function Note({
  children,
  tone
}: {
  children: ReactNode
  /** `warning` = aviso (ex.: host do chat offline ou com o app antigo). */
  tone?: 'warning'
}): React.JSX.Element {
  return (
    <div className={cn('alert text-muted', tone === 'warning' ? 'alert-warning' : 'alert-accent')}>
      {tone === 'warning' ? <AlertTriangle aria-hidden /> : <Info aria-hidden />}
      <p className="min-w-0 flex-1">{children}</p>
    </div>
  )
}

/** "Restaurar padrão" dos textos editáveis (prompts). */
export function RestoreButton({ onClick }: { onClick: () => void }): React.JSX.Element {
  return (
    <Button size="sm" variant="ghost" icon={<RotateCcw className="size-3.5" />} onClick={onClick}>
      Restaurar padrão
    </Button>
  )
}
