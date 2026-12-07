/* eslint-disable @typescript-eslint/no-explicit-any */
// E2E na UI real (Playwright + `e2e/launch.ts`, app buildado) dos dois pedidos do usuário de
// 2026-12-07, com provedores OpenAI-compatible FALSOS em 127.0.0.1 (nenhuma key real, nenhum custo):
//   1. Parada manual → a request seguinte leva "[Interrompido manualmente pelo usuário]" ao modelo
//      (@shared/interrupted): parar PENSANDO (botão Parar; antes de qualquer texto → o MARCADOR,
//      protocolo 1.21.0 §4.3.8: `content` = o aviso, `kind: 'interrupt-notice'`, que não vai como
//      mensagem nem aparece na tela), parar NO MEIO DO TEXTO (o parcial), parar com a tool esperando
//      aprovação (resultado cancelado) e ⚡ "Enviar agora" pensando. Confere o corpo de cada request
//      (o aviso uma vez por parada, na mensagem certa, nenhuma mensagem do assistente vazia nem com o
//      aviso), a nota da prévia logo depois de parar e a marca "Interrompida pelo usuário".
//   2. Troca de modelo/provedor no meio do chat → o separador "Agora: <modelo> · <provedor>"
//      (protocolo 1.21.0, `MessageMeta.providerName` — @shared/models → `modelSwitchIds`) antes da
//      1ª resposta do modelo novo, nunca antes da 1ª resposta, sem separador falso entre respostas do
//      mesmo modelo (o provedor falso responde com um id datado, diferente do pedido), dentro da linha
//      da resposta (a âncora da janela de mensagens não muda) e fechando o trecho do trilho.
// userData isolado, sync num endereço morto, microfone negado.
//
// Uso:
//   unset ELECTRON_RUN_AS_NODE
//   npm run build
//   CLEARCHAT_E2E_DIR=/tmp/algum-dir node --import ./e2e/ts-hooks.mjs e2e/interrupt-model-ui.spec.ts
import type { ElectronApplication, Locator, Page } from 'playwright'
import { launchElectron } from './launch.ts'
import { createWriteStream, mkdirSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const ROOT = resolve(import.meta.dirname, '..')
const BASE = resolve(process.env.CLEARCHAT_E2E_DIR || join(tmpdir(), 'clearchat-interrupt-ui'))
const SHOTS = resolve(process.env.CLEARCHAT_SHOTS || join(BASE, 'shots'))
const CWD = join(BASE, 'cwd')
const NOTICE = '[Interrompido manualmente pelo usuário]'
/** O provedor falso responde com o id datado (como os snapshots): nunca é o pedido. */
const RESPONDED: Record<string, string> = {
  'alfa/um': 'alfa/um-2026-12-01',
  'beta/dois': 'beta/dois-2026-11-20'
}

let llm: Server
let llmBase = ''
let app: ElectronApplication
let page: Page
const hits: any[] = []

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const textOf = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => p.text ?? '').join('') : ''
const countNotices = (body: any): number => JSON.stringify(body.messages).split(NOTICE).length - 1

async function readBody(req: IncomingMessage): Promise<string> {
  let d = ''
  for await (const c of req) d += c
  return d
}

// ---------------- provedor falso ----------------
// 1ª palavra da última mensagem do usuário (sem o aviso) decide: `pensa` = só raciocínio, devagar;
// `escreve` = texto em pedaços, devagar; `ferramenta` = chama a shell; o resto = resposta curta.

function sse(res: ServerResponse): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
}

