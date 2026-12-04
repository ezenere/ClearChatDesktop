// Configurações → Skills (global), em páginas: as pastas onde o app procura skills (ordem =
// precedência; liga/desliga, adicionar, reescanear) e as skills de projeto › uma pasta (as skills
// dela; abrir, remover da lista) › uma skill (o SKILL.md em modo leitura); e "Skills na nuvem" com o
// sync pronto. Pasta e skill são páginas dinâmicas (id do local, nome da skill).
import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Cloud,
  FolderOpen,
  FolderPlus,
  Lightbulb,
  RefreshCw,
  Trash2,
  TriangleAlert
} from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  DEFAULT_SKILLS_DIR,
  type SkillInfo,
  type SkillLocation,
  type SkillLocationScan
} from '@shared/skills'
import { api, errorMessage } from '../../lib/api'
import { cn } from '../../lib/format'
import { settingsTabShape } from '../../lib/settingsNav'
import { currentChat, useStore } from '../../store'
import { SkillsLocationsInfo } from '../apiDocs'
import { ToggleRow } from '../panel/fields'
import { SettingsPages } from '../SettingsPages'
import { CloudSkillsSection, SkillSyncProvider, SkillSyncToggle } from '../sync/CloudSkills'
import { useSkillSync } from '../sync/skillSync'
import { Button, IconButton, Spinner, Switch } from '../ui/controls'
import { buildPages, usePageNav, type PageNode } from '../ui/pageNodes'
import { PageLinkRow } from '../ui/pages'
import { Tip } from '../ui/Tooltip'
import { useSkillsDiscovery, useSkillsSettings } from './hooks'

/** Configurações → Skills (a árvore inteira dentro do sync, que a nuvem e os "Sincronizar" leem). */
export function SkillsPages(): React.JSX.Element {
  return (
    <SkillSyncProvider>
      <SkillsTree />
    </SkillSyncProvider>
  )
}

const loadingPage = (id: string): PageNode => ({
  id,
  title: '…',
  render: () => <Spinner />
})

/** Caminho longo vira "…/pai/pasta" no título da página (o completo fica no conteúdo). */
function shortPath(p: string): string {
  if (p.length <= 34) return p
  const parts = p.split(/[\\/]/).filter(Boolean)
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : p
}

function locationStatus(scan: SkillLocationScan | undefined): string {
  if (!scan) return 'escaneando…'
  if (!scan.exists) return 'pasta não existe (fica na lista; aparece quando for criada)'
  if (scan.error) return scan.error
  const n = scan.skills.length
  return `${n} skill${n === 1 ? '' : 's'}`
}

