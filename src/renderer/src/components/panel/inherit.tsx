// Herança ao vivo da persona no painel do chat (protocolo 1.10.0 — @shared/chatInherit): os
// editores (os mesmos do editor de personas) leem daqui se uma unidade é PRÓPRIA do chat ou
// herdada, qual seria o valor herdado e como "voltar a herdar". Fora do painel de um chat que herda
// (editor de personas, chat sem persona, chat antigo ainda não migrado) não há contexto e nada
// aparece.
import { Link2, RotateCcw } from 'lucide-react'
import { useCallback, useMemo, type ReactNode } from 'react'
import { mcpLabel } from '@shared/mcp'
import {
  inheritanceActive,
  inheritedUnitValue,
  isOwn,
  ownUnits,
  personaDefines
} from '@shared/chatInherit'
import type { Chat } from '@shared/types'
import { cn } from '../../lib/format'
import { inheritEnvFrom, unitLabel, unitValueText } from '../../lib/inherit'
import { useStore } from '../../store'
import { Chip } from '../ui/Chip'
import { HelpTip, Tip } from '../ui/Tooltip'
import { InheritContext as Ctx, useInherit, type InheritCtx } from './inheritContext'

/** Provê a herança do chat aos editores de dentro (só quando ela vale aqui). */
export function ChatInheritProvider({
  chat,
  children
}: {
  chat: Chat
  children: ReactNode
}): React.JSX.Element {
  const presets = useStore((s) => s.presets)
  const settings = useStore((s) => s.settings)
  const providers = useStore((s) => s.providers)
  const revertUnits = useStore((s) => s.revertUnits)
  const preset = chat.config.presetId
    ? (presets.find((p) => p.id === chat.config.presetId) ?? null)
    : null
  const value = useMemo<InheritCtx | null>(() => {
    if (!preset || !inheritanceActive(chat.config, preset.config)) return null
    const env = inheritEnvFrom(settings, providers)
    const providerName = (id: string): string | null =>
      providers.find((p) => p.id === id)?.name ?? null
    const inherited = (u: string): unknown => inheritedUnitValue(chat.config, u, preset.config, env)
    return {
      personaName: preset.name,
      isOwn: (u) => isOwn(chat.config, u),
      inherited,
      source: (u) =>
        personaDefines(preset.config, u)
          ? `persona “${preset.name}”`
          : `padrão de “Novos chats” (a persona “${preset.name}” não define)`,
      inheritedText: (u) => unitValueText(u, inherited(u), providerName),
      revert: (units) => void revertUnits(chat.id, units),
      own: ownUnits(chat.config)
    }
  }, [chat.config, chat.id, preset, settings, providers, revertUnits])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

/**
 * Linha "Campos sem marca seguem X ao vivo" das configurações do chat (só quando o chat herda de uma
 * persona; dentro do `ChatInheritProvider`).
 */
export function InheritBanner({ className }: { className?: string }): React.JSX.Element | null {
  const value = useInherit()
  if (!value) return null
  // alerta na coluna do conteúdo (DESIGN §5 `.alert`): nada de faixa colorida de ponta a ponta
  return (
    <div
      data-testid="inherit-banner"
      className={cn('alert alert-accent items-center py-2.5 text-muted', className)}
    >
      <Link2 aria-hidden />
      <span className="min-w-0 flex-1">
        Campos sem marca seguem <span className="text-fg">“{value.personaName}”</span> ao vivo
      </span>
      <HelpTip label="Herança da persona">
        Os campos que você mudou neste chat ficam marcados com{' '}
        <Chip tone="accent" icon={<RotateCcw aria-hidden className="size-2.5" />}>
          neste chat
        </Chip>{' '}
        — clique na marca para voltar a herdar.
      </HelpTip>
    </div>
  )
}

/**
 * Sem herança aqui dentro: editores reaproveitados para outra coisa que não as unidades do chat
 * (ex.: modelo/params da chamada de voz — `voice.model.params` não é `params.<nome>`).
 */
export function NoInheritProvider({ children }: { children: ReactNode }): React.JSX.Element {
  return <Ctx.Provider value={null}>{children}</Ctx.Provider>
}

/**
 * Marca de campo PRÓPRIO do chat ("neste chat" + ↺): clicar volta a herdar da persona; o tooltip
 * mostra o valor herdado. Campo herdado → nada (segue a persona; a seção Persona da aba Chat explica).
 * Várias unidades (ex.: a seção Parâmetros inteira) → volta a herdar todas as próprias.
 */
export function InheritMark({
  units,
  className
}: {
  units: readonly string[]
  className?: string
}): React.JSX.Element | null {
  const ctx = useInherit()
  const servers = useStore((s) => s.mcp)
  const mcpName = useCallback(
    (id: string): string | null => {
      const v = servers?.find((x) => x.server.id === id)
      return v ? mcpLabel(v.server) : null
    },
    [servers]
  )
  if (!ctx) return null
  const nameOf = (u: string): string => unitLabel(u, mcpName)
  const own = units.filter(ctx.isOwn)
  if (!own.length) return null
  const one = own.length === 1 ? own[0] : null
  const label = (
    <span className="block max-w-[280px] leading-snug">
      <span className="block">
        {one
          ? `Voltar a herdar da persona “${ctx.personaName}”`
          : `Voltar a herdar ${own.length} campos da persona “${ctx.personaName}”`}
      </span>
      {one ? (
        <span className="mt-0.5 block text-subtle">
          Herdado: {ctx.inheritedText(one)} — {ctx.source(one)}
        </span>
      ) : (
        <span className="mt-0.5 block text-subtle">{own.map(nameOf).join(', ')}</span>
      )}
    </span>
  )
  return (
    <Tip label={label}>
      <button
        type="button"
        data-testid="inherit-revert"
        data-units={own.join(' ')}
        aria-label={
          one
            ? `Voltar a herdar da persona “${ctx.personaName}” (${nameOf(one)})`
            : `Voltar a herdar da persona “${ctx.personaName}” (${own.length} campos)`
        }
        onClick={(e) => {
          e.stopPropagation()
          ctx.revert(own)
        }}
        className={cn(
          // a mesma pílula do `Chip` (tom accent), clicável: hover = um degrau a mais de fundo
          'inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full bg-accent-soft px-1.5 text-[10.5px] font-medium tracking-normal text-accent-strong normal-case hover:shadow-[inset_0_0_0_100px_var(--color-hover)]',
          className
        )}
      >
        <RotateCcw aria-hidden className="size-2.5" />
        neste chat
      </button>
    </Tip>
  )
}