async function startLlm(): Promise<void> {
  llm = createServer((req, res) => {
    void (async () => {
      try {
        const url = req.url ?? ''
        if (req.method === 'GET' && url.endsWith('/models')) {
          const data = url.startsWith('/beta/')
            ? [{ id: 'beta/dois', name: 'Beta Dois', context_length: 64_000 }]
            : [{ id: 'alfa/um', name: 'Alfa Um', context_length: 64_000 }]
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({ data: data.map((m) => ({ ...m, supported_parameters: ['tools'] })) })
          )
          return
        }
        const body = JSON.parse((await readBody(req)) || '{}')
        hits.push(body)
        const msgs: any[] = body.messages ?? []
        const lastUser = [...msgs].reverse().find((m) => m.role === 'user')
        const last = msgs[msgs.length - 1]
        const key =
          textOf(lastUser?.content).replace(NOTICE, '').trim().split(/\s+/)[0]?.toLowerCase() ?? ''
        const model = RESPONDED[body.model] ?? body.model
        let closed = false
        res.on('close', () => (closed = true))
        const chunk = (delta: any, finish?: string): string =>
          `data: ${JSON.stringify({
            id: 'f',
            object: 'chat.completion.chunk',
            model,
            choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }],
            ...(finish ? { usage: { prompt_tokens: 50, completion_tokens: 5 } } : {})
          })}\n\n`
        const end = (finish = 'stop'): void => {
          if (!closed) res.end(chunk({}, finish) + 'data: [DONE]\n\n')
        }
        sse(res)
        if (last?.role === 'tool') {
          res.write(chunk({ role: 'assistant', content: 'FIM da tool' }))
          return end()
        }
        if (key === 'pensa' || key === 'escreve') {
          // devagar até o cliente desistir (Parar / ⚡) — no máximo 40 s
          for (let i = 1; i <= 160 && !closed; i++) {
            res.write(
              chunk(
                key === 'pensa'
                  ? { role: 'assistant', reasoning: `passo ${i}. ` }
                  : { role: 'assistant', content: `parte${i} ` }
              )
            )
            await sleep(250)
          }
          return end()
        }
        if (key === 'ferramenta' || key === 'eco') {
          // `touch` escreve: pede aprovação (listas vazias); `echo` rodaria direto
          const command = key === 'eco' ? 'touch trilho.txt' : 'sleep 40'
          res.write(
            chunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `call_${hits.length}`,
                  type: 'function',
                  function: { name: 'shell', arguments: JSON.stringify({ command }) }
                }
              ]
            })
          )
          return end('tool_calls')
        }
        res.write(chunk({ role: 'assistant', content: `R${hits.length} (${model})` }))
        end()
      } catch (e) {
        console.error('[fake]', e)
        res.destroy()
      }
    })()
  })
  await new Promise<void>((r) => llm.listen(0, '127.0.0.1', r))
  llmBase = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`
}

// ---------------- infra ----------------

async function launch(): Promise<void> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  delete env.ELECTRON_RUN_AS_NODE
  delete env.OPENROUTER_API_KEY
  delete env.ANTHROPIC_API_KEY
  env.CLEARCHAT_USER_DATA = join(BASE, 'user-data')
  env.CLEARCHAT_SYNC_URL = 'http://127.0.0.1:9'
  app = await launchElectron({ args: [ROOT], env, timeout: 60_000 })
  const log = createWriteStream(join(BASE, 'interrupt-main.log'), { flags: 'a' })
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
    await sleep(100)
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

/** O campo de mensagem (com o agente rodando, "Enviar para a fila…"). */
const composer = (): Locator =>
  page
    .locator('textarea[placeholder="Mensagem…"], textarea[placeholder="Enviar para a fila…"]')
    .first()
let sid = ''
let chatId = ''
const messages = (): Promise<any[]> => api<any[]>('sessions.messages', sid)
const session = async (): Promise<any> =>
  (await api<any[]>('sessions.list', chatId)).find((s) => s.id === sid)
const waitIdle = (): Promise<unknown> =>
  waitFor(async () => (await session())?.status === 'idle', 'sessão ociosa')

async function type(text: string): Promise<void> {
  await composer().click()
  await composer().fill(text)
  await composer().press('Enter')
}

/** Manda `text` e espera a request dele chegar ao provedor falso. */
async function sendAndHit(text: string): Promise<any> {
  const n = hits.length
  await type(text)
  return waitFor(
    async () =>
      hits.slice(n).find((b) => {
        const u = [...b.messages].reverse().find((m: any) => m.role === 'user')
        return textOf(u?.content).includes(text)
      }),
    `request de "${text}"`
  )
}

/** Conteúdo (texto) da mensagem do usuário que contém `text` numa request. */
function userText(body: any, text: string): string {
  const m = body.messages.find((x: any) => x.role === 'user' && textOf(x.content).includes(text))
  return textOf(m?.content)
}

/** Nenhuma resposta vazia nem o marcador da interrupção (o texto dele é o aviso) na request. */
function noEmptyAssistant(body: any): void {
  for (const m of body.messages)
    if (m.role === 'assistant') {
      assert(
        (m.tool_calls?.length ?? 0) > 0 || textOf(m.content).trim(),
        `assistente vazio na request: ${JSON.stringify(m).slice(0, 200)}`
      )
      assert(!textOf(m.content).includes(NOTICE), 'o marcador foi como mensagem do assistente')
    }
}

async function main(): Promise<void> {
  rmSync(BASE, { recursive: true, force: true })
  mkdirSync(CWD, { recursive: true })
  await startLlm()
  await launch()

  let alfa = ''
  let beta = ''
  await step('preparo: dois provedores falsos (Alfa, Beta) e o chat no Alfa', async () => {
    alfa = (
      await api('providers.create', {
        name: 'Provedor Alfa',
        kind: 'openai',
        baseUrl: `${llmBase}/alfa/v1`,
        apiKey: 'fake'
      })
    ).id
    beta = (
      await api('providers.create', {
        name: 'Provedor Beta',
        kind: 'openai',
        baseUrl: `${llmBase}/beta/v1`,
        apiKey: 'fake'
      })
    ).id
    await api('settings.set', 'defaultProviderId', alfa)
    await api('settings.set', 'defaultModel', 'alfa/um')
    await api('settings.set', 'defaultCwd', CWD)
    // listas em cache no main (o nome do modelo vai junto na mensagem)
    await api('providers.listModels', alfa)
    await api('providers.listModels', beta)
    const c = await api<any>('chats.create', {
      title: 'Parar e trocar',
      config: { cwd: CWD, providerId: alfa, model: 'alfa/um', enabledTools: ['shell'] }
    })
    chatId = c.id
    sid = c.mainSessionId
    await page.reload()
    await page.waitForFunction(() => !!(window as any).api, null, { timeout: 30_000 })
    await page.getByText('Parar e trocar', { exact: true }).first().click()
    await composer().waitFor({ timeout: 15_000 })
  })

  await step('1ª resposta: sem separador de modelo', async () => {
    await sendAndHit('oi alfa')
    await waitIdle()
    await page
      .getByText(/^R\d+ \(alfa\/um-2026-12-01\)$/)
      .first()
      .waitFor({ timeout: 10_000 })
    assert((await page.getByTestId('model-switch').count()) === 0, 'separador antes da 1ª resposta')
    const a = (await messages()).find((m) => m.message.role === 'assistant')
    assert(a.meta.model === 'alfa/um-2026-12-01', `model ${a.meta.model}`)
    assert(a.meta.modelName === 'Alfa Um', `modelName ${a.meta.modelName}`)
    assert(a.meta.providerName === 'Provedor Alfa', `providerName ${a.meta.providerName}`)
    return `meta: ${a.meta.model} · ${a.meta.modelName} · ${a.meta.providerName}`
  })

  await step(
    'Parar PENSANDO (botão): marcador da interrupção + aviso na próxima request',
    async () => {
      await sendAndHit('pensa bastante')
      await page.getByTestId('agent-stop-button').first().waitFor({ timeout: 5000 })
      await sleep(900) // alguns deltas de raciocínio, nenhum texto
      await page.getByTestId('agent-stop-button').first().click()
      await waitIdle()
      const msgs = await messages()
      const stopped = msgs.at(-1)
      assert(
        stopped.message.role === 'assistant' &&
          stopped.meta.interrupted === true &&
          stopped.meta.kind === 'interrupt-notice',
        `última: ${JSON.stringify(stopped).slice(0, 200)}`
      )
      assert(stopped.message.content === NOTICE, `content: ${stopped.message.content}`)
      assert(/passo 1\./.test(stopped.message.reasoning ?? ''), 'o raciocínio fica')
      await page.getByTestId('interrupted-mark').first().waitFor({ timeout: 5000 })
      // na tela: a marca e o raciocínio, nunca o `content` (o aviso)
      const rowText = await page
        .locator(`[data-row="${stopped.id}"]`)
        .innerText()
        .catch(() => '')
      assert(rowText.includes('Interrompida pelo usuário'), `linha: ${rowText}`)
      assert(!rowText.includes(NOTICE), `o aviso apareceu na tela: ${rowText}`)
      const prev = await api<any>('agent.previewRequest', sid)
      assert(
        (prev.notes ?? []).some((n: string) => n.includes(NOTICE)),
        `nota da prévia: ${JSON.stringify(prev.notes)}`
      )
      await shot('parou-pensando')
      const body = await sendAndHit('depois disso')
      await waitIdle()
      noEmptyAssistant(body)
      assert(countNotices(body) === 1, `avisos: ${countNotices(body)}`)
      assert(
        userText(body, 'depois disso') === `${NOTICE}\n\ndepois disso`,
        `mensagem: ${userText(body, 'depois disso')}`
      )
      return 'marcador gravado (com raciocínio, só a marca na tela); request seguinte com 1 aviso'
    }
  )

  await step(
    'Parar NO MEIO DO TEXTO: o parcial vai como está e o aviso abre a mensagem seguinte',
    async () => {
      await sendAndHit('escreve um texto longo')
      await page
        .getByText(/parte2/)
        .first()
        .waitFor({ timeout: 8000 })
      await page.getByTestId('agent-stop-button').first().click()
      await waitIdle()
      const stopped = (await messages()).at(-1)
      assert(stopped.meta.interrupted === true, 'interrompida')
      assert(/^parte1 parte2/.test(stopped.message.content), `parcial: ${stopped.message.content}`)
      const body = await sendAndHit('seguindo')
      await waitIdle()
      noEmptyAssistant(body)
      const msgs = body.messages
      const i = msgs.findIndex(
        (m: any) => m.role === 'user' && textOf(m.content).includes('seguindo')
      )
      assert(
        msgs[i - 1].role === 'assistant' && /^parte1/.test(textOf(msgs[i - 1].content)),
        'o parcial logo antes'
      )
      assert(textOf(msgs[i].content) === `${NOTICE}\n\nseguindo`, textOf(msgs[i].content))
      assert(
        countNotices(body) === 2,
        `avisos (o da parada anterior continua): ${countNotices(body)}`
      )
      return `parcial "${stopped.message.content.trim()}"`
    }
  )

  await step(
    'Parar com a tool esperando aprovação: resultado cancelado + um aviso só',
    async () => {
      await sendAndHit('ferramenta agora')
      await waitFor(
        async () =>
          ['awaiting_approval', 'running'].includes((await session())?.status) &&
          (await messages()).some((m) => m.message.tool_calls?.length),
        'chamada da shell'
      )
      await sleep(500)
      await page.getByTestId('agent-stop-button').first().click()
      await waitIdle()
      const msgs = await messages()
      const res = msgs.at(-1)
      assert(
        res.message.role === 'tool' && res.meta.kind === 'tool-cancelled',
        `último: ${JSON.stringify(res).slice(0, 200)}`
      )
      assert(!msgs.slice(-3).some((m) => m.meta.kind === 'interrupt-notice'), 'sem marcador extra')
      const body = await sendAndHit('e agora')
      await waitIdle()
      noEmptyAssistant(body)
      assert(textOf(body.messages.at(-1).content) === `${NOTICE}\n\ne agora`, 'aviso na mensagem')
      assert(countNotices(body) === 3, `avisos: ${countNotices(body)}`)
      return `resultado: ${textOf(res.message.content)}`
    }
  )

  await step('⚡ Enviar agora PENSANDO: a forçada leva o aviso', async () => {
    await sendAndHit('pensa de novo')
    await sleep(700)
    // com o agente rodando, Enter põe na fila; o ⚡ do item interrompe e manda já
    await type('urgente mesmo')
    const flash = page.getByRole('button', { name: 'Enviar agora', exact: true }).first()
    await flash.waitFor({ timeout: 5000 })
    await flash.click()
    const body = await waitFor(
      async () =>
        hits.find((b) => textOf(b.messages.at(-1)?.content) === `${NOTICE}\n\nurgente mesmo`),
      'request da forçada com o aviso'
    )
    await waitIdle()
    noEmptyAssistant(body)
    const msgs = await messages()
    const fi = msgs.findIndex((m) => m.meta.kind === 'forced')
    assert(fi > 0, 'mensagem forçada')
    assert(
      msgs[fi - 1].message.role === 'assistant' &&
        msgs[fi - 1].meta.kind === 'interrupt-notice' &&
        msgs[fi - 1].message.content === NOTICE,
      'o marcador antes da forçada'
    )
    assert(countNotices(body) === 4, `avisos: ${countNotices(body)}`)
    await shot('forcada')
    return `${countNotices(body)} avisos na request (um por parada)`
  })

  await step('mesmo modelo, id datado diferente do pedido: nenhum separador até aqui', async () => {
    assert((await page.getByTestId('model-switch').count()) === 0, 'separador falso')
    const answers = (await messages()).filter(
      (m) =>
        m.message.role === 'assistant' && m.message.content && m.meta.kind !== 'interrupt-notice'
    )
    assert(answers.length >= 4, `respostas: ${answers.length}`)
    return `${answers.length} respostas do Alfa, sem separador`
  })

  await step(
    'troca para o Beta no meio do chat: "Agora: Beta Dois · Provedor Beta" antes da resposta dele',
    async () => {
      await api('chats.update', chatId, { config: { providerId: beta, model: 'beta/dois' } })
      await sendAndHit('oi beta')
      await waitIdle()
      const msgs = await messages()
      const b = msgs.at(-1)
      assert(b.meta.providerName === 'Provedor Beta', `providerName ${b.meta.providerName}`)
      const sep = page.getByTestId('model-switch')
      await sep.first().waitFor({ timeout: 5000 })
      assert((await sep.count()) === 1, `separadores: ${await sep.count()}`)
      const label = (await page.getByTestId('model-switch-label').first().innerText()).trim()
      assert(label === 'Agora: Beta Dois · Provedor Beta', `rótulo: ${label}`)
      // dentro da linha da resposta (a âncora da janela de mensagens é a linha)
      const inRow = await page.evaluate(
        (id) =>
          !!document.querySelector(`[data-row="${CSS.escape(id)}"] [data-testid="model-switch"]`),
        b.id
      )
      assert(inRow, 'o separador fica na linha da resposta do Beta')
      // acima da resposta, abaixo da mensagem "oi beta"
      const y = async (l: Locator): Promise<number> => (await l.boundingBox())!.y
      const ySep = await y(sep.first())
      const yUser = await y(page.getByText('oi beta', { exact: true }).last())
      const yAns = await y(page.getByText(/\(beta\/dois-2026-11-20\)/).first())
      assert(yUser < ySep && ySep < yAns, `ordem: user ${yUser}, sep ${ySep}, resposta ${yAns}`)
      await shot('troca-beta')
      return label
    }
  )

  await step(
    'volta ao Alfa: outro separador; mais uma resposta do Alfa não gera outro',
    async () => {
      await api('chats.update', chatId, { config: { providerId: alfa, model: 'alfa/um' } })
      await sendAndHit('oi alfa de novo')
      await waitIdle()
      await sendAndHit('mais uma')
      await waitIdle()
      const sep = page.getByTestId('model-switch')
      await waitFor(async () => (await sep.count()) === 2, 'dois separadores')
      const labels = await page.getByTestId('model-switch-label').allInnerTexts()
      assert(labels[1].trim() === 'Agora: Alfa Um · Provedor Alfa', `rótulo: ${labels[1]}`)
      // o separador não aparece na prévia nem na request (só exibição)
      const prev = await api<any>('agent.previewRequest', sid)
      assert(!JSON.stringify(prev.body).includes('Agora:'), 'separador fora da request')
      assert(!JSON.stringify(prev.body).includes('providerName'), 'providerName fora da request')
      await page.getByTestId('model-switch').first().scrollIntoViewIfNeeded()
      await shot('troca-volta-alfa')
      return labels.map((l) => l.trim()).join(' | ')
    }
  )

  await step(
    'trilho: troca no meio de um turno com tools — o separador fecha o trecho',
    async () => {
      // a shell pede aprovação (listas vazias): troca para o Beta com o card aberto e aprova — a
      // chamada seguinte do MESMO turno vai ao Beta
      await sendAndHit('eco no trilho')
      const ap = await waitFor(
        async () => (await api<any[]>('agent.pendingApprovals')).find((a) => a.sessionId === sid),
        'card de aprovação da shell'
      )
      await api('chats.update', chatId, { config: { providerId: beta, model: 'beta/dois' } })
      await api('agent.approve', ap.id, 'allow')
      await waitIdle()
      const msgs = await messages()
      const call = [...msgs].reverse().find((m) => m.message.tool_calls?.length)
      const fin = msgs.at(-1)
      assert(call.meta.providerName === 'Provedor Alfa', `chamada: ${call.meta.providerName}`)
      assert(fin.meta.providerName === 'Provedor Beta', `final: ${fin.meta.providerName}`)
      await waitFor(
        async () => (await page.getByTestId('model-switch').count()) === 3,
        '3 separadores'
      )
      const r = await page.evaluate(
        ([callId, finId]) => {
          const row = (id: string): Element | null =>
            document.querySelector(`[data-row="${CSS.escape(id)}"]`)
          return {
            sepInFinal: !!row(finId)?.querySelector('[data-testid="model-switch"]'),
            upInFinal: row(finId)?.querySelectorAll('.ri[data-up]').length ?? -1,
            gapAfterCall: row(callId)?.querySelectorAll('[data-testid="call-gap"]').length ?? -1,
            footAfterCall: row(callId)?.querySelectorAll('[data-testid="call-foot"]').length ?? -1
          }
        },
        [call.id, fin.id] as const
      )
      assert(r.sepInFinal, 'separador na linha da resposta do Beta')
      assert(r.upInFinal === 0, `linha atravessando o separador: ${r.upInFinal}`)
      assert(
        r.gapAfterCall === 0 && r.footAfterCall === 1,
        `rodapé da chamada: ${JSON.stringify(r)}`
      )
      await page.getByTestId('model-switch').last().scrollIntoViewIfNeeded()
      await shot('troca-no-meio-do-turno')
      return JSON.stringify(r)
    }
  )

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
