// Lâmpada do composer: escolher skills do chat para carregar na próxima mensagem (chip "Carregar
// skill X"). No envio o main lê o SKILL.md e o anexa à mensagem como bloco <skill> (SPEC → Skills).
import { Lightbulb, Search, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { Chat } from '@shared/types'
import type { HostEnv } from '@shared/hostEnv'
import type { SkillsDiscovery } from '@shared/skills'
import { cn } from '../../lib/format'
import { activeSkills, filterSkills, shortLocation, skillsConfigOf } from '../../lib/skills'
import { selectPendingSkills, useStore } from '../../store'
import { useChatEnv } from '../../lib/chatEnv'
import { ApiInfo, C, Tip } from '../ui/Tooltip'
import { Popover } from '../ui/layers'
import { Chip } from '../ui/Chip'
import { useSkillsDiscovery } from './hooks'

export function SkillPickerButton({
  chat,
  sessionId
}: {
  chat: Chat
  sessionId: string
}): React.JSX.Element | null {
  const sc = skillsConfigOf(chat.config)
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  // host celular: sem skills (§8.6 "Ambiente do host")
  const { phone } = useChatEnv()
  if (!sc.enabled || phone) return null
  return (
    <>
      <Tip label="Carregar uma skill nesta mensagem">
        <button
          ref={anchor}
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            setOpen((o) => !o)
          }}
          data-testid="skill-picker-button"
          className={cn(
            'press flex size-7 items-center justify-center rounded-full bg-hover text-subtle hover:bg-active hover:text-fg',
            open && 'bg-active text-fg'
          )}
          aria-label="Carregar skill"
        >
          <Lightbulb className="size-4" />
        </button>
      </Tip>
      {open && (
        <Popover
          open={open}
          onClose={() => setOpen(false)}
          anchor={anchor}
          width={380}
          maxHeight={380}
          className="p-1.5"
        >
          <PickerBody chat={chat} sessionId={sessionId} onClose={() => setOpen(false)} />
        </Popover>
      )}
    </>
  )
}

/** A lista do host no formato da descoberta (só o que a lâmpada mostra). */
function hostDiscovery(env: HostEnv | null): SkillsDiscovery | null {
  if (!env) return null
  return {
    locations: [],
    skills: env.skills.map((x) => ({
      name: x.name,
      description: x.description,
      dir: '',
      file: `host:${x.origin}:${x.name}`,
      locationId: x.origin,
      locationLabel: x.origin,
      warnings: []
    }))
  }
}

