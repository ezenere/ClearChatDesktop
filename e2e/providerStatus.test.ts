/* eslint-disable @typescript-eslint/no-explicit-any */
// Situação de cada provedor no `list_models` (pedido do usuário 2026-12-08: o agente precisa saber,
// ANTES de lançar subagentes, se um provedor está sem crédito ou no limite). Cobre:
//  - a última falha por provedor (`providerStatus.ts`): vale só sem sucesso depois dela e, se for
//    `limit`, só enquanto `resetsAt` está no futuro (sem `resetsAt`: 5 h); guarda em setting local;
//  - o texto da linha por tipo de provedor (assinatura com a cota em cache e "lida há X", API só com
//    a falha, OpenRouter com o saldo/uso) em `providerStatusLine.ts`;
//  - o saldo do OpenRouter (`openrouterInfo.ts`) contra um servidor falso LOCAL — `/key` ok,
//    `/credits` 403 (chave comum), timeout, erro, cache de 2 min, nunca a chave em log — NUNCA a API real;
//  - o `list_models` (`tools/models.ts`): a linha no cabeçalho de cada provedor (vários e um só) e a
//    espera limitada (nunca trava).
// Rodar: npm run test:unit
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  activeFailure,
  createProviderStatus,
  LIMIT_NO_RESET_MS,
  type ProviderRecord
} from '../src/main/providerStatus.ts'
import {
  failureText,
  fmtAge,
  fmtMoment,
  formatProviderStatus,
  providerStatusLine,
  type StatusDeps
} from '../src/main/tools/providerStatusLine.ts'
import {
  createOpenRouterReader,
  parseCredits,
  parseKeyInfo
} from '../src/main/tools/openrouterInfo.ts'
import { listModelsTool, statusWait, type ModelSource } from '../src/main/tools/models.ts'
import type { EngineQuota } from '../src/shared/types.ts'

const TZ = 'America/Sao_Paulo'
/** Horário de São Paulo (UTC-3) em dezembro de 2026 → epoch ms. */
const sp = (day: number, h: number, min = 0): number => Date.UTC(2026, 11, day, h + 3, min)
const NOW = sp(8, 9, 0) // 08/12 09:00

// ---------------- a última falha por provedor ----------------

test('falha: crédito vale até o próximo sucesso; sucesso ANTERIOR à falha não a apaga', () => {
  const f: ProviderRecord = { failure: { kind: 'credit', at: 1000 } }
  assert.equal(activeFailure(f, 5000)?.kind, 'credit')
  assert.equal(activeFailure({ ...f, okAt: 999 }, 5000)?.kind, 'credit', 'sucesso antes da falha')
  assert.equal(activeFailure({ ...f, okAt: 1001 }, 5000), null, 'sucesso depois: some')
  assert.equal(activeFailure({}, 5000), null)
  assert.equal(activeFailure(undefined, 5000), null)
  // crédito não vence com o tempo
  assert.equal(activeFailure(f, 1000 + 400 * 24 * 3_600_000)?.kind, 'credit')
})

test('falha: limite vale enquanto resetsAt está no futuro; vencida some; sem resetsAt, 5 h', () => {
  const lim = (over: object): ProviderRecord => ({ failure: { kind: 'limit', at: 1000, ...over } })
  assert.ok(activeFailure(lim({ resetsAt: 9000 }), 8999))
  assert.equal(activeFailure(lim({ resetsAt: 9000 }), 9000), null, 'no instante: já voltou')
  assert.equal(activeFailure(lim({ resetsAt: 9000 }), 12_000), null)
  assert.ok(activeFailure(lim({}), 1000 + LIMIT_NO_RESET_MS - 1), 'sem hora: vale por 5 h')
  assert.equal(activeFailure(lim({}), 1000 + LIMIT_NO_RESET_MS), null)
  assert.equal(LIMIT_NO_RESET_MS, 5 * 3_600_000)
  // sucesso depois da falha: some mesmo com o resetsAt no futuro
  assert.equal(activeFailure({ ...lim({ resetsAt: 9000 }), okAt: 2000 }, 3000), null)
})

