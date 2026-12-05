// Configurações → Tempo e mapas (protocolo 1.16.0/1.17.0): o provedor da previsão do tempo (tool
// `weather`: Open-Meteo, o padrão sem chave, ou o Google), o dos lugares próximos (`nearby_places`, no
// celular: OpenStreetMap, o padrão, ou o Google Maps) e a chave do Google Maps Platform (mascarada;
// mostrar a pedido; "Testar" faz UMA chamada). Settings `weatherProvider`, `placesProvider` e
// `googleMapsApiKey` (sincronizados). A chave fica na subpágina "Chave do Google Maps".
import { CircleAlert, CircleCheck, ExternalLink, Eye, EyeOff, KeyRound, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  PLACES_PROVIDER_DEFAULT,
  PLACES_PROVIDER_IDS,
  PLACES_PROVIDER_META,
  WEATHER_PROVIDER_DEFAULT,
  WEATHER_PROVIDER_IDS,
  WEATHER_PROVIDER_META,
  type MapsSettingsState,
  type PlacesProviderId,
  type WeatherProviderId
} from '@shared/mapsSettings'
import { api } from '../../lib/api'
import { cn } from '../../lib/format'
import { useStore } from '../../store'
import { Button, IconButton, Label } from '../ui/controls'
import { Chip } from '../ui/Chip'
import { HelpTip, Tip } from '../ui/Tooltip'
import { SettingsPages } from '../SettingsPages'
import { buildPages } from '../ui/pageNodes'
import { settingsTabShape } from '../../lib/settingsNav'

interface ProviderOption<T extends string> {
  id: T
  label: string
  needsKey: boolean
  description: string
}

/** Lista de provedores (radio): padrão marcado, selo de chave, Google desabilitado sem chave. */
function ProviderChoice<T extends string>({
  ariaLabel,
  testId,
  options,
  value,
  defaultId,
  hasKey,
  onChoose
}: {
  ariaLabel: string
  testId: string
  options: ProviderOption<T>[]
  value: T
  defaultId: T
  hasKey: boolean
  onChoose: (id: T) => void
}): React.JSX.Element {
  // escolha única = linhas do card agrupado com rádio (DESIGN §7; nunca card com borda colorida)
  return (
    <div role="radiogroup" aria-label={ariaLabel} className="group-card">
      {options.map((meta) => {
        const id = meta.id
        const on = value === id
        const can = !meta.needsKey || hasKey
        return (
          <Tip key={id} label={can ? '' : 'Salve a chave em “Chave do Google Maps”, abaixo'}>
            <button
              type="button"
              role="radio"
              aria-checked={on}
              disabled={!can}
              data-testid={`${testId}-${id}`}
              onClick={() => onChoose(id)}
              className="settings-row w-full flex-row! items-center gap-3 text-left outline-none hover:bg-hover focus-visible:bg-hover disabled:cursor-not-allowed disabled:hover:bg-transparent"
            >
              <span
                className={cn('radio-dot', !can && 'opacity-[.42]')}
                data-checked={on || undefined}
              />
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                  <span className={cn('text-[14px] leading-5', can ? 'text-fg' : 'text-subtle')}>
                    {meta.label}
                  </span>
                  {id === defaultId && <Chip>padrão</Chip>}
                  <Chip tone={!meta.needsKey ? 'neutral' : hasKey ? 'success' : 'warning'}>
                    {!meta.needsKey ? 'sem chave' : hasKey ? 'chave salva' : 'requer chave'}
                  </Chip>
                </span>
                <span
                  className="mt-0.5 block truncate text-[13px] leading-[18px] text-subtle"
                  title={meta.description}
                >
                  {meta.description}
                </span>
              </span>
            </button>
          </Tip>
        )
      })}
    </div>
  )
}

/**
 * Configurações → Tempo e mapas em páginas (2026-12-04): na página, o provedor da previsão do tempo e
 * o dos lugares próximos; em "Chave do Google Maps", a chave (mascarada, testar, remover) e o que ela
 * cobre/custa.
 */