function SkillsTree(): React.JSX.Element {
  const { settings, update } = useSkillsSettings()
  const chat = useStore(currentChat)
  const run = useStore((s) => s.run)
  const focus = useStore((s) => s.skillsFocus)
  const setPath = useStore((s) => s.setSettingsPath)
  const sync = useSkillSync()
  const { disc, loading, error, reload } = useSkillsDiscovery(chat?.config.cwd ?? null, {
    counts: true
  })

  // link "ver skill" (painel do chat / card de tool) → página da skill
  useEffect(() => {
    if (!focus || !disc) return
    const all = disc.locations.flatMap((l) => l.skills)
    const hit = disc.skills.find((s) => s.name === focus) ?? all.find((s) => s.name === focus)
    if (hit) setPath([hit.locationId, hit.name])
    useStore.setState({ skillsFocus: null })
  }, [focus, disc, setPath])

  const locs = settings?.locations ?? []
  const setLocs = (locations: SkillLocation[]): Promise<void> => update({ locations })
  const move = (i: number, d: -1 | 1): void => {
    const next = [...locs]
    const j = i + d
    if (j < 0 || j >= next.length) return
    ;[next[i], next[j]] = [next[j], next[i]]
    void setLocs(next)
  }
  const add = async (): Promise<void> => {
    const dir = await run(() => api.skills.pickFolder(), 'Erro ao escolher a pasta')
    if (!dir) return
    if (locs.some((l) => l.path === dir)) {
      useStore.getState().toast('Essa pasta já está na lista.', 'error')
      return
    }
    await setLocs([...locs, { id: `loc-${Date.now().toString(36)}`, path: dir, enabled: true }])
  }
  const scanOf = (id: string): SkillLocationScan | undefined =>
    disc?.locations.find((l) => l.id === id)
  const project = disc?.locations.find((l) => l.kind === 'project')

  const skillPage = (s: SkillInfo): PageNode => ({
    id: s.name,
    title: s.name,
    render: () => <SkillPage key={s.file} skill={s} />
  })
  // pasta da lista, local do app (skills baixadas) ou o projeto do chat aberto
  const folderPage = (id: string): PageNode | null => {
    const loc = locs.find((l) => l.id === id)
    const scan = scanOf(id)
    if (!loc && !scan) return settings && disc ? null : loadingPage(id)
    const isProject = scan?.kind === 'project'
    return {
      id,
      title: shortPath(scan?.label ?? loc?.path ?? id),
      help: isProject
        ? 'Skills de projeto: o .claude/skills do diretório raiz do chat aberto (depois das pastas da lista na precedência).'
        : undefined,
      render: () => (
        <FolderPage
          loc={loc}
          scan={scan}
          onRemove={
            loc &&
            (() => {
              setPath([])
              void setLocs(locs.filter((x) => x.id !== loc.id))
            })
          }
        />
      ),
      child: (name) => {
        const s = scan?.skills.find((x) => x.name === name)
        return s ? skillPage(s) : scan ? null : loadingPage(name)
      }
    }
  }

  const n = sync.cloud.length
  const root = buildPages(settingsTabShape('skills'), {
    '': {
      help: (
        <>
          Formato Agent Skills / Claude Code: uma subpasta por skill, com um{' '}
          <span className="font-mono text-muted">SKILL.md</span>. A ordem das pastas é a precedência
          — com nomes repetidos vence a primeira. Cada chat ou persona liga as skills e escolhe
          quais usar (seção <span className="text-muted">Skills</span> das configurações do chat e
          da persona).
        </>
      ),
      aside: (
        <>
          <SkillsLocationsInfo />
          <Button
            size="sm"
            variant="secondary"
            className="ml-auto"
            loading={loading}
            icon={<RefreshCw className="size-3.5" />}
            onClick={() => reload(true)}
          >
            Reescanear
          </Button>
        </>
      ),
      render: () =>
        settings ? (
          <div data-testid="skills-settings" className="space-y-4">
            {error && <p className="text-[12px] text-danger">{error}</p>}
            <div className="space-y-2.5">
              {locs.length ? (
                <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-elevated/40">
                  {locs.map((l, i) => (
                    <LocationRow
                      key={l.id}
                      index={i}
                      loc={l}
                      scan={scanOf(l.id)}
                      isDefault={l.path === DEFAULT_SKILLS_DIR}
                      first={i === 0}
                      last={i === locs.length - 1}
                      onToggle={(enabled) =>
                        void setLocs(locs.map((x) => (x.id === l.id ? { ...x, enabled } : x)))
                      }
                      onMove={(d) => move(i, d)}
                    />
                  ))}
                </div>
              ) : (
                <p className="rounded-xl border border-dashed border-border px-3 py-3 text-[12.5px] text-subtle">
                  Nenhuma pasta configurada.
                </p>
              )}
              <button
                type="button"
                onClick={() => void add()}
                className="flex h-10 w-full items-center justify-center gap-2 rounded-xl border border-dashed border-border-strong text-[13px] text-subtle transition-colors hover:border-accent/50 hover:bg-accent-soft/30 hover:text-fg"
              >
                <FolderPlus className="size-4" /> Adicionar pasta…
              </button>
              {!locs.some((l) => l.path === DEFAULT_SKILLS_DIR) && (
                <button
                  type="button"
                  onClick={() =>
                    void setLocs([
                      ...locs,
                      { id: 'default', path: DEFAULT_SKILLS_DIR, enabled: true }
                    ])
                  }
                  className="text-[11.5px] text-accent-strong hover:underline"
                >
                  Restaurar a pasta padrão ({DEFAULT_SKILLS_DIR})
                </button>
              )}
            </div>
            <ProjectCard
              on={settings.projectSkills}
              project={settings.projectSkills ? project : undefined}
              onChange={(projectSkills) => void update({ projectSkills })}
            />
          </div>
        ) : (
          <Spinner />
        ),
      child: folderPage
    },
    cloud: sync.ready && {
      icon: Cloud,
      description: 'As skills que você sincroniza, para baixar neste dispositivo',
      summary: n ? `${n} skill${n === 1 ? '' : 's'}` : 'nenhuma',
      help: 'Só são baixadas quando você pede; depois ficam atualizadas.',
      render: () => <CloudSkillsSection />
    }
  })!
  return <SettingsPages root={root} />
}