test('store: guarda a falha e o sucesso por provedor; o sucesso depois limpa; vai para o disco', () => {
  let clock = 10_000
  let disk: unknown = null
  const saves: number[] = []
  const storage = {
    load: () => disk,
    save: (all: unknown): void => {
      disk = JSON.parse(JSON.stringify(all))
      saves.push(clock)
    }
  }
  const a = createProviderStatus({ storage, now: () => clock })
  a.noteFailure('p1', { kind: 'credit' }, 'claude-x')
  a.noteFailure('p2', { kind: 'limit', resetsAt: 50_000, window: '5 h' })
  assert.equal(a.active('p1')?.kind, 'credit')
  assert.equal(a.active('p1')?.model, 'claude-x')
  assert.equal(a.active('p2')?.window, '5 h')
  assert.equal(a.active('p3'), null)
  // outro processo (reabrir o app) lê do disco
  const b = createProviderStatus({ storage, now: () => clock })
  assert.equal(b.active('p1')?.kind, 'credit')
  assert.equal(b.active('p2')?.resetsAt, 50_000)
  // sucesso depois da falha: limpa, e vai ao disco na hora
  clock = 20_000
  const before = saves.length
  a.noteOk('p1')
  assert.equal(a.active('p1'), null)
  assert.equal(saves.length, before + 1, 'o sucesso que encerra uma falha grava na hora')
  assert.equal(createProviderStatus({ storage, now: () => clock }).active('p1'), null)
  // sucessos seguidos não regravam a cada passo (no máx. a cada 10 min)
  const n = saves.length
  for (let i = 0; i < 20; i++) {
    clock += 1000
    a.noteOk('p1')
  }
  assert.equal(saves.length, n, 'sem regravar')
  clock += 11 * 60_000
  a.noteOk('p1')
  assert.equal(saves.length, n + 1)
  // limite que já voltou: some sozinho
  clock = 60_000
  assert.equal(a.active('p2'), null)
})

test('store: o disco com lixo é ignorado; prune esquece provedores apagados; falha de disco não lança', () => {
  const garbage = {
    p1: { failure: { kind: 'nada', at: 1 } },
    p2: 7,
    p3: { failure: { kind: 'credit', at: 'ontem' } },
    p4: { failure: { kind: 'credit', at: 5, model: 'm' }, okAt: 'x' },
    p5: { okAt: 9 }
  }
  const st = createProviderStatus({
    storage: { load: () => garbage, save: () => {} },
    now: () => 100
  })
  assert.equal(st.active('p1'), null)
  assert.equal(st.active('p2'), null)
  assert.equal(st.active('p3'), null)
  assert.equal(st.active('p4')?.kind, 'credit')
  assert.equal(st.get('p5')?.okAt, 9)
  const bad = createProviderStatus({
    storage: {
      load: () => {
        throw new Error('disco')
      },
      save: () => {
        throw new Error('disco')
      }
    },
    now: () => 100
  })
  bad.noteFailure('x', { kind: 'credit' }) // não lança
  assert.equal(bad.active('x')?.kind, 'credit', 'a memória segue valendo')
  let saved: any = null
  const pr = createProviderStatus({
    storage: { load: () => garbage, save: (a) => (saved = a) },
    now: () => 100
  })
  pr.prune(new Set(['p4']))
  assert.deepEqual(Object.keys(saved), ['p4'])
})

// ---------------- o texto da linha ----------------

const quota = (over: Partial<EngineQuota> = {}): EngineQuota => ({
  kind: 'claude-code',
  at: NOW - 60_000,
  windows: [
    { id: 'five_hour', label: '5 h', usedPercent: 34, resetsAt: sp(8, 18, 0) },
    { id: 'seven_day', label: 'semana', usedPercent: 64.4, resetsAt: sp(11, 8, 0) }
  ],
  ...over
})
const status = (over: Partial<Parameters<typeof formatProviderStatus>[0]>): string | null =>
  formatProviderStatus({ kind: 'claude-code', now: NOW, timeZone: TZ, ...over })

