// Aba Tools (chat e persona): modo de aprovação por item — as 3 opções, com ★ na opção igual ao
// valor herdado: no chat que herda a persona ao vivo (1.10.0), o da persona (ou o global, se ela não
// define o item); senão, o padrão global. Sem override = segue o herdado (a opção ★ aparece
// selecionada); escolher a opção ★ volta a herdar. As listas são globais (Configurações → Aprovações).
import { AlertTriangle, Settings2, Star } from 'lucide-react'
import {
  APPROVAL_ITEM_GROUPS,
  APPROVAL_ITEMS,
  effectiveMode,
  ITEM_LABEL,
  ITEM_TOOL_LABEL,
  normalizeChatModes,
  withChatMode
} from '@shared/approvalPolicy'
import { itemsIn } from '@shared/mcpEnvironment'
import { smartApproveActive } from '@shared/smartApprove'
import type { ApprovalItem, ApprovalMode } from '@shared/types'
import { approvalsSummary } from '../../lib/configSummary'
import { useConfigFocus } from '../../lib/configFocus'
import { cn } from '../../lib/format'
import { useStore } from '../../store'
import { AutoApproveInfo } from '../apiDocs'
import type { CfgProps } from '../panel/editors'
import { CollapsibleSection } from '../panel/fields'
import { Chip } from '../ui/Chip'
import { Button } from '../ui/controls'
import { HelpTip } from '../ui/Tooltip'
import { ModeSelector, SMART_NEEDS_MODEL } from './ApprovalControls'
import { InheritMark } from '../panel/inherit'
import { useInherit } from '../panel/inheritContext'

/** Num ambiente MCP sobram só o terminal e os arquivos. */
const ENVIRONMENT_GROUP: Record<string, string> = {
  'Terminal e web': 'Terminal',
  'Arquivos e agentes': 'Arquivos'
}

