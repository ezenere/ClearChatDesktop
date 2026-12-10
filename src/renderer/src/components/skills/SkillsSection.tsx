// Seção "Skills" da aba Tools (painel do chat e editor de personas): liga/desliga as skills,
// restringe a um subconjunto (checklist), prompt de apoio e skills nos subagentes. Os LOCAIS
// (pastas) são globais — Configurações → Skills.
import { ArrowUpRight, Lightbulb, TriangleAlert } from 'lucide-react'
import type { SkillInfo, SkillsConfig } from '@shared/skills'
import type { ChatConfig } from '@shared/types'
import { cn } from '../../lib/format'
import {
  DEFAULT_SKILLS_SUPPORT_PROMPT,
  shortLocation,
  skillsConfigOf,
  supportPromptText,
  toggleSkill
} from '../../lib/skills'
import { skillsDetailsSummary, skillsSummary } from '../../lib/configSummary'
import { useConfigFocus } from '../../lib/configFocus'
import { useStore } from '../../store'
import { useChatEnv } from '../../lib/chatEnv'
import { SkillsSendInfo, SkillsSubagentsInfo, SkillsSupportInfo } from '../apiDocs'
import { AutoTextarea, Button, IconButton, Switch } from '../ui/controls'
import { Tip } from '../ui/Tooltip'
import type { CfgProps } from '../panel/editors'
import { CollapsibleSection, RestoreButton, ToggleRow } from '../panel/fields'
import { useSkillsDiscovery } from './hooks'

/** O que a lista de skills mostra (descoberta daqui, ou a lista do host num chat remoto). */
type SkillRow = Pick<
  SkillInfo,
  'name' | 'description' | 'locationId' | 'locationLabel' | 'warnings' | 'dir'
>