test('horas: no mesmo dia só HH:MM; outro dia com DD/MM; idade da leitura', () => {
  assert.equal(fmtMoment(sp(8, 18, 0), NOW, TZ), '18:00')
  assert.equal(fmtMoment(sp(8, 3, 9), NOW, TZ), '03:09')
  assert.equal(fmtMoment(sp(7, 23, 5), NOW, TZ), '23:05 de 07/12')
  assert.equal(fmtMoment(sp(9, 3, 9), NOW, TZ), '03:09 de 09/12')
  assert.equal(fmtAge(30_000), '1 min')
  assert.equal(fmtAge(12 * 60_000), '12 min')
  assert.equal(fmtAge(3 * 3_600_000), '3 h')
  assert.equal(fmtAge(5 * 24 * 3_600_000), '5 d')
  assert.equal(
    failureText({ kind: 'credit', at: sp(7, 23, 5) }, NOW, TZ),
    'sem crédito desde 23:05 de 07/12'
  )
  assert.equal(
    failureText({ kind: 'limit', at: sp(8, 6, 0), resetsAt: sp(9, 3, 9), window: '5 h' }, NOW, TZ),
    'limite de 5 h até 03:09 de 09/12'
  )
  assert.equal(
    failureText({ kind: 'limit', at: sp(8, 6, 30) }, NOW, TZ),
    'limite atingido desde 06:30'
  )
})

test('assinatura: janelas da cota com % e a hora de volta; "lida há X" só passando de 5 min', () => {
  assert.equal(
    status({ quota: quota() }),
    '5 h 34% usado (volta 18:00) · semana 64% usado (volta 08:00 de 11/12)'
  )
  assert.equal(
    status({ quota: quota({ at: NOW - 4 * 60_000 }) }),
    '5 h 34% usado (volta 18:00) · semana 64% usado (volta 08:00 de 11/12)',
    '4 min: sem "lida há"'
  )
  assert.equal(
    status({ quota: quota({ at: NOW - 12 * 60_000 }) }),
    '5 h 34% usado (volta 18:00) · semana 64% usado (volta 08:00 de 11/12) · lida há 12 min'
  )
  // janela esgotada; janela que já renovou depois da leitura (o % lido não vale mais)
  assert.match(
    status({
      quota: quota({
        windows: [
          { id: 'five_hour', label: '5 h', usedPercent: 100, resetsAt: sp(8, 14, 0) },
          { id: 'seven_day', label: 'semana', usedPercent: 80, resetsAt: sp(8, 8, 0) }
        ]
      })
    })!,
    /^5 h esgotada \(volta 14:00\) · semana renovada$/
  )
  // janela sem hora de volta
  assert.equal(
    status({ quota: quota({ windows: [{ id: 'd', label: 'dia', usedPercent: 10 }] }) }),
    'dia 10% usado'
  )
  // ChatGPT e Antigravity: a mesma regra
  assert.match(status({ kind: 'chatgpt', quota: quota({ kind: 'chatgpt' }) })!, /^5 h 34% usado/)
  assert.match(status({ kind: 'antigravity', quota: quota({ kind: 'antigravity' }) })!, /^5 h 34%/)
  // sem leitura nenhuma
  assert.equal(status({ quota: null }), 'cota indisponível')
  assert.equal(status({}), 'cota indisponível')
  assert.equal(status({ quota: quota({ windows: [] }) }), 'cota indisponível')
})