/** "Incluir .claude/skills do diretório raiz do chat" + a linha que abre as do chat aberto. */
function ProjectCard({
  on,
  project,
  onChange
}: {
  on: boolean
  project: SkillLocationScan | undefined
  onChange: (v: boolean) => void
}): React.JSX.Element {
  const { open } = usePageNav()
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-surface/50">
      <div className="px-3.5 py-3">
        <ToggleRow
          label="Incluir .claude/skills do diretório raiz do chat"
          help="Skills de projeto, resolvidas por chat (depois das pastas acima na precedência)."
          checked={on}
          onChange={onChange}
        />
      </div>
      {project && (
        <div className="border-t border-border/70">
          <PageLinkRow
            node={{
              id: project.id,
              title: 'Skills do chat aberto',
              description: (
                <span className="font-mono" title={project.resolved}>
                  {project.resolved}
                </span>
              ),
              summary: locationStatus(project)
            }}
            onOpen={() => open(project.id)}
          />
        </div>
      )}
    </div>
  )
}

/** Uma pasta da lista: número, caminho, estado; ↑/↓ e liga/desliga; o resto da linha abre a pasta. */
function LocationRow({
  index,
  loc,
  scan,
  isDefault,
  first,
  last,
  onToggle,
  onMove
}: {
  index: number
  loc: SkillLocation
  scan: SkillLocationScan | undefined
  isDefault: boolean
  first: boolean
  last: boolean
  onToggle: (v: boolean) => void
  onMove: (d: -1 | 1) => void
}): React.JSX.Element {
  const { open } = usePageNav()
  return (
    <div
      data-testid="skills-location"
      data-path={loc.path}
      className="group relative flex items-center gap-2.5 px-3 py-2.5 transition-colors hover:bg-hover"
    >
      <span className="w-4 shrink-0 text-center text-[11px] text-faint tabular-nums">
        {index + 1}
      </span>
      <button
        type="button"
        data-testid="skills-location-open"
        onClick={() => open(loc.id)}
        className="min-w-0 flex-1 text-left outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-accent/40 focus-visible:after:ring-inset"
      >
        <span className="flex items-center gap-1.5">
          <span
            className={cn(
              'truncate font-mono text-[12.5px]',
              loc.enabled ? 'text-fg/90' : 'text-subtle'
            )}
            title={scan?.resolved}
          >
            {scan?.label ?? loc.path}
          </span>
          {isDefault && (
            <span className="shrink-0 rounded bg-hover px-1 py-px text-[10px] text-subtle">
              padrão
            </span>
          )}
        </span>
        <span className="block text-[11px] text-subtle">
          {loc.enabled ? locationStatus(scan) : `desligada · ${locationStatus(scan)}`}
        </span>
      </button>
      <span className="relative z-10 flex items-center gap-0.5">
        <IconButton
          label="Subir (mais prioridade)"
          size="xs"
          disabled={first}
          onClick={() => onMove(-1)}
        >
          <ArrowUp />
        </IconButton>
        <IconButton label="Descer" size="xs" disabled={last} onClick={() => onMove(1)}>
          <ArrowDown />
        </IconButton>
      </span>
      <span className="relative z-10 flex">
        <Switch checked={loc.enabled} onChange={onToggle} label={`Pasta ${loc.path}`} size="sm" />
      </span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-faint group-hover:text-muted" />
    </div>
  )
}

