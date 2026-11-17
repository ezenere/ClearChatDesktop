// Detecção de voz por modelo (Silero VAD v6, 16 kHz) — PURO (sem Electron/DOM/RN: o renderer, o main
// e o celular usam o mesmo código; o mobile vendora). O nível (RMS) não separa fala de ruído: ruído
// constante alto (ventilador, ganho automático do microfone do celular) virava "fala" sem fim e o
// turno da chamada nunca fechava; teclado batido perto do microfone abria turno. O Silero é uma rede
// pequena treinada para isso (≈ 240 mil pesos): para cada bloco de 32 ms (512 amostras a 16 kHz, com
// 64 de contexto do bloco anterior) devolve a probabilidade de ser voz humana.
//
// Implementação do grafo ONNX em TypeScript (conferida contra o onnxruntime — diferença < 0,002 com
// os pesos em float16, `e2e/sileroVad.test.ts`): reflect pad de 128 → STFT (janela de Hann, 256
// pontos, passo 128 — por FFT; o 1º quadro sai) → módulo → 4 convoluções 1D (k=3, ReLU; passos
// 1,2,2,1) → LSTM (128, portões i/o/f/c do ONNX) → ReLU → linear → sigmoide. Pesos:
// @shared/sileroVadWeights (gerado por scripts/silero-vad-weights.mjs; MIT, Silero Team).
// Ver SPEC.md → "Áudio → Detecção de voz (Silero VAD)".
import { SILERO_WEIGHTS_COUNT, SILERO_WEIGHTS_F16_B64 } from './sileroVadWeights'

/** Taxa e bloco do modelo. */
export const VAD_SAMPLE_RATE = 16_000
export const VAD_CHUNK = 512
export const VAD_CHUNK_MS = (VAD_CHUNK / VAD_SAMPLE_RATE) * 1000
const CONTEXT = 64
const N_FFT = 256
const HOP = 128
const BINS = N_FFT / 2 + 1
const PAD = 128
const HIDDEN = 128

/** Ordem e formas dos pesos em `SILERO_WEIGHTS_F16_B64` (= LAYOUT do script gerador). */
export const SILERO_LAYOUT = [
  ['c0w', 128 * 129 * 3],
  ['c0b', 128],
  ['c1w', 64 * 128 * 3],
  ['c1b', 64],
  ['c2w', 64 * 64 * 3],
  ['c2b', 64],
  ['c3w', 128 * 64 * 3],
  ['c3b', 128],
  ['lstmW', 512 * 128],
  ['lstmR', 512 * 128],
  ['lstmB', 1024],
  ['decW', 128],
  ['decB', 1]
] as const

export type SileroWeights = Record<(typeof SILERO_LAYOUT)[number][0], Float32Array>

// ---------------- pesos (base64 → float16 → float32, uma vez) ----------------

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** base64 → bytes (sem atob/Buffer: igual no Node, no navegador e no Hermes). */
export function decodeBase64(s: string): Uint8Array {
  const lut = new Uint8Array(128)
  for (let i = 0; i < B64.length; i++) lut[B64.charCodeAt(i)] = i
  let len = s.length
  while (len > 0 && s[len - 1] === '=') len--
  const out = new Uint8Array(Math.floor((len * 3) / 4))
  let o = 0
  let i = 0
  for (; i + 4 <= len; i += 4) {
    const n =
      (lut[s.charCodeAt(i)] << 18) |
      (lut[s.charCodeAt(i + 1)] << 12) |
      (lut[s.charCodeAt(i + 2)] << 6) |
      lut[s.charCodeAt(i + 3)]
    out[o++] = (n >> 16) & 0xff
    out[o++] = (n >> 8) & 0xff
    out[o++] = n & 0xff
  }
  const rest = len - i
  if (rest >= 2) {
    const n = (lut[s.charCodeAt(i)] << 18) | (lut[s.charCodeAt(i + 1)] << 12)
    const n2 = rest === 3 ? n | (lut[s.charCodeAt(i + 2)] << 6) : n
    out[o] = (n2 >> 16) & 0xff
    if (rest === 3) out[o + 1] = (n2 >> 8) & 0xff
  }
  return out
}

/** float16 (bits) → número. */
export function halfToFloat(h: number): number {
  const s = h & 0x8000 ? -1 : 1
  const e = (h >> 10) & 0x1f
  const m = h & 0x3ff
  if (e === 0) return s * m * 2 ** -24
  if (e === 0x1f) return m ? NaN : s * Infinity
  return s * (1 + m / 1024) * 2 ** (e - 15)
}