test('assinatura: a última falha vem na frente, só enquanto vale', () => {
  const lim = {
    failure: { kind: 'limit' as const, at: sp(8, 6, 0), resetsAt: sp(8, 14, 3), window: '5 h' }
  }
  assert.equal(
    status({ record: lim, quota: quota() }),
    'limite de 5 h até 14:03 · 5 h 34% usado (volta 18:00) · semana 64% usado (volta 08:00 de 11/12)'
  )
  // sem cota, mas com a falha: só a falha
  assert.equal(status({ record: lim, quota: null }), 'limite de 5 h até 14:03')
  // vencida (a janela voltou): some
  assert.equal(
    status({ record: lim, now: sp(8, 14, 4), quota: quota({ at: sp(8, 14, 0) }) }),
    '5 h 34% usado (volta 18:00) · semana 64% usado (volta 08:00 de 11/12)'
  )
  // sucesso depois da falha: some
  assert.equal(status({ record: { ...lim, okAt: sp(8, 7, 0) }, quota: null }), 'cota indisponível')
})

test('API (Anthropic, OpenAI, local…): só a última falha; sem falha, nada a dizer', () => {
  const cred = { failure: { kind: 'credit' as const, at: sp(7, 23, 5) } }
  for (const kind of ['anthropic', 'openai', 'custom'])
    assert.equal(status({ kind, record: cred }), 'sem crédito desde 23:05 de 07/12', kind)
  assert.equal(status({ kind: 'anthropic' }), null)
  assert.equal(status({ kind: 'anthropic', record: { okAt: NOW } }), null)
  assert.equal(
    status({ kind: 'anthropic', record: { ...cred, okAt: sp(8, 8, 0) } }),
    null,
    'sucesso depois: some'
  )
  // a cota de assinatura nunca vaza para um provedor de API
  assert.equal(status({ kind: 'anthropic', quota: quota() }), null)
})

test('OpenRouter: falha + saldo/uso só do que a API devolveu', () => {
  const full = {
    credits: { total: 100.5, used: 25.75 },
    keyLimit: 100,
    keyRemaining: 74.5,
    keyReset: 'monthly',
    usage: 25.5,
    usageDaily: 0.45,
    usageWeekly: 2.1,
    usageMonthly: 25.5,
    freeRequests: { limit: 50, remaining: 38 }
  }
  assert.equal(
    status({ kind: 'openrouter', openrouter: full }),
    'saldo $74.75 de $100.50 comprados · chave: restam $74.50 de $100.00/mês · uso hoje $0.45, semana $2.10, mês $25.50 · grátis hoje: restam 38 de 50'
  )
  // chave comum: /credits deu 403 → só o que veio do /key
  assert.equal(
    status({
      kind: 'openrouter',
      openrouter: { usage: 12.3, usageDaily: 1, usageWeekly: 5, usageMonthly: 12.3 }
    }),
    'uso hoje $1.00, semana $5.00, mês $12.30'
  )
  assert.equal(status({ kind: 'openrouter', openrouter: { usage: 3 } }), 'uso total $3.00')
  // saldo zerado e limite da chave esgotado
  assert.equal(
    status({
      kind: 'openrouter',
      openrouter: {
        credits: { total: 10, used: 10 },
        keyLimit: 5,
        keyRemaining: 0,
        keyReset: 'daily'
      }
    }),
    'sem crédito (saldo $0.00 de $10.00 comprados) · chave: limite de $5.00/dia esgotado'
  )
  // com falha de crédito registrada
  assert.equal(
    status({
      kind: 'openrouter',
      record: { failure: { kind: 'credit', at: sp(8, 8, 15) } },
      openrouter: { usageDaily: 0.5 }
    }),
    'sem crédito desde 08:15 · uso hoje $0.50'
  )
  // a API não respondeu: só a falha (ou nada)
  assert.equal(status({ kind: 'openrouter', openrouter: null }), null)
  assert.equal(
    status({ kind: 'openrouter', record: { failure: { kind: 'credit', at: sp(8, 8, 15) } } }),
    'sem crédito desde 08:15'
  )
})

// ---------------- reunir os dados (e nunca travar) ----------------

const deps = (over: Partial<StatusDeps> = {}): StatusDeps => ({
  now: () => NOW,
  timeZone: TZ,
  record: () => undefined,
  peekQuota: () => null,
  readQuota: async () => null,
  openrouter: async () => null,
  readTimeoutMs: 80,
  ...over
})
const cc = { id: 'p', name: 'Claude Code', kind: 'claude-code' }