export function ChatApprovalSection({
  cfg,
  patch,
  chatScope
}: CfgProps & {
  /** Painel do chat: o aviso "sem modelo" leva à seção Smart-Approve (focusConfig). */
  chatScope?: boolean
}): React.JSX.Element {
  const global = useStore((s) => s.approvalSettings.modes)
  const globalAccept = useStore((s) => s.approvalSettings.smart.acceptEditsInRoot)
  const setSettingsOpen = useStore((s) => s.setSettingsOpen)
  const focusConfig = useConfigFocus()
  const overrides = normalizeChatModes(cfg.approvalModes)
  const judge = smartApproveActive(cfg.smartApprove)
  // chat que herda a persona: ★ = o modo herdado (persona → global) e escolher ★ volta a herdar
  const inh = useInherit()
  const unit = (item: ApprovalItem): string => `approvalModes.${item}`
  const inheritedMode = (item: ApprovalItem): ApprovalMode => {
    const v = inh?.inherited(unit(item)) as ApprovalMode | undefined
    return effectiveMode({ approvalModes: v ? { [item]: v } : {} }, global, item)
  }
  // escolher a opção ★ (= global) remove o override; outra opção fixa o modo neste chat
  const set = (item: ApprovalItem, mode: ApprovalMode): void => {
    if (inh && mode === inheritedMode(item)) return inh.revert([unit(item)])
    patch({ approvalModes: withChatMode(overrides, item, mode, global) })
  }
  const inheritedAccept = (): boolean => {
    const v = inh?.inherited('acceptEditsInRoot')
    return typeof v === 'boolean' ? v : globalAccept
  }
  const smartNoModel = judge
    ? []
    : itemsIn(cfg, APPROVAL_ITEMS).filter((i) => effectiveMode(cfg, global, i) === 'smart')
  return (
    <CollapsibleSection
      id="approvals"
      title="Aprovações"
      section="aprovacoes"
      summary={approvalsSummary(cfg)}
      warning={
        smartNoModel.length
          ? `Em Smart-Approve sem modelo (pedem confirmação): ${smartNoModel.map((i) => ITEM_LABEL[i]).join(', ')}`
          : null
      }
      aside={<AutoApproveInfo />}
      inherit={[...APPROVAL_ITEMS.map(unit), 'acceptEditsInRoot']}
      inheritClosed
      help={
        inh ? (
          <span data-testid="approval-star-hint">
            <Star className="mb-0.5 inline size-2.5 fill-current text-accent-strong" /> marca o
            valor herdado da persona “{inh.personaName}” (ou o padrão global, onde ela não define);
            escolher a opção com estrela volta a herdar (muda junto se ele mudar).
          </span>
        ) : (
          <span data-testid="approval-star-hint">
            <Star className="mb-0.5 inline size-2.5 fill-current text-accent-strong" /> marca o
            padrão global; escolher a opção com estrela segue o padrão global (muda junto se ele
            mudar).
          </span>
        )
      }
    >
      {APPROVAL_ITEM_GROUPS.map((g) => ({ ...g, items: itemsIn(cfg, g.items) }))
        .filter((g) => g.items.length)
        .map((g) => (
          <div key={g.title}>
            <div className="mb-2 px-0.5 text-[13px] font-medium text-subtle">
              {cfg.mcpEnvironment ? ENVIRONMENT_GROUP[g.title] : g.title}
            </div>
            <div className="group-card">
              {g.items.map((item) => {
                const missing = !judge && effectiveMode(cfg, global, item) === 'smart'
                return (
                  <div key={item} className="settings-row">
                    <div className="mb-2 flex items-baseline gap-2">
                      <span className="text-[14px] leading-5 text-fg">{ITEM_LABEL[item]}</span>
                      <span className="font-mono text-[12px] text-subtle">
                        {ITEM_TOOL_LABEL[item]}
                      </span>
                      <InheritMark units={[unit(item)]} />
                      {missing && (
                        <span
                          data-testid={`smart-missing-${item}`}
                          title={`${SMART_NEEDS_MODEL}. Sem modelo, este item pede sua confirmação.`}
                          className="ml-auto inline-flex items-center gap-1 text-[12px] text-warning"
                        >
                          <AlertTriangle className="size-3" /> sem modelo · pergunta
                        </span>
                      )}
                    </div>
                    <ModeSelector
                      item={item}
                      value={
                        inh
                          ? inh.isOwn(unit(item))
                            ? effectiveMode(cfg, global, item)
                            : null
                          : (overrides[item] ?? null)
                      }
                      globalMode={inh ? inheritedMode(item) : global[item]}
                      starLabel={inh ? `Herdado (${inh.source(unit(item))})` : undefined}
                      smartUnavailable={!judge}
                      onChange={(m) => set(item, m)}
                      label={`Aprovação: ${ITEM_LABEL[item]}`}
                      testId={`chat-mode-${item}`}
                      stretch
                    />
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      {inh ? (
        <AcceptEditsRow
          value={
            inh.isOwn('acceptEditsInRoot')
              ? typeof cfg.acceptEditsInRoot === 'boolean'
                ? cfg.acceptEditsInRoot
                : globalAccept
              : null
          }
          globalValue={inheritedAccept()}
          starLabel={`★ Herdado (${inh.source('acceptEditsInRoot')})`}
          onChange={(v) =>
            v === inheritedAccept()
              ? inh.revert(['acceptEditsInRoot'])
              : patch({ acceptEditsInRoot: v === globalAccept ? null : v })
          }
        />
      ) : (
        <AcceptEditsRow
          environment={!!cfg.mcpEnvironment}
          value={typeof cfg.acceptEditsInRoot === 'boolean' ? cfg.acceptEditsInRoot : null}
          globalValue={globalAccept}
          onChange={(v) => patch({ acceptEditsInRoot: v === globalAccept ? null : v })}
        />
      )}
      {/* sem juiz: o aviso mora no botão que leva à seção do modelo (persona: chip com o porquê) */}
      {!judge &&
        (chatScope ? (
          <Button
            size="sm"
            variant="warning"
            data-testid="smart-needs-model"
            icon={<AlertTriangle className="size-3.5" />}
            title="Smart-Approve indisponível: escolha um modelo na seção Smart-Approve"
            onClick={() => focusConfig('smart-approve')}
          >
            Smart-Approve sem modelo · Escolher
          </Button>
        ) : (
          <Chip
            testId="smart-needs-model"
            tone="warning"
            tip="Smart-Approve indisponível: escolha um modelo na seção Smart-Approve."
          >
            Smart-Approve sem modelo
          </Chip>
        ))}
      <button
        type="button"
        onClick={() => setSettingsOpen(true, 'approvals')}
        className="inline-flex items-center gap-1.5 text-[13px] text-accent-strong hover:underline"
      >
        <Settings2 className="size-3.5" /> Padrões globais e listas (Configurações → Aprovações)
      </button>
    </CollapsibleSection>
  )
}

/**
 * "Aceitar edições dentro da raiz do chat": Ligado / Desligado com ★ no padrão global (escolher a
 * opção ★ volta a seguir o global, como nos modos dos itens).
 */
function AcceptEditsRow({
  value,
  globalValue,
  starLabel = '★ Padrão global',
  environment,
  onChange
}: {
  environment?: boolean
  /** null = segue o herdado (global; no chat que herda a persona, o dela). */
  value: boolean | null
  globalValue: boolean
  starLabel?: string
  onChange: (v: boolean) => void
}): React.JSX.Element {
  const label = environment
    ? 'Aceitar edições dentro da pasta'
    : 'Aceitar edições dentro da raiz do chat'
  const shown = value ?? globalValue
  return (
    <div className="group-card">
      <div className="settings-row">
        <div className="mb-2 flex items-baseline gap-2">
          <span className="text-[14px] leading-5 text-fg">{label}</span>
          <HelpTip label={label} className="self-center">
            Ligado: escrever/editar arquivos cujo caminho (após seguir links) fica dentro da raiz
            roda sem perguntar e sem o juiz, em qualquer modo. Caminhos protegidos (.env,
            .git/hooks, ~/.ssh…) continuam perguntando.
          </HelpTip>
          <span className="font-mono text-[12px] text-subtle">write_file · edit_file</span>
          <InheritMark units={['acceptEditsInRoot']} />
        </div>
        <div
          role="radiogroup"
          aria-label={label}
          data-testid="chat-accept-edits"
          data-inherit={value == null ? 'true' : undefined}
          className="seg seg-stretch"
        >
          {[true, false].map((v) => {
            const selected = shown === v
            const star = globalValue === v
            return (
              <button
                key={String(v)}
                type="button"
                role="radio"
                aria-checked={selected}
                data-value={v ? 'on' : 'off'}
                data-global={star || undefined}
                title={star ? starLabel : undefined}
                onClick={() => onChange(v)}
                className="seg-item"
              >
                {v ? 'Ligado' : 'Desligado'}
                {star && (
                  <Star
                    aria-hidden
                    className={cn(
                      'size-2.5 shrink-0 fill-current',
                      selected ? 'text-accent-strong' : 'text-faint'
                    )}
                  />
                )}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