let cached: SileroWeights | null = null

/** Pesos decodificados (na 1ª chamada; depois, do cache). */
export function sileroWeights(): SileroWeights {
  if (cached) return cached
  const bytes = decodeBase64(SILERO_WEIGHTS_F16_B64)
  if (bytes.length !== SILERO_WEIGHTS_COUNT * 2) throw new Error('pesos do VAD corrompidos')
  const out: Partial<SileroWeights> = {}
  let o = 0
  for (const [name, n] of SILERO_LAYOUT) {
    const a = new Float32Array(n)
    for (let i = 0; i < n; i++, o++) a[i] = halfToFloat(bytes[2 * o] | (bytes[2 * o + 1] << 8))
    out[name] = a
  }
  cached = out as SileroWeights
  return cached
}

// ---------------- FFT de 256 pontos (STFT) ----------------

const HANN = new Float64Array(N_FFT)
const REV = new Uint16Array(N_FFT)
const TW_COS = new Float64Array(N_FFT / 2)
const TW_SIN = new Float64Array(N_FFT / 2)
for (let n = 0; n < N_FFT; n++) {
  HANN[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N_FFT)
  let r = 0
  for (let b = 0; b < 8; b++) r |= ((n >> b) & 1) << (7 - b)
  REV[n] = r
}
for (let k = 0; k < N_FFT / 2; k++) {
  TW_COS[k] = Math.cos((2 * Math.PI * k) / N_FFT)
  TW_SIN[k] = -Math.sin((2 * Math.PI * k) / N_FFT)
}

function fft256(re: Float64Array, im: Float64Array): void {
  for (let i = 0; i < N_FFT; i++) {
    const j = REV[i]
    if (j > i) {
      let t = re[i]
      re[i] = re[j]
      re[j] = t
      t = im[i]
      im[i] = im[j]
      im[j] = t
    }
  }
  for (let size = 2; size <= N_FFT; size <<= 1) {
    const half = size >> 1
    const step = N_FFT / size
    for (let st = 0; st < N_FFT; st += size) {
      for (let k = 0; k < half; k++) {
        const wr = TW_COS[k * step]
        const wi = TW_SIN[k * step]
        const a = st + k
        const b = a + half
        const xr = re[b] * wr - im[b] * wi
        const xi = re[b] * wi + im[b] * wr
        re[b] = re[a] - xr
        im[b] = im[a] - xi
        re[a] += xr
        im[a] += xi
      }
    }
  }
}

/** Convolução 1D (k=3, pad 1) + ReLU: `inp` [cin][tin] → `out` [cout][tout]. */
function conv3Relu(
  inp: Float32Array,
  cin: number,
  tin: number,
  w: Float32Array,
  b: Float32Array,
  cout: number,
  stride: number,
  out: Float32Array
): number {
  const tout = Math.floor((tin - 1) / stride) + 1
  for (let o = 0; o < cout; o++) {
    for (let t = 0; t < tout; t++) {
      let s = b[o]
      const t0 = t * stride - 1
      for (let c = 0; c < cin; c++) {
        const wb = (o * cin + c) * 3
        const ib = c * tin
        if (t0 >= 0) s += w[wb] * inp[ib + t0]
        s += w[wb + 1] * inp[ib + t0 + 1]
        if (t0 + 2 < tin) s += w[wb + 2] * inp[ib + t0 + 2]
      }
      out[o * tout + t] = s > 0 ? s : 0
    }
  }
  return tout
}

const sigmoid = (v: number): number => 1 / (1 + Math.exp(-v))

// ---------------- modelo ----------------

/**
 * Silero VAD em streaming: `process(bloco)` com 512 amostras float (−1..1) a 16 kHz devolve a
 * probabilidade de voz (0..1); o contexto (64 amostras) e o estado da LSTM passam de um bloco ao
 * próximo. `reset()` = começo de um fluxo novo.
 */
export class SileroVad {
  readonly #w: SileroWeights
  readonly #h = new Float32Array(HIDDEN)
  readonly #c = new Float32Array(HIDDEN)
  readonly #x = new Float32Array(CONTEXT + VAD_CHUNK)
  readonly #pad = new Float32Array(CONTEXT + VAD_CHUNK + 2 * PAD)
  readonly #re = new Float64Array(N_FFT)
  readonly #im = new Float64Array(N_FFT)
  readonly #mag = new Float32Array(BINS * 4)
  readonly #a0 = new Float32Array(128 * 4)
  readonly #a1 = new Float32Array(64 * 2)
  readonly #a2 = new Float32Array(64)
  readonly #a3 = new Float32Array(128)
  readonly #g = new Float32Array(4 * HIDDEN)