test('linha: cota recente em cache não pede leitura; velha (> 5 min) pede uma nova', async () => {
  let reads = 0
  const fresh = quota({ at: NOW - 60_000 })
  const line1 = await providerStatusLine(
    cc,
    deps({
      peekQuota: () => fresh,
      readQuota: async () => {
        reads++
        return null
      }
    })
  )
  assert.equal(reads, 0)
  assert.match(line1!, /^5 h 34% usado/)
  // velha: pede; a nova (de agora) vence
  const newer = quota({ at: NOW - 1000, windows: [{ id: 'f', label: '5 h', usedPercent: 50 }] })
  const line2 = await providerStatusLine(
    cc,
    deps({
      peekQuota: () => quota({ at: NOW - 20 * 60_000 }),
      readQuota: async () => {
        reads++
        return newer
      }
    })
  )
  assert.equal(reads, 1)
  assert.equal(line2, '5 h 50% usado')
  // nunca leu: pede
  const line3 = await providerStatusLine(cc, deps({ readQuota: async () => newer }))
  assert.equal(line3, '5 h 50% usado')
})

test('linha: a leitura que trava não trava o list_models — vale a cota guardada, com "lida há X"', async () => {
  const t0 = Date.now()
  const line = await providerStatusLine(
    cc,
    deps({
      peekQuota: () => quota({ at: NOW - 20 * 60_000 }),
      readQuota: () => new Promise(() => {}) // nunca responde
    })
  )
  assert.ok(Date.now() - t0 < 1000, `esperou ${Date.now() - t0} ms`)
  assert.match(line!, /lida há 20 min$/)
  // leitura que falha: o mesmo
  const line2 = await providerStatusLine(
    cc,
    deps({
      peekQuota: () => quota({ at: NOW - 20 * 60_000 }),
      readQuota: () => Promise.reject(new Error('CLI caiu'))
    })
  )
  assert.match(line2!, /lida há 20 min$/)
  // sem nada guardado e sem leitura: indisponível
  assert.equal(
    await providerStatusLine(cc, deps({ readQuota: () => new Promise(() => {}) })),
    'cota indisponível'
  )
})

test('linha: dado que lança não derruba — vira "nada a dizer"', async () => {
  const line = await providerStatusLine(
    { id: 'a', name: 'Anthropic', kind: 'anthropic' },
    deps({
      record: () => {
        throw new Error('banco')
      }
    })
  )
  assert.equal(line, null)
  // OpenRouter lento: a linha sai sem o saldo, no tempo
  const t0 = Date.now()
  const or = await providerStatusLine(
    { id: 'o', name: 'OpenRouter', kind: 'openrouter' },
    deps({
      record: () => ({ failure: { kind: 'credit', at: sp(8, 8, 0) } }),
      openrouter: () => new Promise(() => {})
    })
  )
  assert.ok(Date.now() - t0 < 1000)
  assert.equal(or, 'sem crédito desde 08:00')
})

// ---------------- OpenRouter: servidor falso ----------------

