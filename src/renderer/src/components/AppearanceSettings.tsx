// Configurações → Aparência: modo (Sistema/Claro/Escuro), cor do tema (uma volta pela roda de cores
// + Grafite), fundo tingido e estilo dos balões. Salva na hora (setting local `appearance`); o App
// aplica com a troca animada (lib/theme.ts). Ver DESIGN.md → "Temas".
import { ArrowUp, Plus } from 'lucide-react'
import {
  APPEARANCE_MODES,
  BUBBLE_STYLES,
  normalizeAppearance,
  THEME_COLORS,
  type AppearanceSettings as Appearance,
  type ThemeColorId
} from '@shared/appearance'
import { useStore } from '../store'
import { SinglePage } from './SettingsPages'
import { Switch } from './ui/controls'
import { Select } from './ui/Select'
import { SettingsGroup, SettingsRow } from './ui/settingsRows'
import { Tip } from './ui/Tooltip'

export function AppearanceSettings(): React.JSX.Element {
  const a = normalizeAppearance(useStore((s) => s.settings.appearance))
  const setSetting = useStore((s) => s.setSetting)
  const save = (patch: Partial<Appearance>): void =>
    void setSetting('appearance', { ...a, ...patch })

  return (
    <SinglePage tab="appearance">
      <div className="space-y-6" data-testid="appearance-settings">
        <SettingsGroup title="Cores">
          <SettingsRow
            title="Tema"
            description="Cores claras ou escuras. “Sistema” segue o ajuste do seu computador."
            control={
              <Select
                label="Tema"
                value={a.mode}
                options={APPEARANCE_MODES.map((m) => ({ value: m.id, label: m.label }))}
                onChange={(mode) => save({ mode })}
                className="w-[168px]"
              />
            }
          />
          <SettingsRow
            title="Cor do tema"
            description="Destaques, seleção, links e os seus balões."
            align="start"
            control={<ThemeColorPicker value={a.color} onChange={(color) => save({ color })} />}
          />
          <SettingsRow
            title="Fundo tingido"
            description="Fundo, barras e superfícies com um toque da cor do tema."
            control={
              <Switch
                label="Fundo tingido"
                testId="appearance-tinted"
                checked={a.tinted}
                disabled={a.color === 'mono'}
                onChange={(tinted) => save({ tinted })}
              />
            }
          />
          <SettingsRow
            title="Seus balões"
            description="Sólido usa a cor do tema; Suave, um tom dela; Clássico, cinza."
            control={
              <Select
                label="Seus balões"
                value={a.bubbles}
                options={BUBBLE_STYLES.map((b) => ({ value: b.id, label: b.label }))}
                onChange={(bubbles) => save({ bubbles })}
                className="w-[168px]"
              />
            }
          />
        </SettingsGroup>
        <section className="space-y-2">
          <h3 className="px-0.5 text-[15px] leading-[22px] font-semibold text-fg">Prévia</h3>
          <ThemePreview />
        </section>
      </div>
    </SinglePage>
  )
}

function ThemeColorPicker({
  value,
  onChange
}: {
  value: ThemeColorId
  onChange: (id: ThemeColorId) => void
}): React.JSX.Element {
  return (
    <div
      role="radiogroup"
      aria-label="Cor do tema"
      data-testid="theme-colors"
      className="grid grid-cols-6 gap-x-3 gap-y-2.5 p-1"
    >
      {THEME_COLORS.map((c) => (
        <Tip key={c.id} label={c.label}>
          <button
            type="button"
            role="radio"
            aria-checked={value === c.id}
            aria-label={c.label}
            data-color={c.id}
            onClick={() => onChange(c.id)}
            className="theme-swatch no-drag"
            style={
              {
                '--swatch':
                  c.id === 'mono'
                    ? 'linear-gradient(135deg, #f0f0f0 0 50%, #1c1c1e 50% 100%)'
                    : c.hex
              } as React.CSSProperties
            }
          />
        </Tip>
      ))}
    </div>
  )
}

/** Miniatura do app no tema atual (só tokens: acompanha qualquer troca na hora). */
function ThemePreview(): React.JSX.Element {
  return (
    <div aria-hidden className="flex rounded-card bg-frame p-1.5 pt-7" data-testid="theme-preview">
      {/* a barra de chats fica na moldura, como no app; a folha começa à direita, com a curva */}
      <div className="w-[132px] shrink-0 space-y-1 p-1.5 pt-0">
        <div className="mb-2 h-6 rounded-full bg-surface" />
        {['w-[78%]', 'w-[64%]', 'w-[86%]', 'w-[58%]'].map((w, i) => (
          <div
            key={w}
            className={`flex h-7 items-center rounded-lg px-2 ${i === 1 ? 'bg-surface' : ''}`}
          >
            <div className={`h-1.5 rounded-full bg-subtle/60 ${w}`} />
          </div>
        ))}
      </div>
      <div className="flex h-[188px] min-w-0 flex-1 flex-col rounded-[10px] bg-bg p-3">
        <div className="flex justify-end">
          <div className="rounded-bubble bg-bubble px-3 py-1.5 text-[12px] text-on-bubble">
            Resume o relatório?
          </div>
        </div>
        <div className="mt-2 text-[12px] leading-[18px] text-fg">
          Claro. As vendas subiram <span className="text-accent-strong">12%</span> no trimestre.
        </div>
        <div className="mt-auto flex h-9 items-center gap-2 rounded-card border border-border-strong bg-surface px-2">
          <span className="flex size-5 items-center justify-center rounded-full bg-hover text-subtle">
            <Plus className="size-3" />
          </span>
          <span className="flex-1 text-[12px] text-subtle">Mensagem…</span>
          <span className="flex size-5 items-center justify-center rounded-full bg-action text-on-action">
            <ArrowUp className="size-3" />
          </span>
        </div>
      </div>
    </div>
  )
}
