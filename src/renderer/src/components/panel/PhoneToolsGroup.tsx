// Tools só do celular (protocolo 1.10.0, §4.3.6 — "Tools de um tipo de aparelho") na lista de
// tools do chat/persona e da chamada de voz: alternáveis, esmaecidas, com a nota de que o computador
// não as manda ao modelo.
import {
  DEVICE_ONLY_LABEL,
  DEVICE_ONLY_NOTE,
  DEVICE_ONLY_TITLE,
  PHONE_TOOL_HELP,
  PHONE_TOOL_LABELS,
  PHONE_TOOL_NAMES
} from '@shared/deviceTools'
import type { ChatConfig } from '@shared/types'
import { Switch } from '../ui/controls'
import { HelpTip } from '../ui/Tooltip'
import { ToolGroupTitle, ToolRow } from './fields'
import { ToolFullChip } from './ToolFullChip'

/**
 * Tools só do celular (§4.3.6): ficam na lista do chat/persona e são alternáveis aqui, mas o
 * computador nunca as manda ao modelo — esmaecidas, com a nota dizendo isso (nada escondido vai ao
 * modelo). Valem quando o chat roda no celular. Também na lista de tools da chamada de voz.
 */
export function PhoneToolsGroup({
  tools,
  onToggle,
  marks = true,
  compact,
  hostPhone
}: {
  tools: readonly string[]
  onToggle: (tool: string, on: boolean) => void
  /** Marcas "neste chat" (a lista é a do chat; na chamada de voz não há herança por tool). */
  marks?: boolean
  /** Compactação ligada (1.11.0): chip "compacta"/"completa" — vale quando o chat roda no celular. */
  compact?: {
    cfg: Pick<ChatConfig, 'toolsCompact' | 'toolsFull'>
    patch: (p: Partial<ChatConfig>) => void
  }
  /**
   * O chat roda num celular (controle remoto, 1.28.0 — o nome dele): o grupo vale (não esmaece) e a
   * nota diz que estas vão ao modelo lá.
   */
  hostPhone?: string
}): React.JSX.Element {
  const active = !!hostPhone
  const note = active
    ? `Vão ao modelo: este chat roda no celular (${hostPhone}).`
    : DEVICE_ONLY_NOTE.phone
  // grupo próprio da lista (card agrupado), rótulo sem caixa alta; desligadas = título `subtle`
  // (sem esmaecer o switch por opacidade)
  return (
    <div data-testid="tools-device-phone" className="pt-3">
      <ToolGroupTitle title={DEVICE_ONLY_TITLE.phone}>
        <HelpTip label={DEVICE_ONLY_TITLE.phone}>{note}</HelpTip>
      </ToolGroupTitle>
      <div className="group-card">
        {PHONE_TOOL_NAMES.map((t) => {
          const on = tools.includes(t)
          return (
            <ToolRow
              key={t}
              tool={t}
              deviceOnly="phone"
              label={PHONE_TOOL_LABELS[t]}
              labelTitle={DEVICE_ONLY_LABEL.phone}
              muted={!active || !on}
              info={
                <HelpTip label={PHONE_TOOL_LABELS[t]}>
                  {PHONE_TOOL_HELP[t]}{' '}
                  {active
                    ? `Definição e execução no celular (${hostPhone}), onde este chat roda.`
                    : 'Definição e execução no celular: neste computador ela não vai na request nem no texto das tools.'}
                </HelpTip>
              }
              inherit={marks ? [`enabledTools.${t}`] : undefined}
              control={
                <>
                  {compact && on && (
                    <ToolFullChip name={t} cfg={compact.cfg} patch={compact.patch} dim={!active} />
                  )}
                  <Switch
                    checked={on}
                    label={PHONE_TOOL_LABELS[t]}
                    onChange={(v) => onToggle(t, v)}
                  />
                </>
              }
            />
          )
        })}
      </div>
    </div>
  )
}