export function SkillsSection({
  cfg,
  patch,
  chatScope,
  part
}: CfgProps & {
  chatScope?: boolean
  /** Pedaço mostrado numa página das configurações (sem = tudo). */
  part?: 'main' | 'settings'
}): React.JSX.Element {
  const sc = skillsConfigOf(cfg)
  const set = (next: SkillsConfig): void => patch({ skills: next } as Partial<ChatConfig>)
  const openSkills = useStore((s) => s.openSkills)
  // chat que roda em outro dispositivo (1.28.0): as skills que o HOST acha para o chat (os locais e
  // as pastas daqui não valem lá — sem "Locais" nem "Ver a skill")
  const { remote, env, phone } = useChatEnv()
  const { disc, error } = useSkillsDiscovery(cfg.cwd || null, { enabled: !remote })
  const all: SkillRow[] = remote
    ? (env?.skills ?? []).map((x) => ({
        name: x.name,
        description: x.description,
        locationId: x.origin,
        locationLabel: x.origin,
        warnings: [],
        dir: ''
      }))
    : (disc?.skills ?? [])
  const off = new Set(sc.disabled)
  const activeCount = all.filter((s) => !off.has(s.name)).length
  const support = supportPromptText(sc)
  const supportText = sc.supportPrompt.text ?? DEFAULT_SKILLS_SUPPORT_PROMPT
  const where = chatScope ? 'neste chat' : 'nesta persona'

  return (
    <CollapsibleSection
      id="skills"
      title="Skills"
      section="skills"
      focusIds={['skills-subagentes']}
      summary={skillsSummary(sc, activeCount, all.length)}
      warning={error}
      inherit={['skills']}
      aside={
        <SkillsSendInfo
          enabled={sc.enabled}
          support={support}
          nativeTools={cfg.nativeTools}
          cfg={cfg}
        />
      }
    >
      <div data-testid={chatScope ? 'skills-panel' : 'preset-skills'} className="space-y-3">
        {part !== 'settings' && (
          <>
            <ToggleRow
              label={chatScope ? 'Skills neste chat' : 'Skills nesta persona'}
              help="Prompt de apoio e as tools list_skills, skill_load e skill_read"
              checked={sc.enabled}
              onChange={(enabled) => set({ ...sc, enabled })}
            />

            <div className="space-y-1.5">
              <div className="flex items-center gap-2 px-0.5 text-[13px] text-subtle">
                <span>
                  {all.length ? (
                    <>
                      <span className={cn('tabular-nums', sc.enabled ? 'text-fg' : 'text-subtle')}>
                        {activeCount}/{all.length}
                      </span>{' '}
                      skills ativas {where}
                    </>
                  ) : remote ? (
                    phone ? (
                      `O host deste chat (${remote.hostName}) é um celular: sem skills`
                    ) : env ? (
                      `Nenhuma skill encontrada em ${remote.hostName}`
                    ) : (
                      `As skills de ${remote.hostName} aparecem quando ele responder`
                    )
                  ) : (
                    'Nenhuma skill encontrada nos locais habilitados'
                  )}
                </span>
                {!remote && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="ml-auto"
                    onClick={() => openSkills()}
                  >
                    Locais <ArrowUpRight className="size-3.5" />
                  </Button>
                )}
              </div>
              {error && <p className="px-0.5 text-[13px] text-danger">{error}</p>}
            </div>
          </>
        )}

        {part !== 'main' && (
          <CollapsibleSection
            id="skills-details"
            level="sub"
            title="Ajustes das skills"
            summary={skillsDetailsSummary(sc)}
            focusIds={['skills-subagentes']}
          >
            {all.length > 0 && (
              <div
                data-testid="skills-checklist"
                className="group-card max-h-[300px] overflow-x-hidden overflow-y-auto"
              >
                {all.map((s) => {
                  const on = !off.has(s.name)
                  return (
                    <div
                      key={`${s.locationId}:${s.name}`}
                      data-skill={s.name}
                      className="settings-row min-h-10! flex-row! items-start gap-3 py-2! hover:bg-hover"
                    >
                      <div className="pt-0.5">
                        <Switch
                          size="sm"
                          checked={on}
                          label={`Skill ${s.name}`}
                          onChange={(v) => set(toggleSkill(sc, s.name, v))}
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={cn(
                              'truncate text-[14px] leading-5',
                              on && sc.enabled ? 'text-fg' : 'text-subtle'
                            )}
                          >
                            {s.name}
                          </span>
                          {s.warnings.length > 0 && (
                            <Tip label={s.warnings.join(' · ')}>
                              <TriangleAlert className="size-3.5 shrink-0 text-warning" />
                            </Tip>
                          )}
                          <span
                            className="ml-auto max-w-[45%] shrink-0 truncate text-[12px] text-faint"
                            title={s.dir}
                          >
                            {shortLocation(s.locationLabel)}
                          </span>
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[13px] leading-[18px] text-subtle">
                          {s.description}
                        </p>
                      </div>
                      {!remote && (
                        <IconButton
                          size="xs"
                          label={`Ver a skill ${s.name}`}
                          onClick={() => openSkills(s.name)}
                        >
                          <ArrowUpRight />
                        </IconButton>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            <div className="space-y-2">
              <ToggleRow
                label="Prompt de apoio"
                help="Anexado ao system prompt: diz que há skills e para usar list_skills"
                checked={sc.supportPrompt.enabled}
                onChange={(enabled) =>
                  set({ ...sc, supportPrompt: { ...sc.supportPrompt, enabled } })
                }
                info={<SkillsSupportInfo text={supportText} />}
              />
              {sc.supportPrompt.enabled && (
                <div className="animate-fade-in">
                  <div className="mb-1.5 flex min-h-7 items-center px-0.5 text-[13px] font-medium text-subtle">
                    {sc.supportPrompt.text == null ? 'Texto padrão' : 'Texto personalizado'}
                    {sc.supportPrompt.text != null && (
                      <span className="ml-auto">
                        <RestoreButton
                          onClick={() =>
                            set({ ...sc, supportPrompt: { ...sc.supportPrompt, text: null } })
                          }
                        />
                      </span>
                    )}
                  </div>
                  <AutoTextarea
                    value={supportText}
                    aria-label="Prompt de apoio das skills"
                    onChange={(e) =>
                      set({
                        ...sc,
                        supportPrompt: {
                          ...sc.supportPrompt,
                          text:
                            e.target.value === DEFAULT_SKILLS_SUPPORT_PROMPT ? null : e.target.value
                        }
                      })
                    }
                    minRows={3}
                    maxRows={8}
                    className="field text-[13px] leading-relaxed"
                  />
                </div>
              )}
            </div>

            <div data-section="skills-subagentes">
              <ToggleRow
                label="Skills nos subagentes"
                help="Mesmas tools e prompt de apoio, limitados às skills ativas"
                checked={sc.subagents}
                onChange={(subagents) => set({ ...sc, subagents })}
                info={<SkillsSubagentsInfo />}
              />
            </div>
          </CollapsibleSection>
        )}
      </div>
    </CollapsibleSection>
  )
}

/** Aba Tools → Subagentes: skills liberadas para subagentes? (link para a seção de skills). */
export function SubagentSkillsLine({
  cfg,
  chatScope
}: {
  cfg: ChatConfig
  chatScope?: boolean
}): React.JSX.Element {
  const focusConfig = useConfigFocus()
  const sc = skillsConfigOf(cfg)
  const on = sc.enabled && sc.subagents
  return (
    <div
      data-testid="subagent-skills"
      data-on={on || undefined}
      className="card flex min-h-10 items-center gap-2.5 py-1.5 pr-1.5 pl-3 text-[13px]"
    >
      <Lightbulb className={cn('size-4 shrink-0', on ? 'text-accent-strong' : 'text-faint')} />
      <span className="min-w-0 flex-1 text-muted">
        Skills para subagentes:{' '}
        <span className={on ? 'text-fg' : 'text-subtle'}>
          {sc.subagents ? 'ligadas' : 'desligadas'}
        </span>
        {sc.subagents && !sc.enabled && (
          <span className="text-warning">
            {' '}
            · skills desligadas {chatScope ? 'neste chat' : 'nesta persona'}
          </span>
        )}
      </span>
      {chatScope && (
        <Button size="sm" variant="ghost" onClick={() => focusConfig('skills-subagentes')}>
          Skills <ArrowUpRight className="size-3.5" />
        </Button>
      )}
    </div>
  )
}