  constructor(weights: SileroWeights = sileroWeights()) {
    this.#w = weights
  }

  reset(): void {
    this.#h.fill(0)
    this.#c.fill(0)
    this.#x.fill(0)
  }

  process(chunk: ArrayLike<number>): number {
    if (chunk.length !== VAD_CHUNK) throw new Error(`VAD: bloco de ${chunk.length} amostras`)
    const x = this.#x
    // contexto: as últimas 64 amostras do bloco anterior
    x.copyWithin(0, VAD_CHUNK)
    for (let i = 0; i < VAD_CHUNK; i++) x[CONTEXT + i] = chunk[i]
    const L = CONTEXT + VAD_CHUNK
    const p = this.#pad
    for (let i = 0; i < p.length; i++) {
      let j = i - PAD
      if (j < 0) j = -j
      else if (j >= L) j = 2 * (L - 1) - j
      p[i] = x[j]
    }
    // STFT: quadros 1..4 (o quadro 0 sai, como no modelo)
    const re = this.#re
    const im = this.#im
    const mag = this.#mag
    for (let t = 0; t < 4; t++) {
      const off = (t + 1) * HOP
      for (let n = 0; n < N_FFT; n++) {
        re[n] = p[off + n] * HANN[n]
        im[n] = 0
      }
      fft256(re, im)
      for (let k = 0; k < BINS; k++) mag[k * 4 + t] = Math.sqrt(re[k] * re[k] + im[k] * im[k])
    }
    const w = this.#w
    conv3Relu(mag, BINS, 4, w.c0w, w.c0b, 128, 1, this.#a0)
    conv3Relu(this.#a0, 128, 4, w.c1w, w.c1b, 64, 2, this.#a1)
    conv3Relu(this.#a1, 64, 2, w.c2w, w.c2b, 64, 2, this.#a2)
    conv3Relu(this.#a2, 64, 1, w.c3w, w.c3b, 128, 1, this.#a3)
    // LSTM, 1 passo: portões na ordem do ONNX (i, o, f, c)
    const xin = this.#a3
    const h = this.#h
    const c = this.#c
    const g = this.#g
    const W = w.lstmW
    const R = w.lstmR
    const B = w.lstmB
    for (let r = 0; r < 4 * HIDDEN; r++) {
      let s = B[r] + B[4 * HIDDEN + r]
      const o = r * HIDDEN
      for (let i = 0; i < HIDDEN; i++) s += W[o + i] * xin[i] + R[o + i] * h[i]
      g[r] = s
    }
    let out = w.decB[0]
    for (let j = 0; j < HIDDEN; j++) {
      const it = sigmoid(g[j])
      const ot = sigmoid(g[HIDDEN + j])
      const ft = sigmoid(g[2 * HIDDEN + j])
      const ct = Math.tanh(g[3 * HIDDEN + j])
      const cj = ft * c[j] + it * ct
      c[j] = cj
      const hj = ot * Math.tanh(cj)
      h[j] = hj
      if (hj > 0) out += w.decW[j] * hj
    }
    return sigmoid(out)
  }
}

// ---------------- fluxo (qualquer taxa/tamanho de quadro) ----------------

/** Abaixo deste nível (dBFS) o bloco é silêncio: não roda o modelo (probabilidade 0). */
export const VAD_SKIP_DB = -60
/** Blocos silenciosos seguidos que zeram o estado do modelo (fluxo novo depois do silêncio). */
const VAD_RESET_AFTER_QUIET = 10
/** Média do tempo de inferência (ms por bloco de 32 ms) acima da qual o aparelho é lento demais. */
export const VAD_BUDGET_MS = 14
/** Blocos medidos antes de decidir que é lento (o 1º inclui a decodificação dos pesos). */
const VAD_BUDGET_WARMUP = 24

export interface VadStreamOptions {
  /** Relógio (ms) — `performance.now` quando existe. */
  now?: () => number
  /** Orçamento (ms por bloco); acima disso, em média, o modelo desliga (`available` = false). */
  budgetMs?: number
  /** Modelo pronto (testes); padrão: carrega na 1ª vez. */
  model?: SileroVad
}

/**
 * Alimenta o Silero com quadros de qualquer tamanho/taxa (float −1..1, ou PCM16 com `scale` 32768):
 * reamostra para 16 kHz (linear), junta em blocos de 512 e guarda a probabilidade do último bloco
 * (`prob`). Bloco abaixo de `VAD_SKIP_DB` não roda o modelo (silêncio: 0). Inferência lenta demais
 * para o aparelho (média > `budgetMs` depois do aquecimento) ou erro ao carregar → `available` =
 * false e `prob` = null: o chamador usa a regra por nível.
 */
export class VadStream {
  #model: SileroVad | null
  #failed = false
  #slow = false
  #buf = new Float32Array(VAD_CHUNK)
  #fill = 0
  #prob = 0
  #quiet = 0
  #avgMs = 0
  #measured = 0
  /** Posição fracionária do reamostrador (amostras de entrada). */
  #pos = 0
  #last = 0
  /** Média por blocos (taxa múltipla de 16 kHz). */
  #acc = 0
  #accN = 0
  readonly #now: () => number
  readonly #budget: number

  constructor(o: VadStreamOptions = {}) {
    this.#model = o.model ?? null
    const perf = (globalThis as { performance?: { now(): number } }).performance
    this.#now = o.now ?? (perf ? () => perf.now() : () => Date.now())
    this.#budget = o.budgetMs ?? VAD_BUDGET_MS
  }

  /** O modelo está em uso (carregou e o aparelho dá conta). */
  get available(): boolean {
    return !this.#failed && !this.#slow
  }

  /** Por que não está em uso (null = está). */
  get unavailableReason(): 'slow' | 'failed' | null {
    return this.#failed ? 'failed' : this.#slow ? 'slow' : null
  }

  /** Tempo médio de inferência (ms por bloco de 32 ms). */
  get avgMs(): number {
    return this.#avgMs
  }

  /** Probabilidade de voz do último bloco (null = modelo fora de uso). */
  get prob(): number | null {
    return this.available ? this.#prob : null
  }

  reset(): void {
    this.#fill = 0
    this.#prob = 0
    this.#quiet = 0
    this.#pos = 0
    this.#last = 0
    this.#acc = 0
    this.#accN = 0
    this.#model?.reset()
  }

  /** Um quadro; devolve `prob` depois dele. */
  push(samples: ArrayLike<number>, sampleRate: number, scale = 1): number | null {
    if (!this.available) return null
    const k = scale > 0 ? 1 / scale : 1
    if (sampleRate === VAD_SAMPLE_RATE) {
      for (let i = 0; i < samples.length; i++) this.#add(samples[i] * k)
    } else if (sampleRate > VAD_SAMPLE_RATE && sampleRate % VAD_SAMPLE_RATE === 0) {
      // múltiplo inteiro (32/48/96 kHz): média de cada bloco de `n` (passa-baixas simples)
      const n = sampleRate / VAD_SAMPLE_RATE
      for (let i = 0; i < samples.length; i++) {
        this.#acc += samples[i] * k
        if (++this.#accN === n) {
          this.#add(this.#acc / n)
          this.#acc = 0
          this.#accN = 0
        }
      }
    } else if (sampleRate > 0) {
      // reamostragem linear: uma saída a cada `step` amostras de entrada
      const step = sampleRate / VAD_SAMPLE_RATE
      let prev = this.#last
      for (let i = 0; i < samples.length; i++) {
        const cur = samples[i] * k
        while (this.#pos < 1) {
          this.#add(prev + (cur - prev) * this.#pos)
          this.#pos += step
        }
        this.#pos -= 1
        prev = cur
      }
      this.#last = prev
    }
    return this.prob
  }

  #add(v: number): void {
    this.#buf[this.#fill++] = v
    if (this.#fill < VAD_CHUNK) return
    this.#fill = 0
    this.#run()
  }

  #run(): void {
    const b = this.#buf
    let sum = 0
    for (let i = 0; i < VAD_CHUNK; i++) sum += b[i] * b[i]
    const db = 10 * Math.log10(Math.max(1e-12, sum / VAD_CHUNK))
    if (db < VAD_SKIP_DB) {
      this.#prob = 0
      if (++this.#quiet === VAD_RESET_AFTER_QUIET) this.#model?.reset()
      return
    }
    this.#quiet = 0
    let model = this.#model
    const t0 = this.#now()
    try {
      if (!model) model = this.#model = new SileroVad()
      this.#prob = model.process(b)
    } catch {
      this.#failed = true
      return
    }
    const dt = this.#now() - t0
    this.#measured++
    // a 1ª medida inclui a decodificação dos pesos: não entra na média
    if (this.#measured === 1) return
    this.#avgMs = this.#measured === 2 ? dt : this.#avgMs * 0.9 + dt * 0.1
    if (this.#measured > VAD_BUDGET_WARMUP && this.#avgMs > this.#budget) this.#slow = true
  }
}