/** Página de uma pasta: caminho, estado, Abrir pasta / Remover da lista e as skills dela. */
function FolderPage({
  loc,
  scan,
  onRemove
}: {
  loc: SkillLocation | undefined
  scan: SkillLocationScan | undefined
  onRemove?: () => void
}): React.JSX.Element {
  const run = useStore((s) => s.run)
  const { open } = usePageNav()
  const path = loc?.path ?? scan?.path ?? ''
  return (
    <div data-testid="skills-folder" className="space-y-4">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate font-mono text-[12px] text-muted" title={scan?.resolved ?? path}>
            {scan?.resolved ?? path}
          </p>
          <p className="text-[11.5px] text-subtle">
            {locationStatus(scan)}
            {loc && !loc.enabled && ' · desligada (o modelo não vê estas skills)'}
          </p>
        </div>
        <Button
          size="sm"
          variant="secondary"
          icon={<FolderOpen className="size-3.5" />}
          disabled={!scan?.exists}
          onClick={() => void run(() => api.skills.openFolder(path), 'Erro ao abrir a pasta')}
        >
          Abrir pasta
        </Button>
        {onRemove && (
          <Button
            size="sm"
            variant="ghost"
            className="hover:text-danger"
            icon={<Trash2 className="size-3.5" />}
            onClick={onRemove}
          >
            Remover da lista
          </Button>
        )}
      </div>
      {!scan ? (
        <Spinner />
      ) : !scan.skills.length ? (
        <p className="rounded-xl border border-dashed border-border px-3 py-3 text-[12.5px] text-subtle">
          Nenhuma skill nesta pasta.
        </p>
      ) : (
        <div className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-elevated/40">
          {scan.skills.map((s) => (
            <SkillRow key={s.file} skill={s} onOpen={() => open(s.name)} />
          ))}
        </div>
      )}
    </div>
  )
}

function SkillRow({
  skill: s,
  onOpen
}: {
  skill: SkillInfo
  onOpen: () => void
}): React.JSX.Element {
  return (
    <div
      data-testid="skill-row"
      data-skill={s.name}
      className="group relative flex items-start gap-2.5 px-3 py-2.5 transition-colors hover:bg-hover"
    >
      <Lightbulb
        className={cn(
          'mt-0.5 size-3.5 shrink-0',
          s.error ? 'text-danger/70' : s.shadowedBy ? 'text-faint' : 'text-accent-strong/80'
        )}
      />
      <button
        type="button"
        onClick={onOpen}
        className="min-w-0 flex-1 text-left outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-accent/40 focus-visible:after:ring-inset"
      >
        <span className="flex items-center gap-1.5">
          <span
            className={cn(
              'truncate font-mono text-[12px]',
              s.error || s.shadowedBy ? 'text-subtle' : 'text-fg/90'
            )}
          >
            {s.name}
          </span>
          {s.files != null && !s.error && (
            <span className="shrink-0 text-[10.5px] text-faint tabular-nums">
              {s.files} arquivo{s.files === 1 ? '' : 's'}
            </span>
          )}
          {s.warnings.length > 0 && !s.error && (
            <Tip label={s.warnings.join(' · ')}>
              <TriangleAlert className="relative z-10 size-3 shrink-0 text-warning/70" />
            </Tip>
          )}
          {s.shadowedBy && (
            <span
              data-testid="skill-shadowed"
              className="ml-auto shrink-0 rounded bg-warning/10 px-1.5 py-px text-[10.5px] text-warning/90"
            >
              sobrescrita por {s.shadowedBy}
            </span>
          )}
          {s.error && (
            <span className="ml-auto shrink-0 rounded bg-danger/10 px-1.5 py-px text-[10.5px] text-danger/90">
              inválida
            </span>
          )}
        </span>
        {s.error ? (
          <span
            data-testid="skill-error"
            className="block text-[11.5px] leading-snug text-danger/85"
          >
            {s.error}
          </span>
        ) : (
          <span className="line-clamp-2 text-[11.5px] leading-snug text-subtle">
            {s.description}
          </span>
        )}
      </button>
      {!s.error && !s.shadowedBy && (
        <span className="relative z-10 shrink-0">
          <SkillSyncToggle skill={s} />
        </span>
      )}
      <ChevronRight
        aria-hidden
        className="mt-0.5 size-4 shrink-0 text-faint group-hover:text-muted"
      />
    </div>
  )
}