export function MapsPages(): React.JSX.Element {
  const run = useStore((s) => s.run)
  const [st, setSt] = useState<MapsSettingsState | null>(null)

  useEffect(() => {
    let alive = true
    void api.maps.getSettings().then((s) => alive && setSt(s))
    return () => {
      alive = false
    }
  }, [])

  const chooseWeather = async (id: WeatherProviderId): Promise<void> => {
    if (!st || st.weatherProvider === id) return
    const prev = st
    setSt({ ...st, weatherProvider: id })
    const r = await run(() => api.maps.setWeatherProvider(id))
    setSt(r ?? prev)
  }
  const choosePlaces = async (id: PlacesProviderId): Promise<void> => {
    if (!st || st.placesProvider === id) return
    const prev = st
    setSt({ ...st, placesProvider: id })
    const r = await run(() => api.maps.setPlacesProvider(id))
    setSt(r ?? prev)
  }

  const mainPage = (
    <div className="space-y-6" data-testid="maps-settings">
      <section>
        <div className="mb-2 flex items-center gap-1.5 px-0.5">
          <h3 className="text-[15px] leading-[22px] font-semibold text-fg">Previsão do tempo</h3>
          <HelpTip label="Previsão do tempo">
            Fonte da tool <strong className="text-fg">weather</strong>. O Google responde agora, até
            10 dias e até 24 horas por vez; o que ele não cobre (dias anteriores, mais de 10 dias) e
            qualquer falha dele (chave, cota, rede) vão ao Open-Meteo naquela chamada, com o motivo
            no resultado.
          </HelpTip>
        </div>
        {!st ? (
          <div className="h-28 animate-pulse rounded-card bg-hover" />
        ) : (
          <ProviderChoice
            ariaLabel="Provedor da previsão do tempo"
            testId="weather-provider"
            options={WEATHER_PROVIDER_IDS.map((id) => WEATHER_PROVIDER_META[id])}
            value={st.weatherProvider}
            defaultId={WEATHER_PROVIDER_DEFAULT}
            hasKey={st.google.hasKey}
            onChoose={(id) => void chooseWeather(id)}
          />
        )}
      </section>

      <section>
        <div className="mb-2 flex items-center gap-1.5 px-0.5">
          <h3 className="text-[15px] leading-[22px] font-semibold text-fg">Lugares próximos</h3>
          <HelpTip label="Lugares próximos">
            Fonte da tool <strong className="text-fg">nearby_places</strong> (roda no celular). O
            Google Maps traz nota, avaliações e um resumo de cada lugar, com o link do Maps para o
            agente citar; o OpenStreetMap traz endereço, horário e telefone, sem notas. Se o Google
            falhar (chave, cota, rede), a busca vai ao OpenStreetMap, com o motivo no resultado.
          </HelpTip>
        </div>
        {st && (
          <ProviderChoice
            ariaLabel="Provedor dos lugares próximos"
            testId="places-provider"
            options={PLACES_PROVIDER_IDS.map((id) => PLACES_PROVIDER_META[id])}
            value={st.placesProvider}
            defaultId={PLACES_PROVIDER_DEFAULT}
            hasKey={st.google.hasKey}
            onChoose={(id) => void choosePlaces(id)}
          />
        )}
      </section>
    </div>
  )

  const root = buildPages(settingsTabShape('maps'), {
    '': { render: () => mainPage },
    google: {
      group: 'Google Maps Platform',
      description: 'Para usar o Google na previsão do tempo e nos lugares próximos',
      summary: !st ? null : st.google.hasKey ? 'configurada' : 'sem chave',
      help: (
        <>
          Uma chave do Google Cloud com o{' '}
          <strong className="text-fg">Maps Experience agent tools</strong>{' '}
          (mapstools.googleapis.com) ativado no projeto e na chave. Cobrança por chamada: 10 mil
          grátis por mês no básico; a previsão usa uma chamada por momento (agora + 1 por dia + 1
          por hora) e cada busca de lugares, uma (até 5 lugares; de 6 a 10 é a faixa Pro). Os termos
          do Google pedem citar a fonte (o resultado traz o link) e um modelo que não treine com os
          dados enviados. A chave sincroniza criptografada com seus aparelhos.
        </>
      ),
      helpWide: true,
      aside: (
        <Tip label="Abrir a documentação">
          <a
            href={WEATHER_PROVIDER_META.google.site}
            target="_blank"
            rel="noreferrer"
            aria-label="Documentação do Maps Experience agent tools"
            className="inline-flex size-7 items-center justify-center rounded-lg text-subtle hover:bg-hover hover:text-fg"
          >
            <ExternalLink className="size-4" />
          </a>
        </Tip>
      ),
      render: () =>
        st ? (
          <div data-testid="maps-google-page">
            <Label>Chave de API</Label>
            <GoogleKeyField state={st} onState={setSt} />
            {!st.google.hasKey && (
              <p className="mt-2 flex items-center gap-1.5 text-[13px] text-warning">
                <KeyRound className="size-3.5 shrink-0" /> Sem a chave, o Google fica travado na
                previsão e nos lugares.
              </p>
            )}
          </div>
        ) : (
          <div className="h-10 animate-pulse rounded-lg bg-hover" />
        )
    }
  })!
  return <SettingsPages root={root} />
}