let hits: { url: string; auth?: string }[] = []
let mode: 'ok' | 'forbidden' | 'hang' | 'error' | 'badjson' = 'ok'
let srv: Server | null = null
let apiBase = ''
async function startServer(): Promise<void> {
  if (srv) return
  srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    hits.push({ url: req.url ?? '', auth: req.headers.authorization })
    const json = (code: number, body: unknown): void => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(typeof body === 'string' ? body : JSON.stringify(body))
    }
    if (mode === 'hang') return // nunca responde
    if (mode === 'error') return json(500, { error: { message: 'boom' } })
    if (mode === 'badjson') return json(200, 'não é json')
    if (req.url === '/api/v1/key')
      return json(200, {
        data: {
          label: 'sk-or-v1-abc...xyz',
          limit: 100,
          limit_remaining: 74.5,
          limit_reset: 'monthly',
          usage: 25.5,
          usage_daily: 0.45,
          usage_weekly: 2.1,
          usage_monthly: 25.5,
          is_management_key: false,
          free_model_daily_requests: { limit: 50, remaining: 38, used: 12 }
        }
      })
    if (req.url === '/api/v1/credits')
      return mode === 'forbidden'
        ? json(403, {
            error: { code: 403, message: 'Only management keys can perform this operation' }
          })
        : json(200, { data: { total_credits: 100.5, total_usage: 25.75 } })
    json(404, {})
  })
  await new Promise<void>((r) => srv!.listen(0, '127.0.0.1', r))
  apiBase = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/v1`
}
after(() => {
  srv?.closeAllConnections()
  srv?.close()
})
const KEY = 'sk-or-v1-SEGREDO-que-nunca-pode-vazar'
const H = { Authorization: `Bearer ${KEY}` }

test('OpenRouter: /key ok + /credits 403 (chave comum) → mostra o /key e simplesmente não mostra o saldo', async () => {
  await startServer()
  hits = []
  mode = 'forbidden'
  const read = createOpenRouterReader({ timeoutMs: 1000 })
  const info = await read(apiBase, H)
  assert.ok(info)
  assert.equal(info.keyLimit, 100)
  assert.equal(info.keyRemaining, 74.5)
  assert.equal(info.keyReset, 'monthly')
  assert.equal(info.usageDaily, 0.45)
  assert.equal(info.usageWeekly, 2.1)
  assert.equal(info.usageMonthly, 25.5)
  assert.deepEqual(info.freeRequests, { limit: 50, remaining: 38 })
  assert.equal(info.credits, undefined, '403: sem saldo da conta')
  assert.deepEqual(hits.map((h) => h.url).sort(), ['/api/v1/credits', '/api/v1/key'])
  assert.ok(
    hits.every((h) => h.auth === `Bearer ${KEY}`),
    'a chave do provedor vai no cabeçalho'
  )
})

test('OpenRouter: com management key o /credits traz o saldo', async () => {
  await startServer()
  mode = 'ok'
  const info = await createOpenRouterReader({ timeoutMs: 1000 })(apiBase, H)
  assert.deepEqual(info?.credits, { total: 100.5, used: 25.75 })
  assert.equal(info?.keyRemaining, 74.5)
})

test('OpenRouter: cache de 2 min (também da falha) e o 403 do /credits não é repetido a cada leitura', async () => {
  await startServer()
  hits = []
  mode = 'forbidden'
  let clock = 1_000_000
  const read = createOpenRouterReader({ timeoutMs: 1000, now: () => clock })
  await read(apiBase, H)
  assert.equal(hits.length, 2)
  clock += 60_000
  await read(apiBase, H)
  assert.equal(hits.length, 2, 'dentro de 2 min: do cache, nenhum pedido')
  clock += 61_000 // passou de 2 min
  await read(apiBase, H)
  assert.equal(hits.length, 3, 'só o /key de novo: o /credits 403 é lembrado por 1 h')
  assert.equal(hits[2].url, '/api/v1/key')
  clock += 3_600_000
  clock += 1000
  await read(apiBase, H)
  assert.equal(hits.length, 5, 'depois de 1 h tenta o /credits outra vez')
  // chave diferente = cache diferente
  await read(apiBase, { Authorization: 'Bearer outra' })
  assert.equal(hits.length, 7)
  // barra no fim da base não muda nada
  await read(`${apiBase}/`, H)
  assert.equal(hits.length, 7)
})

test('OpenRouter: servidor que não responde = timeout (≤ ~timeoutMs) e a linha omite o saldo', async () => {
  await startServer()
  mode = 'hang'
  const t0 = Date.now()
  const info = await createOpenRouterReader({ timeoutMs: 150 })(apiBase, H)
  const took = Date.now() - t0
  assert.equal(info, null)
  assert.ok(took >= 100 && took < 1500, `levou ${took} ms`)
  // falha cacheada: a 2ª leitura (no TTL) não espera de novo
  const clock = 0
  const read = createOpenRouterReader({ timeoutMs: 100, now: () => clock })
  await read(apiBase, H)
  const t1 = Date.now()
  assert.equal(await read(apiBase, H), null)
  assert.ok(Date.now() - t1 < 50, 'falha em cache')
})

test('OpenRouter: erro 500, corpo que não é JSON e rede fora = null, sem lançar', async () => {
  await startServer()
  for (const m of ['error', 'badjson'] as const) {
    mode = m
    assert.equal(await createOpenRouterReader({ timeoutMs: 500 })(apiBase, H), null, m)
  }
  assert.equal(
    await createOpenRouterReader({ timeoutMs: 500 })('http://127.0.0.1:1/api/v1', H),
    null,
    'conexão recusada'
  )
})

test('OpenRouter: a chave nunca vai para o log nem para o resultado', async () => {
  await startServer()
  mode = 'forbidden'
  const lines: string[] = []
  const orig = { log: console.log, warn: console.warn, error: console.error, info: console.info }
  for (const k of ['log', 'warn', 'error', 'info'] as const)
    console[k] = (...a: unknown[]): void => void lines.push(a.map(String).join(' '))
  let info: unknown
  try {
    info = await createOpenRouterReader({ timeoutMs: 500 })(apiBase, H)
    mode = 'error'
    await createOpenRouterReader({ timeoutMs: 500 })(apiBase, { Authorization: `Bearer ${KEY}x` })
  } finally {
    Object.assign(console, orig)
  }
  assert.ok(!lines.join('\n').includes('SEGREDO'), lines.join('\n'))
  assert.ok(!JSON.stringify(info).includes('SEGREDO'))
  assert.ok(!JSON.stringify(info).includes('sk-or-v1'), 'nem o rótulo mascarado da chave')
})

test('OpenRouter: parse tolera campos ausentes/de outro tipo', () => {
  assert.equal(parseKeyInfo(null), null)
  assert.equal(parseKeyInfo({}), null)
  assert.equal(parseKeyInfo({ data: {} }), null)
  assert.deepEqual(parseKeyInfo({ data: { limit: null, usage: 3, usage_daily: 'x' } }), {
    usage: 3
  })
  assert.deepEqual(parseKeyInfo({ data: { limit: 10 } }), { keyLimit: 10 })
  assert.equal(parseCredits({ data: { total_credits: 1 } }), undefined)
  assert.deepEqual(parseCredits({ data: { total_credits: 5, total_usage: 2 } }), {
    total: 5,
    used: 2
  })
})

// ---------------- o list_models ----------------

const MODELS = [{ id: 'a/um', contextLength: 8000, supportsTools: true }]
const src = (
  id: string,
  name: string,
  status: ModelSource['status'],
  over: Partial<ModelSource> = {}
): ModelSource => ({ id, name, list: async () => MODELS, status, ...over })
const ctx = (providers: ModelSource[], current = 'a/um'): any => ({
  cwd: '/',
  signal: new AbortController().signal,
  models: { providerName: providers[0].name, current, list: providers[0].list, providers }
})

test('list_models: cada provedor com a situação no cabeçalho; sem situação, sem rastro', async () => {
  const r = await listModelsTool(
    {},
    ctx([
      {
        ...src('1', 'OpenRouter', async () => 'uso hoje $0.45 · saldo $74.75 de $100.50 comprados'),
        isSession: true
      },
      src(
        '2',
        'Claude Code',
        async () => 'limite de 5 h até 03:09 · 5 h 100% esgotada (volta 03:09)'
      ),
      src('3', 'Anthropic', async () => 'sem crédito desde 23:05 de 07/12'),
      src('4', 'Local', async () => null),
      src('5', 'Sem método', undefined)
    ])
  )
  assert.equal(r.status, 'ok')
  const lines = r.content.split('\n')
  const header = (n: string): string => lines.find((l) => l.startsWith(`[${n}]`))!
  assert.equal(
    header('OpenRouter'),
    '[OpenRouter] (provedor desta sessão) · situação: uso hoje $0.45 · saldo $74.75 de $100.50 comprados'
  )
  assert.equal(
    header('Claude Code'),
    '[Claude Code] · situação: limite de 5 h até 03:09 · 5 h 100% esgotada (volta 03:09)'
  )
  assert.equal(header('Anthropic'), '[Anthropic] · situação: sem crédito desde 23:05 de 07/12')
  assert.equal(header('Local'), '[Local]')
  assert.equal(header('Sem método'), '[Sem método]')
  assert.ok(!r.content.includes('[Local] ·'))
})

test('list_models: um provedor só (provider=…) mostra a situação no cabeçalho simples', async () => {
  const providers = [
    src('1', 'Claude Code', async () => '5 h 34% usado (volta 18:00)', { isSession: true }),
    src('2', 'Anthropic', async () => 'sem crédito desde 23:05 de 07/12')
  ]
  const one = await listModelsTool({ provider: 'anthropic' }, ctx(providers))
  assert.match(
    one.content.split('\n')[0],
    /^\[1 modelos de 1 no provedor Anthropic; mostrando 1 · situação: sem crédito desde 23:05 de 07\/12\]$/
  )
  const none = await listModelsTool({ provider: 'anthropic', query: 'nao-existe' }, ctx(providers))
  assert.match(none.content, /Situação do provedor: sem crédito desde 23:05 de 07\/12\.$/)
  // erro de /models do provedor: a situação continua dizendo o que importa
  const bad = await listModelsTool(
    { provider: 'claude code' },
    ctx([
      src('1', 'Claude Code', async () => 'limite de 5 h até 03:09', {
        list: () => Promise.reject(new Error('sem rede'))
      })
    ])
  )
  assert.equal(bad.status, 'error')
  assert.match(bad.content, /sem rede.*Situação do provedor: limite de 5 h até 03:09\./)
  // vários, um deles falhando no /models: a situação vai inline junto
  const multi = await listModelsTool(
    {},
    ctx([
      src('1', 'A', async () => 'sem crédito desde 08:00'),
      src('2', 'B', async () => 'ok', { list: () => Promise.reject(new Error('404')) })
    ])
  )
  assert.match(multi.content, /\[B\] erro ao listar \(GET \/models\): 404 · situação: ok/)
})

test('list_models: a situação que trava, lança ou rejeita não trava nem derruba a lista', async () => {
  const saved = statusWait.ms
  statusWait.ms = 100
  try {
    const t0 = Date.now()
    const r = await listModelsTool(
      {},
      ctx([
        src('1', 'Trava', () => new Promise(() => {})),
        src('2', 'Rejeita', () => Promise.reject(new Error('x'))),
        src('3', 'Lança', () => {
          throw new Error('y')
        }),
        src('4', 'Bom', async () => 'sem crédito desde 08:00')
      ])
    )
    assert.ok(Date.now() - t0 < 1500, `levou ${Date.now() - t0} ms`)
    assert.equal(r.status, 'ok')
    assert.match(r.content, /\[Trava\]\n/)
    assert.match(r.content, /\[Rejeita\]\n/)
    assert.match(r.content, /\[Lança\]\n/)
    assert.match(r.content, /\[Bom\] · situação: sem crédito desde 08:00\n/)
  } finally {
    statusWait.ms = saved
  }
})

test('list_models: a situação conta no orçamento de caracteres (a saída nunca passa do teto)', async () => {
  const many = Array.from({ length: 400 }, (_, i) => ({ id: `v/m${i}`, supportsTools: true }))
  const long = 'x'.repeat(300)
  const r = await listModelsTool(
    {},
    {
      ...ctx([
        src('1', 'A', async () => long, { list: async () => many }),
        src('2', 'B', async () => long, { list: async () => many })
      ]),
      maxToolOutputChars: 6000
    }
  )
  assert.ok(r.content.length <= 6000, `${r.content.length} caracteres`)
  assert.ok(r.content.includes(`situação: ${long}`))
})
