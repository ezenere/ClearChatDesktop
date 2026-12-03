/* eslint-disable @typescript-eslint/no-explicit-any */
// E2E da lista de mensagens na UI real (Playwright + `e2e/launch.ts`, app buildado), com um provedor
// OpenAI-compatible FALSO em 127.0.0.1 (nada de rede/chave real):
//   1. fim da resposta: o texto nunca some da tela entre o rascunho e a mensagem gravada, e a
//      mensagem gravada não refaz a animação de entrada (só ganha o rodapé);
//   2. "pensando" (3 pontos): o espaço fica montado o turno todo (com tool no meio) — os pontos só
//      aparecem/somem por opacidade, o texto não pula;
//   3. janela de mensagens (lib/messageWindow): ao abrir, só as últimas 40 montadas; rolar até o
//      topo monta de 40 em 40 sem mudar o que está na tela, nunca mais de 120 de uma vez (as de baixo
//      saem, "mensagens mais novas ↓"); "ir para o fim" volta para a última página.
//
// Uso:
//   unset ELECTRON_RUN_AS_NODE
//   npm run build
//   CLEARCHAT_E2E_DIR=/tmp/algum-dir node e2e/chat-render-ui.spec.ts
import type { ElectronApplication, Page } from 'playwright'
import { launchElectron } from './launch.ts'
import { createWriteStream, mkdirSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const ROOT = resolve(import.meta.dirname, '..')
const BASE = resolve(process.env.CLEARCHAT_E2E_DIR || join(tmpdir(), 'clearchat-chat-render-ui'))
const SHOTS = resolve(process.env.CLEARCHAT_SHOTS || join(BASE, 'shots'))
const CWD = join(BASE, 'cwd')
const MODEL = 'falso/modelo'
const SEED_TURNS = 110

let llm: Server
let llmBase = ''
let app: ElectronApplication
let page: Page
/** Atraso entre os pedaços (ms) — os turnos de semente vão sem atraso. */
let pause = 120

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const textOf = (c: unknown): string =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c.map((p: any) => (p?.type === 'text' ? p.text : '')).join('')
      : ''

async function readBody(req: IncomingMessage): Promise<string> {
  let s = ''
  for await (const d of req) s += d
  return s
}

async function chatTurn(res: ServerResponse, body: any): Promise<void> {
  const msgs = body.messages ?? []
  const last = msgs.at(-1)
  const lastUser = [...msgs].reverse().find((m: any) => m.role === 'user')
  const id = textOf(lastUser?.content).trim().split(/\s+/)[1] ?? 'x'
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const chunk = (delta: any, finish?: string): string =>
    `data: ${JSON.stringify({ id: 'gen', object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }] })}\n\n`
  const cmd = textOf(lastUser?.content).trim().split(/\s+/)[0]
  // "tool <id>" / "toollongo <id>": primeiro uma chamada de list_dir (depois de uma pausa: os pontos
  // aparecem); depois o texto
  if ((cmd === 'tool' || cmd === 'toollongo') && last?.role === 'user') {
    await sleep(pause * 3)
    res.write(
      chunk({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: `call_${id}`,
            type: 'function',
            function: { name: 'list_dir', arguments: '{"path":"."}' }
          }
        ]
      })
    )
    res.write(chunk({}, 'tool_calls'))
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }
  await sleep(pause * 2)
  // "pensa": raciocínio aberto (várias linhas) antes do texto — ao começar a resposta ele recolhe
  // e o conteúdo ENCOLHE (era aí que a tela era puxada de volta depois de você rolar para cima)
  if (cmd === 'pensa')
    for (let i = 1; i <= 14; i++) {
      await sleep(pause)
      res.write(chunk({ role: 'assistant', reasoning: `Linha ${i} do raciocínio sobre ${id}.\n` }))
    }
  // "longo"/"toollongo"/"pensa": ~50 parágrafos (bem mais que a tela), em pedaços
  const words =
    cmd === 'longo' || cmd === 'toollongo' || cmd === 'pensa'
      ? [
          `inicio${id}`,
          ...Array.from(
            { length: 50 },
            (_, i) => `\n\nParágrafo ${i + 1} da resposta ${id}, com algumas palavras.`
          ),
          `\n\nfim${id}`
        ]
      : [`resposta`, `${id}`, `com`, `vários`, `pedaços`, `fim${id}`]
  for (let i = 0; i < words.length; i++) {
    if (pause) await sleep(pause)
    res.write(chunk({ role: 'assistant', content: `${i ? ' ' : ''}${words[i]}` }))
  }
  res.write(chunk({}, 'stop'))
  res.write(
    `data: ${JSON.stringify({ id: 'gen', choices: [], usage: { prompt_tokens: 10, completion_tokens: 6 } })}\n\n`
  )
  res.write('data: [DONE]\n\n')
  res.end()
}

