// Chamadas laterais (juiz do Smart-Approve, resumidor da coleta de contexto, título automático):
// com um modelo de raciocínio obrigatório, avisa e mostra "Tokens de pensamento" (somados ao
// max_tokens da chamada). Modelo em que dá para desligar: só uma linha discreta. Política em
// @shared/sideReasoning (a mesma que o main usa na request). Ver SPEC.md → "Chamadas laterais".
import { Brain } from 'lucide-react'
import { useState } from 'react'
import { normalizeThinkingTokens, SIDE_THINKING } from '@shared/sideReasoning'
import { useSideReasoning } from '../../lib/sideReasoning'
import { C } from '../ui/Tooltip'
import { OptionRow } from './fields'

export function SideThinkingField({
  providerId,
  model,
  value,
  onChange,
  defaultTokens,
  call,
  testId
}: {
  providerId: string | null | undefined
  model: string | null | undefined
  /** Valor salvo (null/ausente = o padrão). */
  value: number | null | undefined
  onChange: (v: number | null) => void
  defaultTokens: number
  /** Nome da chamada no texto de ajuda (ex.: "do juiz"). */
  call: string
  testId: string
}): React.JSX.Element | null {
  const r = useSideReasoning(providerId, model)
  const [text, setText] = useState(value == null ? '' : String(value))
  const [prev, setPrev] = useState(value)
  if (prev !== value) {
    setPrev(value)
    setText(value == null ? '' : String(value))
  }
  if (!r) return null
  // linha de opção (card agrupado): no meio das outras opções da chamada lateral, nunca caixa
  // emoldurada; o aviso do raciocínio obrigatório é o estado da linha, em `warning`
  if (r.mode !== 'minimal')
    return r.explicitOff ? (
      <OptionRow testId={`${testId}-off`} label="Raciocínio desligado nesta chamada." muted />
    ) : null
  const commit = (raw: string): void => {
    const n = parseInt(raw, 10)
    if (!raw.trim() || Number.isNaN(n)) return onChange(null)
    const v = normalizeThinkingTokens(n)
    setText(v == null ? '' : String(v))
    onChange(v)
  }
  return (
    <OptionRow
      testId={testId}
      label="Tokens de pensamento"
      help={
        <>
          O raciocínio conta no limite de tokens: este valor é <strong>somado</strong> ao{' '}
          <C>max_tokens</C> da chamada {call}, para o pensamento não consumir a resposta (que viria
          vazia ou cortada). Vazio = {defaultTokens.toLocaleString('pt-BR')} (padrão);{' '}
          {SIDE_THINKING.min}–{SIDE_THINKING.max.toLocaleString('pt-BR')}. Só vale em modelos de
          raciocínio obrigatório.
        </>
      }
      status={
        <span data-testid={`${testId}-note`} className="flex items-start gap-1.5 text-warning">
          <Brain aria-hidden className="mt-px size-3.5 shrink-0" />
          <span>
            {r.mandatory === false
              ? 'Este modelo pode raciocinar e não dá para garantir que desligue (fora da tabela) — esforço mínimo.'
              : 'Este modelo sempre raciocina (thinking obrigatório) — esforço mínimo.'}
          </span>
        </span>
      }
      control={
        <input
          type="number"
          value={text}
          step={256}
          min={SIDE_THINKING.min}
          max={SIDE_THINKING.max}
          placeholder={String(defaultTokens)}
          aria-label={`Tokens de pensamento ${call}`}
          onChange={(e) => {
            setText(e.target.value)
            const n = parseInt(e.target.value, 10)
            if (!e.target.value.trim()) onChange(null)
            else if (!Number.isNaN(n) && n >= SIDE_THINKING.min && n <= SIDE_THINKING.max)
              onChange(n)
          }}
          onBlur={(e) => commit(e.target.value)}
          className="field h-8 w-24 px-2.5 py-0 text-right text-[13px] tabular-nums [&::-webkit-inner-spin-button]:opacity-0 hover:[&::-webkit-inner-spin-button]:opacity-100 focus:[&::-webkit-inner-spin-button]:opacity-100"
        />
      }
    />
  )
}
