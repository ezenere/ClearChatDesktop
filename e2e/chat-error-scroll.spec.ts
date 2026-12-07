/* eslint-disable @typescript-eslint/no-explicit-any */
// E2E da rolagem com o erro do turno (a barra vermelha) no fim da conversa (app REAL buildado,
// Playwright + `e2e/launch.ts`, userData temporário, provedor OpenAI-compatible FALSO em 127.0.0.1 —
// nenhuma key, nenhum custo). Pedido do usuário (2026-12-07): "Quando ele mostra a barra vermelha
// de erro, ele está rolando o chat sozinho para cima. Tipo, eu rolo para baixo para ver a barra
// vermelha e ele lentamente sobe um pouco". Em cada cenário: rolar para cima e descer até o fim com
// a roda → a tela fica PARADA (scrollTop amostrado por 3 s, nem sobe nem desce mais de 1 px) e a
// barra de erro inteira à vista, acima do composer. Cenários: (1) erro logo depois da mensagem
// (HTTP 400 → erro gravado, `meta.kind: 'error'`, com o espaço reservado do envio); (2) turno longo
// de tools (32 chamadas, passa da página da janela de mensagens) com um subagente em segundo plano
// escrevendo, você lendo lá em cima durante o turno, e a chamada seguinte falha; (3) raciocínio +
// texto e erro NO MEIO do stream (o rascunho vira a barra); (4) Parar no meio com dois subagentes em
// segundo plano. Variáveis só de investigação: PROBE_W/PROBE_H (tamanho da janela), PROBE_NOTCH/
// PROBE_GAP (passo e intervalo da roda).
//
// Uso:
//   unset ELECTRON_RUN_AS_NODE
//   npm run build
//   CLEARCHAT_E2E_DIR=/tmp/algum-dir node e2e/chat-error-scroll.spec.ts
import type { ElectronApplication, Page } from 'playwright'
import { launchElectron } from './launch.ts'
import { createWriteStream, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'

const MODEL = 'fake/agente'
const ROOT = resolve(import.meta.dirname, '..')
const BASE = resolve(process.env.CLEARCHAT_E2E_DIR || join(tmpdir(), 'clearchat-error-scroll-e2e'))
const USER_DATA = join(BASE, 'userdata')
const CWD = join(BASE, 'projeto')
const SHOTS = resolve(process.env.CLEARCHAT_E2E_SHOTS || join(BASE, 'shots'))
/** Resposta longa (passa de uma tela): a conversa rola. */
const LONG = Array.from(
  { length: 40 },
  (_, i) =>
    `Parágrafo ${i + 1} da resposta longa, com texto suficiente para ocupar a linha inteira.`
).join('\n\n')

/** Chamadas de tool do turno longo antes da que falha (passa da página da janela de mensagens). */
const ROUNDS = 32

/** Resultados de tool depois da última mensagem do usuário (as rodadas do turno). */
const toolRounds = (msgs: any[]): number =>
  msgs.slice(msgs.map((m) => m.role).lastIndexOf('user') + 1).filter((m) => m.role === 'tool')
    .length

let server: Server | null = null
let fakeBase = ''
const bodies: any[] = []

async function readBody(req: IncomingMessage): Promise<string> {
  let d = ''
  for await (const c of req) d += c
  return d
}

const textOf = (c: any): string =>
  typeof c === 'string'
    ? c
    : Array.isArray(c)
      ? c.map((p: any) => (p.type === 'text' ? p.text : '')).join('')
      : ''

async function startFake(): Promise<void> {
  server = createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && (req.url ?? '').endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ data: [{ id: MODEL, context_length: 64_000 }] }))
        return
      }
      const body = JSON.parse((await readBody(req)) || '{}')
      bodies.push(body)
      const msgs: any[] = body.messages ?? []
      const user = textOf([...msgs].reverse().find((m) => m.role === 'user')?.content)
      const fail = (): void => {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'pane no provedor falso (de propósito)' } }))
      }
      if (user.startsWith('falhe')) return fail()
      if (user.startsWith('trabalhe') && toolRounds(msgs) >= ROUNDS) return fail()
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const base = { id: `f${bodies.length}`, object: 'chat.completion.chunk', model: body.model }
      const chunk = (o: unknown): boolean => res.write(`data: ${JSON.stringify(o)}\n\n`)
      // subagente em segundo plano: escreve aos poucos por um bom tempo (o cartão dele, acima do
      // erro, muda enquanto você olha o fim)
      if (user.startsWith('subtarefa')) {
        let n = 0
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) return clearInterval(timer)
          n++
          chunk({ ...base, choices: [{ index: 0, delta: { content: `passo ${n}… ` } }] })
        }, 250)
        res.on('close', () => clearInterval(timer))
        return
      }
      // pensa e escreve aos poucos e a conexão devolve um erro no meio do stream (como o "erro
      // desconhecido" da assinatura ChatGPT): o rascunho some e a barra vermelha fica no lugar
      // Parar no meio: o agente delega dois subagentes em segundo plano e segue escrevendo devagar
      // até você parar (como o turno real em que a barra apareceu depois do Parar)
      if (user.startsWith('pare')) {
        if (toolRounds(msgs) === 0) {
          const call = (i: number): any => ({
            index: i,
            id: `call_${bodies.length}_${i}`,
            type: 'function',
            function: {
              name: 'delegate_task',
              arguments: JSON.stringify({ task: `subtarefa ${i + 1}`, background: true })
            }
          })
          chunk({
            ...base,
            choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [call(0), call(1)] } }]
          })
          chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
          res.end('data: [DONE]\n\n')
          return
        }
        let n = 0
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) return clearInterval(timer)
          n++
          chunk({
            ...base,
            choices: [
              { index: 0, delta: { content: `Linha ${n} enquanto espero você parar.\n\n` } }
            ]
          })
        }, 120)
        res.on('close', () => clearInterval(timer))
        return
      }
      if (user.startsWith('pense')) {
        let n = 0
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) return clearInterval(timer)
          n++
          if (n <= 15)
            chunk({
              ...base,
              choices: [{ index: 0, delta: { reasoning: `pensando no passo ${n}. ` } }]
            })
          else if (n <= 40)
            chunk({
              ...base,
              choices: [
                { index: 0, delta: { content: `Linha ${n - 15} da resposta que vai falhar.\n\n` } }
              ]
            })
          else {
            clearInterval(timer)
            chunk({ error: { message: 'erro desconhecido no meio do stream (de propósito)' } })
            res.end()
          }
        }, 80)
        res.on('close', () => clearInterval(timer))
        return
      }
      // turno longo com tools (como um agente trabalhando): delega em segundo plano, depois lê um
      // arquivo várias vezes (cada chamada com um pouco de texto) e a chamada seguinte falha
      if (user.startsWith('trabalhe')) {
        // um agente de verdade leva um tempo em cada chamada (dá para você rolar no meio do turno)
        await sleep(120)
        const after = msgs.slice(msgs.map((m) => m.role).lastIndexOf('user') + 1)
        const k = after.filter((m) => m.role === 'tool').length
        const call =
          k === 0
            ? { name: 'delegate_task', arguments: { task: 'subtarefa lenta', background: true } }
            : { name: 'read_file', arguments: { path: 'nota.txt' } }
        chunk({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                // só a 1ª chamada tem texto: as outras são só a tool (linhas baixas — a última
                // página da janela de mensagens não enche a tela)
                ...(k === 0 ? { content: 'Vou delegar a parte lenta e seguir.' } : {}),
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${bodies.length}`,
                    type: 'function',
                    function: { name: call.name, arguments: JSON.stringify(call.arguments) }
                  }
                ]
              }
            }
          ]
        })
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
        res.end('data: [DONE]\n\n')
        return
      }
      chunk({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: LONG } }] })
      chunk({
        ...base,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 900, completion_tokens: 400, total_tokens: 1300 }
      })
      res.end('data: [DONE]\n\n')
    })()
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  fakeBase = `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`
}

let app: ElectronApplication
let page: Page
const results: { name: string; ok: boolean; info?: string }[] = []
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const shot = (name: string): Promise<Buffer> =>
  page.screenshot({ path: join(SHOTS, `${name}.png`) })

async function step(name: string, fn: () => Promise<string | void>): Promise<void> {
  try {
    const info = await fn()
    results.push({ name, ok: true, info: info || undefined })
    console.log(`✔ ${name}${info ? ` — ${info}` : ''}`)
  } catch (e) {
    results.push({ name, ok: false, info: (e as Error).message })
    console.log(`✖ ${name} — ${(e as Error).message.split('\n').slice(0, 8).join('\n')}`)
    try {
      await shot(`FAIL-${name.replace(/[^\w]+/g, '_').slice(0, 60)}`)
    } catch {
      /* */
    }
  }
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
  ms: number,
  what: string
): Promise<T> {
  const t0 = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timeout esperando: ${what}`)
    await sleep(100)
  }
}