async function startLlm(): Promise<void> {
  llm = createServer((req, res) => {
    void (async () => {
      try {
        if (req.method === 'GET' && (req.url ?? '').includes('/models')) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ data: [{ id: MODEL, context_length: 100000 }] }))
          return
        }
        if (req.method === 'POST' && (req.url ?? '').endsWith('/chat/completions')) {
          await chatTurn(res, JSON.parse((await readBody(req)) || '{}'))
          return
        }
        res.writeHead(404)
        res.end()
      } catch (e) {
        console.error('[fake]', e)
        res.destroy()
      }
    })()
  })
  await new Promise<void>((r) => llm.listen(0, '127.0.0.1', r))
  llmBase = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`
}

async function launch(): Promise<void> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  delete env.ELECTRON_RUN_AS_NODE
  delete env.OPENROUTER_API_KEY
  delete env.ANTHROPIC_API_KEY
  env.CLEARCHAT_USER_DATA = join(BASE, 'user-data')
  env.CLEARCHAT_SYNC_URL = 'http://127.0.0.1:9'
  app = await launchElectron({ args: [ROOT], env, timeout: 60_000 })
  const log = createWriteStream(join(BASE, 'chat-render-main.log'), { flags: 'a' })
  app.process().stdout?.pipe(log)
  app.process().stderr?.pipe(log)
  page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0]
    w?.setSize(1360, 900)
    w?.setFocusable(false)
    w?.blur()
  })
  await page.waitForFunction(() => !!(window as any).api, null, { timeout: 30_000 })
}

async function api<T = any>(path: string, ...args: unknown[]): Promise<T> {
  return page.evaluate(
    ([p, a]) => {
      const fn = (p as string).split('.').reduce((o: any, k) => o[k], (window as any).api)
      return fn(...(a as unknown[]))
    },
    [path, args] as const
  ) as Promise<T>
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  what: string,
  ms = 20_000
): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout esperando: ${what}`)
    await sleep(60)
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`asserção falhou: ${msg}`)
}

const shots: string[] = []
async function shot(name: string): Promise<void> {
  mkdirSync(SHOTS, { recursive: true })
  const path = join(SHOTS, `${name}.png`)
  await page.screenshot({ path })
  shots.push(path)
}

const results: { name: string; ok: boolean; info?: string }[] = []
async function step(name: string, fn: () => Promise<string | void>): Promise<void> {
  try {
    const info = await fn()
    results.push({ name, ok: true, info: info || undefined })
    console.log(`✔ ${name}${info ? ` — ${info}` : ''}`)
  } catch (e) {
    results.push({ name, ok: false, info: (e as Error).message })
    console.log(`✖ ${name} — ${(e as Error).message.split('\n')[0]}`)
    await shot(`erro-${results.length}`).catch(() => {})
  }
}

const composer = (): ReturnType<Page['locator']> =>
  page.locator('textarea[placeholder="Mensagem…"]')

async function openChat(title: string): Promise<void> {
  await page.getByText(title, { exact: true }).first().click()
  await composer().waitFor({ timeout: 15_000 })
}

async function sessionIdle(chatId: string): Promise<boolean> {
  const c = await api<any>('chats.get', chatId)
  const list = await api<any[]>('sessions.list', chatId)
  const s = list.find((x) => x.id === c.mainSessionId)
  return !!s && !['running', 'awaiting_approval', 'waiting', 'awaiting_retry'].includes(s.status)
}