/** Página de uma skill: estado (inválida / sobrescrita), descrição e o SKILL.md em modo leitura. */
function SkillPage({ skill: s }: { skill: SkillInfo }): React.JSX.Element {
  const [text, setText] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    api.skills
      .read(s.file)
      .then((t) => alive && setText(t))
      .catch((e) => alive && setErr(errorMessage(e)))
    return () => {
      alive = false
    }
  }, [s.file, s.mtime])
  const m = s.meta
  const fields: [string, string][] = m
    ? [
        ...(m.license ? [['license', m.license] as [string, string]] : []),
        ...(m.compatibility ? [['compatibility', m.compatibility] as [string, string]] : []),
        ...(m.allowedTools ? [['allowed-tools', m.allowedTools] as [string, string]] : []),
        ...Object.entries(m.metadata ?? {}).map(
          ([k, v]) => [`metadata.${k}`, v] as [string, string]
        ),
        ...Object.entries(m.other ?? {}).map(([k, v]) => [k, v] as [string, string])
      ]
    : []
  return (
    <div data-testid="skill-preview" className="space-y-3">
      {s.error ? (
        <p className="text-[12.5px] leading-snug text-danger/85">
          Inválida — o modelo não a vê: {s.error}
        </p>
      ) : s.shadowedBy ? (
        <p className="text-[12.5px] leading-snug text-warning/90">
          Sobrescrita por {s.shadowedBy}: uma skill com o mesmo nome numa pasta anterior vence.
        </p>
      ) : (
        <div className="flex items-start gap-3">
          <p className="min-w-0 flex-1 text-[12.5px] leading-snug text-muted">{s.description}</p>
          <SkillSyncToggle skill={s} />
        </div>
      )}
      <div className="overflow-hidden rounded-xl border border-border bg-bg/60">
        <div className="flex items-center gap-2 border-b border-border/70 px-2.5 py-1.5">
          <span
            className="min-w-0 flex-1 truncate font-mono text-[11px] text-subtle"
            title={s.file}
          >
            {s.file}
          </span>
          <span className="text-[10.5px] text-faint">somente leitura</span>
        </div>
        {(fields.length > 0 || s.warnings.length > 0) && (
          <div className="space-y-0.5 border-b border-border/70 px-2.5 py-1.5 text-[11px]">
            {fields.map(([k, v]) => (
              <div key={k} className="flex gap-2">
                <span className="w-28 shrink-0 font-mono text-faint">{k}</span>
                <span className="min-w-0 flex-1 break-words text-muted">{v}</span>
              </div>
            ))}
            {s.warnings.map((w) => (
              <div key={w} className="flex items-center gap-1.5 text-warning/85">
                <TriangleAlert className="size-3 shrink-0" /> {w}
              </div>
            ))}
            {m?.other && (
              <p className="text-faint">Campos desconhecidos são mostrados aqui e ignorados.</p>
            )}
          </div>
        )}
        <pre className="overflow-auto px-2.5 py-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-fg/85">
          {err ? <span className="text-danger">{err}</span> : (text ?? 'carregando…')}
        </pre>
      </div>
    </div>
  )
}