function PickerBody({
  chat,
  sessionId,
  onClose
}: {
  chat: Chat
  sessionId: string
  onClose: () => void
}): React.JSX.Element {
  // chat que roda em outro dispositivo (1.28.0): as skills que o HOST acha para o chat (o host
  // resolve os nomes no envio); os locais daqui não valem lá
  const { remote, env } = useChatEnv()
  const { disc: localDisc, loading } = useSkillsDiscovery(chat.config.cwd, { enabled: !remote })
  const disc = useMemo(() => (remote ? hostDiscovery(env) : localDisc), [remote, env, localDisc])
  const chosen = useStore(selectPendingSkills(sessionId))
  const setPending = useStore((s) => s.setPendingSkills)
  const openSkills = useStore((s) => s.openSkills)
  const [q, setQ] = useState('')
  const [sel, setSel] = useState(0)
  const all = useMemo(() => activeSkills(disc, skillsConfigOf(chat.config)), [disc, chat.config])
  const list = useMemo(() => filterSkills(all, q), [all, q])
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => input.current?.focus(), [])
  const pick = (name: string): void => {
    if (!chosen.includes(name)) setPending(sessionId, [...chosen, name])
    onClose()
  }
  return (
    <div data-testid="skill-picker" onClick={(e) => e.stopPropagation()}>
      <div className="mb-1 flex h-8 items-center gap-2 rounded-lg bg-hover px-2.5">
        <Search className="size-4 shrink-0 text-subtle" />
        <input
          ref={input}
          value={q}
          placeholder="Buscar skill…"
          aria-label="Buscar skill"
          onChange={(e) => {
            setQ(e.target.value)
            setSel(0)
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              setSel((i) => Math.min(list.length - 1, i + 1))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setSel((i) => Math.max(0, i - 1))
            } else if (e.key === 'Enter') {
              e.preventDefault()
              if (list[sel]) pick(list[sel].name)
            }
          }}
          className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-faint"
        />
        <span className="shrink-0 text-[12px] text-faint tabular-nums">
          {list.length}/{all.length}
        </span>
      </div>
      <div className="max-h-[300px] overflow-y-auto">
        {(loading || remote) && !disc ? (
          <p className="px-2.5 py-2 text-[13px] text-subtle">Carregando…</p>
        ) : !all.length && remote ? (
          <div className="px-2.5 py-2 text-[13px] text-subtle">
            Nenhuma skill ativa neste chat em {remote.hostName}.
          </div>
        ) : !all.length ? (
          <div className="px-2.5 py-2 text-[13px] text-subtle">
            Nenhuma skill ativa neste chat.{' '}
            <button
              type="button"
              onClick={() => {
                onClose()
                openSkills()
              }}
              className="text-accent-strong hover:underline"
            >
              Configurar locais
            </button>
          </div>
        ) : !list.length ? (
          <p className="px-2.5 py-2 text-[13px] text-subtle">Nenhuma skill para “{q}”.</p>
        ) : (
          list.map((s, i) => {
            const already = chosen.includes(s.name)
            return (
              <button
                key={s.file}
                type="button"
                role="option"
                aria-selected={i === sel}
                data-skill={s.name}
                onMouseEnter={() => setSel(i)}
                onClick={() => pick(s.name)}
                className={cn(
                  'flex min-h-8 w-full items-start gap-2.5 rounded-lg px-2.5 py-1.5 text-left',
                  i === sel && 'bg-hover'
                )}
              >
                <Lightbulb className="mt-0.5 size-4 shrink-0 text-subtle" />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-[14px] leading-5 font-medium text-fg">
                      {s.name}
                    </span>
                    {already && <Chip tone="accent">na mensagem</Chip>}
                    <span
                      className="ml-auto max-w-[45%] shrink-0 truncate text-[12px] text-faint"
                      title={s.dir}
                    >
                      {shortLocation(s.locationLabel)}
                    </span>
                  </span>
                  <span className="line-clamp-2 text-[13px] leading-snug text-subtle">
                    {s.description}
                  </span>
                </span>
              </button>
            )
          })
        )}
      </div>
      <p className="px-2.5 pt-1.5 pb-1 text-[12px] leading-snug text-faint">
        O SKILL.md é lido no envio e vai junto com a mensagem.{' '}
        <span className="text-subtle">↑/↓ Enter · Esc fecha</span>
      </p>
    </div>
  )
}

/** Chip "Carregar skill X" acima do campo do composer. */
export function SkillChip({
  name,
  onRemove
}: {
  name: string
  onRemove: () => void
}): React.JSX.Element {
  return (
    <div
      data-testid="skill-chip"
      data-skill={name}
      className="group/chip relative flex h-[52px] max-w-[240px] min-w-0 animate-pop-in items-center gap-2.5 rounded-xl bg-hover py-2 pr-8 pl-2"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent-strong">
        <Lightbulb className="size-4" strokeWidth={1.75} />
      </span>
      <span className="min-w-0 leading-tight">
        <span className="block truncate text-[13px] font-medium text-fg">{name}</span>
        <span className="flex items-center gap-1 text-[12px] text-subtle">
          Carregar skill
          <ApiInfo title={`Skill ${name}`} side="top">
            <p>
              No envio, o SKILL.md desta skill é lido e anexado à mensagem como um part <C>text</C>{' '}
              <C>{'<skill name="…" path="…">…</skill>'}</C>, antes do texto digitado. Se não puder
              ser lido, a mensagem não é enviada (erro legível).
            </p>
          </ApiInfo>
        </span>
      </span>
      <Tip label="Remover skill">
        <button
          type="button"
          onClick={onRemove}
          className="absolute top-1 right-1 flex size-6 items-center justify-center rounded-full text-faint group-hover/chip:text-subtle hover:bg-active hover:text-fg"
          aria-label={`Remover skill ${name}`}
        >
          <X className="size-3.5" />
        </button>
      </Tip>
    </div>
  )
}