/** Observador: o marcador some depois de aparecer? os pontos saem do DOM durante o turno? */
async function watchTurn(marker: string): Promise<void> {
  await page.evaluate((m) => {
    const w = window as any
    w.__t = { shown: false, gone: false, dotsMissing: 0, dotsVisible: false, checks: 0 }
    w.__obs?.disconnect()
    if (w.__raf) cancelAnimationFrame(w.__raf)
    const check = (): void => {
      const t = w.__t
      t.checks++
      const sc = document.querySelector('[data-testid="chat-scroller"]')
      const has = !!sc && (sc as HTMLElement).innerText.includes(m)
      if (has) t.shown = true
      else if (t.shown) t.gone = true
      const dots = document.querySelector('[data-testid="thinking-dots"]')
      if (!dots) t.dotsMissing++
      else if (dots.hasAttribute('data-visible')) t.dotsVisible = true
    }
    w.__obs = new MutationObserver(check)
    w.__obs.observe(document.body, { subtree: true, childList: true, characterData: true })
    const frame = (): void => {
      check()
      w.__raf = requestAnimationFrame(frame)
    }
    frame()
  }, marker)
}
const turnStats = (): Promise<any> =>
  page.evaluate(() => {
    const w = window as any
    w.__obs?.disconnect()
    if (w.__raf) cancelAnimationFrame(w.__raf)
    return { ...w.__t }
  })

async function send(chatId: string, text: string): Promise<void> {
  await composer().click()
  await composer().fill(text)
  await composer().press('Enter')
  await sleep(150)
  await waitFor(() => sessionIdle(chatId), `fim do turno "${text}"`)
}

const rowCount = (): Promise<number> =>
  page.evaluate(() => document.querySelectorAll('[data-testid="chat-scroller"] [data-row]').length)