function GoogleKeyField({
  state,
  onState
}: {
  state: MapsSettingsState
  onState: (s: MapsSettingsState) => void
}): React.JSX.Element {
  const run = useStore((s) => s.run)
  const [value, setValue] = useState('')
  const [show, setShow] = useState(false)
  const [revealed, setRevealed] = useState<string | null>(null)
  const [testing, setTesting] = useState(false)
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null)
  const dirty = value.trim() !== '' && value.trim() !== revealed
  const hasKey = state.google.hasKey

  const saveKey = async (key: string | null): Promise<void> => {
    const r = await run(() => api.maps.setGoogleKey(key))
    if (!r) return
    onState(r)
    setValue('')
    setRevealed(null)
    setShow(false)
    setTest(null)
  }
  const toggleShow = async (): Promise<void> => {
    if (show) {
      setShow(false)
      if (value === revealed) {
        setValue('')
        setRevealed(null)
      }
      return
    }
    if (!value && hasKey) {
      const k = await run(() => api.maps.revealGoogleKey())
      if (k) {
        setValue(k)
        setRevealed(k)
      }
    }
    setShow(true)
  }
  const runTest = async (): Promise<void> => {
    setTesting(true)
    setTest(null)
    const r = await run(() => api.maps.testGoogleKey(dirty ? value : null))
    setTesting(false)
    if (r) setTest(r.ok ? { ok: true, text: r.text } : { ok: false, text: r.error })
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <input
            type={show ? 'text' : 'password'}
            value={value}
            spellCheck={false}
            autoComplete="off"
            aria-label="Chave do Google Maps Platform"
            data-testid="google-maps-key"
            placeholder={
              hasKey ? `${state.google.keyMask} — digite para trocar` : 'Cole a chave (AIza…)'
            }
            onChange={(ev) => setValue(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === 'Enter' && dirty) void saveKey(value)
              if (ev.key === 'Escape' && value) {
                ev.stopPropagation()
                setValue('')
                setRevealed(null)
                setShow(false)
              }
            }}
            className="field h-9 py-0 pr-9 font-mono text-[12.5px] placeholder:font-mono"
          />
          <IconButton
            size="xs"
            label={show ? 'Ocultar chave' : 'Mostrar chave'}
            onClick={() => void toggleShow()}
            disabled={!hasKey && !value}
            className="absolute top-1/2 right-1.5 -translate-y-1/2"
          >
            {show ? <EyeOff /> : <Eye />}
          </IconButton>
        </div>
        {dirty && (
          <Button size="lg" variant="primary" onClick={() => void saveKey(value)}>
            Salvar
          </Button>
        )}
        <Button
          size="lg"
          variant="secondary"
          loading={testing}
          disabled={!hasKey && !dirty}
          onClick={() => void runTest()}
          aria-label="Testar a chave do Google Maps"
        >
          Testar
        </Button>
        {hasKey && !dirty && (
          <IconButton
            size="md"
            label="Remover chave"
            aria-label="Remover a chave do Google Maps"
            onClick={() => void saveKey(null)}
          >
            <X />
          </IconButton>
        )}
      </div>
      {test && (
        <p
          data-testid="google-maps-test"
          className={cn('alert animate-slide-up', test.ok ? 'alert-success' : 'alert-danger')}
        >
          {test.ok ? <CircleCheck /> : <CircleAlert />}
          <span>{test.text}</span>
        </p>
      )}
    </div>
  )
}