const composer = (): ReturnType<Page['locator']> =>
  page.getByTestId('composer-card').locator('textarea')
const scroller = (): ReturnType<Page['locator']> => page.getByTestId('chat-scroller')

/** Rolagem da conversa e onde está a barra de erro (em relação à área visível acima do composer). */
async function metrics(): Promise<{
  top: number
  max: number
  spacer: number
  errBottom: number
  visibleBottom: number
}> {
  return scroller().evaluate((el: HTMLElement) => {
    const sp = el.querySelector<HTMLElement>('[data-testid="branch-spacer"]')
    const errs = el.querySelectorAll<HTMLElement>('.alert-danger')
    const err = errs[errs.length - 1]
    const card = document.querySelector<HTMLElement>('[data-testid="composer-card"]')
    const r = el.getBoundingClientRect()
    return {
      top: el.scrollTop,
      max: el.scrollHeight - el.clientHeight,
      spacer: sp?.offsetHeight ?? 0,
      errBottom: err ? err.getBoundingClientRect().bottom : -1,
      visibleBottom: card ? card.getBoundingClientRect().top : r.bottom
    }
  })
}

async function main(): Promise<void> {
  rmSync(BASE, { recursive: true, force: true })
  mkdirSync(USER_DATA, { recursive: true })
  mkdirSync(CWD, { recursive: true })
  writeFileSync(join(CWD, 'nota.txt'), 'nota de teste\n')
  mkdirSync(SHOTS, { recursive: true })
  await startFake()

  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  delete env.ELECTRON_RUN_AS_NODE
  delete env.OPENROUTER_API_KEY
  env.CLEARCHAT_USER_DATA = USER_DATA
  // sem login nada vai à rede; mesmo assim, nunca o servidor real
  env.CLEARCHAT_SYNC_URL = 'http://127.0.0.1:9'
  app = await launchElectron({ args: [ROOT], env, timeout: 60_000 })
  const log = createWriteStream(join(BASE, 'main.log'), { flags: 'a' })
  app.process().stdout?.pipe(log)
  app.process().stderr?.pipe(log)
  page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')
  await app.evaluate(
    ({ BrowserWindow, session }, [w, h]) => {
      // microfone/câmera: sempre negados (nada de dispositivo real nos testes)
      session.defaultSession.setPermissionRequestHandler((_wc, _p, cb) => cb(false))
      session.defaultSession.setPermissionCheckHandler(() => false)
      BrowserWindow.getAllWindows()[0].setSize(w, h)
    },
    [Number(process.env.PROBE_W) || 1280, Number(process.env.PROBE_H) || 820]
  )
  await page.waitForFunction(() => !!(window as any).api, null, { timeout: 30_000 })

  let sid = ''
  await step('setup: provedor falso e um chat', async () => {
    const p = await api('providers.create', { name: 'Local', baseUrl: fakeBase, apiKey: 'k' })
    const c = await api('chats.create', {
      title: 'Erro no fim',
      config: {
        providerId: p.id,
        model: MODEL,
        cwd: CWD,
        enabledTools: ['delegate_task', 'read_file']
      }
    })
    sid = c.mainSessionId
    // outro chat, para sair e voltar (a conversa remonta)
    await api('chats.create', {
      title: 'Outro chat',
      config: { providerId: p.id, model: MODEL, cwd: CWD, enabledTools: [] }
    })
    await page.reload()
    await page.waitForLoadState('domcontentloaded')
    await page.getByTestId('chat-item').filter({ hasText: 'Erro no fim' }).click()
    await composer().waitFor()
  })

  await step('resposta longa e depois um turno que falha (barra vermelha no fim)', async () => {
    await composer().fill('escreva bastante')
    await composer().press('Enter')
    await waitFor(
      async () =>
        (await api<any[]>('sessions.messages', sid)).some(
          (m) =>
            m.message.role === 'assistant' && textOf(m.message.content).includes('Parágrafo 40')
        ),
      15_000,
      'resposta longa'
    )
    await sleep(600)
    await composer().fill('falhe agora, por favor')
    await composer().press('Enter')
    await waitFor(
      async () =>
        (await api<any[]>('sessions.messages', sid)).some((m) => m.meta?.kind === 'error'),
      15_000,
      'erro gravado'
    )
    await page.locator('[data-testid="chat-scroller"] .alert-danger').last().waitFor()
    await sleep(800)
    await shot('01-erro-no-fim')
  })

  /** Rola para cima e desce até o fim com a roda; a tela fica parada 3 s com a barra à vista. */
  const stillAtEnd = async (name: string, errAtEnd = true): Promise<string> => {
    const box = await scroller().boundingBox()
    assert.ok(box, 'conversa na tela')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3)
    // você rola para cima (lendo) e depois desce até o fim para ver a barra
    for (let i = 0; i < 4; i++) {
      await page.mouse.wheel(0, -600)
      await sleep(60)
    }
    await sleep(400)
    const notch = Number(process.env.PROBE_NOTCH) || 600
    for (let i = 0; i < Math.ceil(7200 / notch); i++) {
      await page.mouse.wheel(0, notch)
      await sleep(Number(process.env.PROBE_GAP) || 60)
    }
    await sleep(250)
    const start = await metrics()
    const samples: number[] = [start.top]
    for (let i = 0; i < 30; i++) {
      await sleep(100)
      samples.push((await metrics()).top)
    }
    const end = await metrics()
    await shot(`${name}-depois-de-3s`)
    const min = Math.min(...samples)
    const max = Math.max(...samples)
    const info = `scrollTop ${start.top}→${end.top} (mín ${min}, máx ${max}, máx rolável ${end.max}, espaço reservado ${end.spacer}px)`
    const all = samples.map((s) => Math.round(s)).join(',')
    assert.ok(min >= start.top - 1, `a tela subiu sozinha: ${info}; amostras ${all}`)
    assert.ok(max <= start.top + 1, `a tela desceu sozinha: ${info}; amostras ${all}`)
    assert.ok(
      !errAtEnd || (end.errBottom > 0 && end.errBottom <= end.visibleBottom + 1),
      `barra inteira acima do composer (fim ${end.errBottom}px, área visível até ${end.visibleBottom}px)`
    )
    return info
  }

  await step('erro logo depois da mensagem: rolar até o fim — a tela fica parada', () =>
    stillAtEnd('02-erro-simples')
  )

  await step(
    'voltar à conversa (remonta) com o erro no fim: a barra não se mexe sozinha',
    async () => {
      await page.getByTestId('chat-item').filter({ hasText: 'Outro chat' }).click()
      await composer().waitFor()
      await sleep(300)
      // posição da barra (na tela) a cada quadro, desde a montagem da conversa
      await page.evaluate(() => {
        const w = window as any
        w.__tops = []
        const t0 = performance.now()
        const tick = (): void => {
          const errs = document.querySelectorAll<HTMLElement>(
            '[data-testid="chat-scroller"] .alert-danger'
          )
          const e = errs[errs.length - 1]
          if (e) w.__tops.push(Math.round(e.getBoundingClientRect().top * 10) / 10)
          if (performance.now() - t0 < 1500) requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
      })
      await page.getByTestId('chat-item').filter({ hasText: 'Erro no fim' }).click()
      await sleep(1700)
      const tops: number[] = await page.evaluate(() => (window as any).__tops)
      assert.ok(tops.length > 5, `barra montada (${tops.length} quadros)`)
      const moved = Math.max(...tops) - Math.min(...tops)
      assert.ok(
        moved <= 1,
        `a barra se mexeu ${moved}px depois de aparecer: ${tops.slice(0, 20).join(', ')}…`
      )
      return `${tops.length} quadros, parada em ${tops[tops.length - 1]}px`
    }
  )

  await step('turno com tools + subagente em segundo plano que termina em erro', async () => {
    await composer().fill('trabalhe com tools e subagente')
    await composer().press('Enter')
    // no meio do turno você sobe para ler o que já foi feito (solta o acompanhamento do fim)
    await sleep(2000)
    const box = await scroller().boundingBox()
    assert.ok(box, 'conversa na tela')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3)
    for (let i = 0; i < 3; i++) {
      await page.mouse.wheel(0, -500)
      await sleep(80)
    }
    await waitFor(
      async () =>
        (await api<any[]>('sessions.messages', sid)).filter((m) => m.meta?.kind === 'error')
          .length >= 2,
      60_000,
      'segundo erro gravado'
    )
    await sleep(800)
    await shot('03-erro-depois-das-tools')
  })

  await step('com o subagente escrevendo acima: rolar até o fim — a tela fica parada', () =>
    stillAtEnd('04-erro-tools')
  )

  await step(
    'pensa, escreve e falha no meio do stream (o rascunho vira a barra vermelha)',
    async () => {
      await composer().fill('pense e falhe no meio')
      await composer().press('Enter')
      await waitFor(
        async () =>
          (await api<any[]>('sessions.messages', sid)).filter((m) => m.meta?.kind === 'error')
            .length >= 3,
        30_000,
        'terceiro erro gravado'
      )
      await sleep(800)
      await shot('05-erro-no-meio-do-stream')
    }
  )

  await step('erro no meio do stream: rolar até o fim — a tela fica parada', () =>
    stillAtEnd('06-erro-stream')
  )

  await step(
    'Parar no meio (subagentes em segundo plano) e rolar até o fim — a tela fica parada',
    async () => {
      await composer().fill('pare quando eu mandar')
      await composer().press('Enter')
      await page.getByText('Linha 8 enquanto espero').waitFor({ timeout: 15_000 })
      await page.getByTestId('agent-stop-button').click()
      await waitFor(
        async () => !(await api<string[]>('agent.runningSessions')).includes(sid),
        15_000,
        'principal parada'
      )
      await sleep(800)
      await shot('07-depois-de-parar')
      // sem erro no fim desta vez: confere só a tela parada (a barra é a do turno anterior)
      return stillAtEnd('08-parado', false)
    }
  )

  await app.close()
  server?.close()
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} passos ok`)
  process.exit(failed.length ? 1 : 0)
}

main().catch(async (e) => {
  console.error(e)
  try {
    await app?.close()
  } catch {
    /* */
  }
  server?.close()
  process.exit(1)
})