async function main(): Promise<void> {
  rmSync(BASE, { recursive: true, force: true })
  mkdirSync(CWD, { recursive: true })
  await startLlm()
  await launch()

  const chats: Record<string, string> = {}
  await step('preparo: provedor falso e dois chats', async () => {
    const p = await api('providers.create', {
      name: 'Falso',
      kind: 'openai',
      baseUrl: `${llmBase}/v1`,
      apiKey: 'sk-falsa'
    })
    await api('settings.set', 'defaultProviderId', p.id)
    await api('settings.set', 'defaultModel', MODEL)
    await api('settings.set', 'defaultCwd', CWD)
    const mk = async (title: string): Promise<string> =>
      (
        await api<any>('chats.create', {
          title,
          config: { cwd: CWD, providerId: p.id, model: MODEL, enabledTools: ['list_dir'] }
        })
      ).id
    chats.a = await mk('Render A')
    chats.b = await mk('Render B')
    await page.reload()
    await page.waitForFunction(() => !!(window as any).api, null, { timeout: 30_000 })
  })

  await openChat('Render A')
  await step('fim da resposta: o texto nunca some e a mensagem gravada não reanima', async () => {
    await watchTurn('resposta t1')
    await send(chats.a, 'oi t1')
    await page.getByText('fimt1').first().waitFor({ timeout: 5000 })
    await sleep(300)
    const st = await turnStats()
    assert(st.shown, 'a resposta apareceu')
    assert(!st.gone, 'a resposta sumiu da tela por um instante no fim do stream')
    const anim = await page.evaluate(() => {
      const row = [...document.querySelectorAll('[data-row]')].find((r) =>
        (r as HTMLElement).innerText.includes('fimt1')
      )
      return row ? !!row.querySelector('.animate-slide-up') : null
    })
    assert(anim === false, `a resposta gravada entrou com animação (${anim})`)
    const gap = await page.evaluate(() => {
      const sc = document.querySelector('[data-testid="chat-scroller"]') as HTMLElement
      return sc.scrollHeight - sc.scrollTop - sc.clientHeight
    })
    assert(gap < 8, `scroll saiu do fim (${gap}px)`)
    return `checagens: ${st.checks}`
  })

  await step('"pensando": o espaço dos 3 pontos fica o turno todo (com tool no meio)', async () => {
    await watchTurn('resposta t2')
    await send(chats.a, 'tool t2')
    await page.getByText('fimt2').first().waitFor({ timeout: 5000 })
    const st = await turnStats()
    assert(st.dotsMissing === 0, `os pontos saíram do DOM ${st.dotsMissing}x durante o turno`)
    assert(st.dotsVisible, 'os pontos apareceram em algum momento (antes do 1º byte)')
    await shot('pensando-fim')
    return `checagens: ${st.checks}`
  })

  /** Posição do topo da linha da mensagem `text` relativa ao topo da área de rolagem. */
  const rowTopOf = (text: string): Promise<number | null> =>
    page.evaluate((t) => {
      const sc = document.querySelector('[data-testid="chat-scroller"]') as HTMLElement
      const row = [...sc.querySelectorAll<HTMLElement>('[data-row]')].find((r) =>
        r.innerText.includes(t)
      )
      return row ? row.getBoundingClientRect().top - sc.getBoundingClientRect().top : null
    }, text)
  /** Registra o scrollTop a cada quadro até `stopScroll()`. */
  const recordScroll = (): Promise<void> =>
    page.evaluate(() => {
      const w = window as any
      const sc = document.querySelector('[data-testid="chat-scroller"]') as HTMLElement
      w.__tops = [] as number[]
      const f = (): void => {
        w.__tops.push(Math.round(sc.scrollTop))
        w.__sraf = requestAnimationFrame(f)
      }
      f()
    })
  const stopScroll = (): Promise<number[]> =>
    page.evaluate(() => {
      const w = window as any
      cancelAnimationFrame(w.__sraf)
      return w.__tops as number[]
    })

  await step(
    'enviar: a mensagem SOBE até o topo (animação, não salto), mesmo com a tela rolada para cima',
    async () => {
      pause = 40
      await page.evaluate(() => {
        const sc = document.querySelector('[data-testid="chat-scroller"]') as HTMLElement
        // rolagem SUA (a lista só solta o acompanhamento com roda/toque/teclado/barra)
        sc.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true }))
        sc.scrollTop = 0
      })
      await sleep(200)
      await composer().click()
      await composer().fill('longo t3')
      await recordScroll()
      await composer().press('Enter')
      await sleep(600)
      const tops = await stopScroll()
      // quadros com posições intermediárias entre o início e o fim da subida
      const first = tops[0]
      const last = tops[tops.length - 1]
      const between = new Set(
        tops.filter((t) => t > Math.min(first, last) + 2 && t < Math.max(first, last) - 2)
      ).size
      assert(between >= 3, `subida sem animação (${between} posições intermediárias)`)
      await page.getByText('iniciot3').first().waitFor({ timeout: 8000 })
      const top = await rowTopOf('longo t3')
      assert(
        top !== null && top >= 0 && top < 60,
        `a mensagem enviada não foi para o topo (${top})`
      )
      return `topo da mensagem: ${top?.toFixed(0)}px; ${between} posições intermediárias na subida`
    }
  )

  await step(
    'resposta longa só em texto: a tela não se mexe (a mensagem fica no topo)',
    async () => {
      await recordScroll()
      await waitFor(() => sessionIdle(chats.a), 'fim do turno longo')
      await sleep(300)
      const tops = await stopScroll()
      const moved = Math.max(...tops) - Math.min(...tops)
      const changes = tops
        .map((t, i) => (i && t !== tops[i - 1] ? `#${i}:${tops[i - 1]}→${t}` : ''))
        .filter(Boolean)
      assert(
        moved <= 2,
        `a tela andou ${moved}px durante a resposta em texto (${tops.length} quadros; ${changes.join(' ')})`
      )
      const top = await rowTopOf('longo t3')
      assert(top !== null && top < 60, `a mensagem saiu do topo (${top})`)
      const below = await page.evaluate(() => {
        const sc = document.querySelector('[data-testid="chat-scroller"]') as HTMLElement
        return sc.scrollHeight - sc.scrollTop - sc.clientHeight
      })
      assert(below > 200, `a resposta longa devia continuar abaixo da tela (${below}px)`)
      await shot('texto-longo-parado')
      return `variação do scroll: ${moved}px; resposta abaixo da tela: ${below}px`
    }
  )

  await step(
    'tool e depois texto longo: segue a tool e para quando o texto chega ao topo',
    async () => {
      await send(chats.a, 'toollongo t4')
      await sleep(300)
      const pos = await page.evaluate(() => {
        const sc = document.querySelector('[data-testid="chat-scroller"]') as HTMLElement
        const row = [...sc.querySelectorAll<HTMLElement>('[data-row]')].find((r) =>
          r.innerText.includes('iniciot4')
        )
        const tool = [...sc.querySelectorAll<HTMLElement>('[data-row]')].find((r) =>
          r.innerText.includes('Listar pasta')
        )
        const base = sc.getBoundingClientRect().top
        return {
          text: row ? row.getBoundingClientRect().top - base : null,
          tool: tool ? tool.getBoundingClientRect().top - base : null,
          below: sc.scrollHeight - sc.scrollTop - sc.clientHeight
        }
      })
      assert(pos.text !== null, 'o texto da resposta está montado')
      assert(
        Math.abs(pos.text - 20) <= 6,
        `o texto devia parar no topo (~20px), está em ${pos.text}`
      )
      assert(pos.below > 200, `o resto do texto continua abaixo (${pos.below}px)`)
      await shot('tool-texto-topo')
      return `topo do texto: ${pos.text?.toFixed(0)}px; card da tool: ${pos.tool?.toFixed(0)}px`
    }
  )

  await step(
    'depois de enviar, rolar para cima: nada puxa a tela de volta até o fim da resposta',
    async () => {
      pause = 60
      await composer().click()
      await composer().fill('pensa t5')
      await composer().press('Enter')
      await sleep(550) // a subida termina; o raciocínio está chegando
      // você rola 400px para cima (a roda do Playwright não rola nesta janela sem foco: evento de
      // roda + rolagem, como a roda de verdade)
      const moveUp = await page.evaluate(() => {
        const sc = document.querySelector('[data-testid="chat-scroller"]') as HTMLElement
        const from = sc.scrollTop
        sc.dispatchEvent(new WheelEvent('wheel', { deltaY: -400, bubbles: true }))
        sc.scrollTop = from - 400
        return from - sc.scrollTop
      })
      assert(moveUp > 300, `não rolou para cima (${moveUp}px)`)
      await recordScroll()
      await waitFor(() => sessionIdle(chats.a), 'fim do turno t5')
      await sleep(300)
      const tops = await stopScroll()
      const moved = Math.max(...tops) - Math.min(...tops)
      const changes = tops
        .map((t, i) => (i && t !== tops[i - 1] ? `#${i}:${tops[i - 1]}→${t}` : ''))
        .filter(Boolean)
      assert(
        moved <= 2,
        `a tela foi puxada ${moved}px depois de você rolar para cima (${changes.join(' ')})`
      )
      return `variação do scroll durante a resposta: ${moved}px (${tops.length} quadros)`
    }
  )

  await step(
    'rolar para cima e voltar até o fim: o acompanhamento volta (segue a tool, para no texto)',
    async () => {
      pause = 60
      await composer().click()
      await composer().fill('toollongo t6')
      await composer().press('Enter')
      await sleep(450) // a subida termina; a tool ainda não chegou
      const roll = (dy: number): Promise<number> =>
        page.evaluate((d) => {
          const sc = document.querySelector('[data-testid="chat-scroller"]') as HTMLElement
          const from = sc.scrollTop
          sc.dispatchEvent(new WheelEvent('wheel', { deltaY: d, bubbles: true }))
          sc.scrollTop = from + d
          return sc.scrollTop - from
        }, dy)
      const up = await roll(-400)
      assert(up < -300, `não rolou para cima (${up}px)`)
      await sleep(80)
      const down = await roll(400)
      assert(down > 300, `não voltou para baixo (${down}px)`)
      await waitFor(() => sessionIdle(chats.a), 'fim do turno t6')
      await sleep(300)
      const text = await rowTopOf('iniciot6')
      assert(
        text !== null && Math.abs(text - 20) <= 6,
        `de volta ao fim, o texto devia parar no topo (~20px), está em ${text}`
      )
      return `topo do texto: ${text?.toFixed(0)}px`
    }
  )

  await step(`janela: ${SEED_TURNS} turnos → abrir monta só as últimas 40`, async () => {
    pause = 0
    const c = await api<any>('chats.get', chats.b)
    for (let i = 1; i <= SEED_TURNS; i++) {
      await api('agent.send', c.mainSessionId, `s s${i}`)
      await waitFor(() => sessionIdle(chats.b), `semente ${i}`)
    }
    await openChat('Render B')
    await page.getByText(`fims${SEED_TURNS}`).first().waitFor({ timeout: 10_000 })
    await sleep(400)
    const n = await rowCount()
    assert(n === 40, `montadas ao abrir: ${n}`)
    const older = await page.getByTestId('older-messages').innerText()
    assert(/180 mensagens anteriores/.test(older), `aviso: ${older}`)
    return `montadas: ${n}`
  })

  await step('janela: rolar até o topo monta de 40 em 40 sem pular, no máximo 120', async () => {
    const counts: number[] = []
    const drift: number[] = []
    for (let i = 0; i < 12; i++) {
      // a mensagem do topo da tela antes de rolar
      const before = await page.evaluate(() => {
        const sc = document.querySelector('[data-testid="chat-scroller"]') as HTMLElement
        // rolagem SUA (a lista só solta o acompanhamento com roda/toque/teclado/barra)
        sc.dispatchEvent(new WheelEvent('wheel', { deltaY: -1, bubbles: true }))
        sc.scrollTop = 0
        const top = sc.getBoundingClientRect().top
        const row = [...sc.querySelectorAll<HTMLElement>('[data-row]')].find(
          (r) => r.getBoundingClientRect().bottom > top
        )
        return row ? { id: row.dataset.row, y: row.getBoundingClientRect().top - top } : null
      })
      await sleep(350)
      const after = await page.evaluate((id) => {
        const sc = document.querySelector('[data-testid="chat-scroller"]') as HTMLElement
        const row = id ? sc.querySelector<HTMLElement>(`[data-row="${id}"]`) : null
        return row ? row.getBoundingClientRect().top - sc.getBoundingClientRect().top : null
      }, before?.id)
      const n = await rowCount()
      counts.push(n)
      if (before && after !== null && n !== counts.at(-2)) drift.push(Math.abs(after - before.y))
      assert(n <= 120, `montadas: ${n}`)
      if (await page.getByText('s s1', { exact: true }).count()) break
    }
    assert(Math.max(...counts) === 120, `chegou a 120 montadas: ${counts.join(',')}`)
    assert(
      drift.every((d) => d < 4),
      `a mensagem do topo mudou de lugar ao montar mais: ${drift.join(',')}`
    )
    await page.getByText('s s1', { exact: true }).first().waitFor({ timeout: 5000 })
    const newer = await page.getByTestId('newer-messages').innerText()
    assert(/mensagens mais novas/.test(newer), `aviso de baixo: ${newer}`)
    await shot('janela-topo')
    return `montadas por passo: ${counts.join(', ')}; deslocamento máx.: ${Math.max(0, ...drift).toFixed(1)}px`
  })

  await step('janela: "ir para o fim" volta para a última página', async () => {
    await page.getByTestId('scroll-to-bottom').click()
    await page.getByText(`fims${SEED_TURNS}`).first().waitFor({ timeout: 5000 })
    await sleep(400)
    const n = await rowCount()
    assert(n <= 60, `montadas no fim: ${n}`)
    assert(!(await page.getByTestId('newer-messages').count()), 'sem aviso de mais novas no fim')
    const gap = await page.evaluate(() => {
      const sc = document.querySelector('[data-testid="chat-scroller"]') as HTMLElement
      return sc.scrollHeight - sc.scrollTop - sc.clientHeight
    })
    assert(gap < 8, `fora do fim (${gap}px)`)
    return `montadas: ${n}`
  })

  await app.close()
  llm.close()
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passos ok`)
  console.log(`screenshots:\n${shots.join('\n')}`)
  if (results.some((r) => !r.ok)) process.exitCode = 1
}

main().catch(async (e) => {
  console.error(e)
  await app?.close().catch(() => {})
  llm?.close()
  process.exit(1)
})
