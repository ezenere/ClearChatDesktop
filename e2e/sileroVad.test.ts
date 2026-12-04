// Detecção de voz por modelo (@shared/sileroVad — Silero VAD v6 em TypeScript, pesos float16) e o
// uso dela no portão (@shared/speechGate) e no fim de turno (@shared/voiceTurn): o modelo bate com o
// onnxruntime (probabilidades de referência gravadas do silero_vad_v6.onnx em float32 —
// e2e/fixtures/vad-reference.json, sobre a fala do espeak-ng em e2e/fixtures/vad-fala-ptbr.wav e
// sinais sintéticos); fala vira voz, ruído/teclado não; o fluxo reamostra 48 kHz, pula o silêncio,
// desliga em aparelho lento; ruído alto constante não segura uma fala (o turno da chamada fechava
// nunca); teto de duração da fala aberta. Sem rede, sem microfone, sem o .onnx.
// Rodar: node --import ./e2e/ts-hooks.mjs --test e2e/sileroVad.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  decodeBase64,
  halfToFloat,
  SileroVad,
  sileroWeights,
  VAD_CHUNK,
  VAD_SKIP_DB,
  VadStream
} from '../src/shared/sileroVad.ts'
import { SILERO_WEIGHTS_COUNT } from '../src/shared/sileroVadWeights.ts'
import { LevelGate, SpeechGate, dbToRms } from '../src/shared/speechGate.ts'
import { AdaptiveTurnGate, MAX_UTTERANCE_MS } from '../src/shared/voiceTurn.ts'
import { DEFAULT_TURN_TIMING } from '../src/shared/voice.ts'
import {
  concat,
  mix,
  syntheticSpeech,
  syntheticTyping,
  whiteNoise
} from './fixtures/syntheticAudio.ts'

const FIX = join(import.meta.dirname, 'fixtures')
const ref = JSON.parse(readFileSync(join(FIX, 'vad-reference.json'), 'utf8')) as Record<
  'fala' | 'ruido' | 'teclado',
  number[]
>

/** WAV PCM16 mono 16 kHz (cabeçalho de 44 bytes) → float −1..1. */
function readWav(name: string): Float32Array {
  const b = readFileSync(join(FIX, name))
  const pcm = new Int16Array(b.buffer.slice(b.byteOffset + 44, b.byteOffset + b.length))
  return Float32Array.from(pcm, (v) => v / 32768)
}
const SPEECH = readWav('vad-fala-ptbr.wav')

/** Probabilidades bloco a bloco (estado novo). */
function probs(sig: Float32Array, m = new SileroVad()): number[] {
  const out: number[] = []
  for (let o = 0; o + VAD_CHUNK <= sig.length; o += VAD_CHUNK)
    out.push(m.process(sig.subarray(o, o + VAD_CHUNK)))
  return out
}

test('pesos: base64 → float16 → float32 (contagem, decodificação, valores conhecidos)', () => {
  assert.deepEqual([...decodeBase64('AAEC/w==')], [0, 1, 2, 255], 'base64 com preenchimento')
  assert.deepEqual(
    [...decodeBase64(Buffer.from('ClearChat').toString('base64'))],
    [...Buffer.from('ClearChat')]
  )
  assert.equal(halfToFloat(0x3c00), 1)
  assert.equal(halfToFloat(0xc000), -2)
  assert.equal(halfToFloat(0x0001), 2 ** -24)
  const w = sileroWeights()
  const n = Object.values(w).reduce((a, x) => a + x.length, 0)
  assert.equal(n, SILERO_WEIGHTS_COUNT)
  assert.equal(w.c0w.length, 128 * 129 * 3)
  assert.equal(w.lstmW.length, 512 * 128)
  assert.ok(Math.abs(w.decB[0] - 0.05847) < 1e-3, `viés do decodificador: ${w.decB[0]}`)
  assert.equal(sileroWeights(), w, 'decodifica uma vez (cache)')
})

test('modelo = onnxruntime: probabilidades por bloco dentro de 0,01 (fala, ruído, teclado)', () => {
  const cases: [keyof typeof ref, Float32Array][] = [
    ['fala', SPEECH],
    ['ruido', whiteNoise(16000, -25)],
    ['teclado', syntheticTyping(3000)]
  ]
  for (const [name, sig] of cases) {
    const p = probs(sig)
    assert.equal(p.length, ref[name].length, name)
    let max = 0
    for (let i = 0; i < p.length; i++) max = Math.max(max, Math.abs(p[i] - ref[name][i]))
    assert.ok(max < 0.01, `${name}: diferença máxima ${max.toFixed(4)}`)
  }
})

test('voz × ruído: a fala passa de 0,5 na maior parte; ruído branco, teclado e silêncio nunca', () => {
  const p = probs(SPEECH)
  const voiced = p.filter((x) => x > 0.5).length / p.length
  assert.ok(voiced > 0.7, `fala: ${(voiced * 100).toFixed(0)}% dos blocos com voz`)
  for (const [name, sig] of [
    ['silêncio', new Float32Array(16000)],
    ['ruído −40', whiteNoise(32000, -40)],
    ['ruído −20', whiteNoise(32000, -20)],
    ['teclado', syntheticTyping(4000)]
  ] as const) {
    const max = Math.max(...probs(sig))
    assert.ok(max < 0.3, `${name}: máximo ${max.toFixed(2)}`)
  }
})

test('VadStream: blocos de 512 de qualquer quadro; 48 kHz reamostrado ≈ 16 kHz; PCM16 com escala', () => {
  // quadros de 33 ms (528 amostras) — o tamanho da captura do desktop
  const s16 = new VadStream()
  const seen16: number[] = []
  for (let o = 0; o + 528 <= SPEECH.length; o += 528)
    seen16.push(s16.push(SPEECH.subarray(o, o + 528), 16000)!)
  assert.ok(
    seen16.some((p) => p > 0.9),
    'a fala aparece'
  )
  // 48 kHz: cada amostra repetida 3× (a média por blocos devolve o sinal original)
  const up = new Float32Array(SPEECH.length * 3)
  for (let i = 0; i < up.length; i++) up[i] = SPEECH[Math.floor(i / 3)]
  const s48 = new VadStream()
  const a = new VadStream()
  let maxDiff = 0
  for (let o = 0; o + 1536 <= up.length; o += 1536) {
    const p48 = s48.push(up.subarray(o, o + 1536), 48000)!
    const p16 = a.push(SPEECH.subarray(o / 3, o / 3 + 512), 16000)!
    maxDiff = Math.max(maxDiff, Math.abs(p48 - p16))
  }
  assert.ok(maxDiff < 1e-4, `48 kHz × 16 kHz: ${maxDiff}`)
  // PCM16 com escala 32768 = o mesmo que float
  const pcm = Int16Array.from(SPEECH.subarray(0, 512 * 20), (v) => Math.round(v * 32767))
  const sp = new VadStream()
  const sf = new VadStream()
  let d = 0
  for (let o = 0; o < pcm.length; o += 512) {
    const x = sp.push(pcm.subarray(o, o + 512), 16000, 0x8000)!
    const y = sf.push(
      Float32Array.from(pcm.subarray(o, o + 512), (v) => v / 0x8000),
      16000
    )!
    d = Math.max(d, Math.abs(x - y))
  }
  assert.ok(d < 1e-6)
})

test('VadStream: silêncio não roda o modelo; aparelho lento desliga (prob null) e diz por quê', () => {
  let calls = 0
  const model = new SileroVad()
  const counted = {
    process: (c: ArrayLike<number>) => {
      calls++
      return model.process(c)
    },
    reset: () => model.reset()
  } as unknown as SileroVad
  const quiet = whiteNoise(512 * 20, VAD_SKIP_DB - 10)
  const s = new VadStream({ model: counted })
  for (let o = 0; o < quiet.length; o += 512)
    assert.equal(s.push(quiet.subarray(o, o + 512), 16000), 0)
  assert.equal(calls, 0, 'abaixo de VAD_SKIP_DB o modelo não roda')
  // relógio falso: cada inferência "leva" 30 ms (orçamento 14) → depois do aquecimento, desliga
  let t = 0
  const slowModel = {
    process: () => ((t += 30), 0.9),
    reset: () => undefined
  } as unknown as SileroVad
  const slow = new VadStream({ model: slowModel, now: () => t })
  const loud = whiteNoise(512, -20)
  let last: number | null = 0
  for (let i = 0; i < 40; i++) last = slow.push(loud, 16000)
  assert.equal(slow.available, false)
  assert.equal(slow.unavailableReason, 'slow')
  assert.equal(last, null, 'fora de uso: o chamador usa a regra por nível')
  // modelo que falha → fora de uso
  const broken = new VadStream({
    model: {
      process: () => {
        throw new Error('x')
      },
      reset: () => undefined
    } as unknown as SileroVad
  })
  assert.equal(broken.push(loud, 16000), null)
  assert.equal(broken.unavailableReason, 'failed')
})

// ---------------- portão (LevelGate) ----------------

/** Quadros de 32 ms (512 a 16 kHz) de `sig` pelo portão — com o modelo ou só o nível. */
function gateFrames(sig: Float32Array, opts: { vad: boolean; activationDb?: number }): boolean[] {
  const g = new LevelGate({ activationDb: opts.activationDb ?? -45 })
  const v = new VadStream()
  const out: boolean[] = []
  for (let o = 0; o + 512 <= sig.length; o += 512) {
    const f = sig.subarray(o, o + 512)
    const vad = opts.vad ? v.push(f, 16000) : undefined
    out.push(g.pushSamples(f, 16000, { frameMs: 32, vad }))
  }
  return out
}

test('ruído alto CONSTANTE acima da ativação não segura a fala: só o nível solta em ~2 s; com o modelo, nunca abre', () => {
  // o turno da chamada do celular não fechava: o chiado (−35 dBFS, acima da ativação de −45) era
  // "fala" para sempre e o piso nunca aprendia
  const noise = whiteNoise(16000 * 8, -35)
  const level = gateFrames(noise, { vad: false })
  const lastSpeech = level.lastIndexOf(true)
  assert.ok(lastSpeech >= 0, 'no começo o nível ainda conta como fala (sem o modelo)')
  assert.ok(lastSpeech * 32 < 3000, `solta em ${lastSpeech * 32} ms`)
  assert.ok(
    level.slice(-100).every((x) => !x),
    'depois, nunca mais'
  )
  const vad = gateFrames(noise, { vad: true })
  assert.ok(
    vad.every((x) => !x),
    'com o modelo: nenhum quadro é fala'
  )
})

test('mudo no próprio microfone (silêncio digital): não ensina o piso; ao voltar mais alto, o piso reaprende em ~½ s', () => {
  // QuadCast mudo pelo botão: a captura recebe zeros; ao desmutar, o ruído de sala volta ~17 dB mais
  // alto (o supressor do navegador desaprendeu — medido: −61 → −43 dBFS) e virava "fala" por 5 s+
  const before = whiteNoise(16000 * 3, -61, 1)
  const muted = new Float32Array(16000 * 4)
  const after = whiteNoise(16000 * 4, -43, 2)
  const sig = concat(before, muted, after)
  const g = new LevelGate({ activationDb: -45 })
  const voiced: boolean[] = []
  let floorBeforeMute = 0
  let silentSeen = false
  let resumedAt = -1
  for (let o = 0, i = 0; o + 512 <= sig.length; o += 512, i++) {
    voiced.push(g.pushSamples(sig.subarray(o, o + 512), 16000, { frameMs: 32 }))
    const t = o / 16000
    if (t < 3) floorBeforeMute = g.noiseFloorDb
    if (t > 4 && t < 7) {
      silentSeen ||= g.inputSilent
      assert.ok(
        Math.abs(g.noiseFloorDb - floorBeforeMute) < 1,
        `o mudo não ensina o piso (${g.noiseFloorDb})`
      )
    }
    if (resumedAt < 0 && t > 6.5 && g.inputResumedAgoMs === 0) resumedAt = i
  }
  assert.ok(silentSeen, 'entrada muda reconhecida')
  assert.ok(resumedAt >= 0, 'volta do sinal reconhecida')
  const falseMs = voiced.slice(resumedAt).filter(Boolean).length * 32
  assert.ok(falseMs <= 700, `só o nível: ${falseMs} ms de "fala" depois de desmutar (era 5 s+)`)
  assert.ok(
    voiced.slice(resumedAt + 40).every((v) => !v),
    'depois de ~1,3 s, nenhum quadro de ruído é fala'
  )
  assert.ok(g.inputResumedAgoMs > 3000, `conta desde a volta: ${g.inputResumedAgoMs}`)
  // com o modelo: o ruído que volta nunca é fala; e a fala depois do mudo continua passando
  const withSpeech = concat(sig, mix(whiteNoise(SPEECH.length, -43, 3), SPEECH))
  const f = gateFrames(withSpeech, { vad: true })
  const cut = Math.floor(sig.length / 512)
  assert.ok(
    f.slice(0, cut).every((v) => !v),
    'com o modelo: nada antes da fala'
  )
  assert.ok(f.slice(cut).filter(Boolean).length * 32 > 1000, 'a fala depois do mudo passa')
})

test('com o modelo: fala abre (e fecha no silêncio); teclado e ruído no mesmo nível não', () => {
  const sig = concat(new Float32Array(8000), SPEECH, new Float32Array(16000))
  const f = gateFrames(sig, { vad: true })
  const voiced = f.filter(Boolean).length * 32
  assert.ok(voiced > 1200, `fala: ${voiced} ms com voz`)
  assert.ok(
    f.slice(-20).every((x) => !x),
    'o silêncio do fim fecha'
  )
  for (const [name, x] of [
    ['teclado', syntheticTyping(6000)],
    ['ruído −25', whiteNoise(16000 * 4, -25)]
  ] as const)
    assert.ok(
      gateFrames(x, { vad: true }).every((v) => !v),
      name
    )
  // fala por cima de um ruído constante alto: continua detectada (o modelo separa)
  const noisy = new Float32Array(SPEECH.length)
  const bg = whiteNoise(SPEECH.length, -40)
  for (let i = 0; i < noisy.length; i++) noisy[i] = SPEECH[i] + bg[i]
  const g = gateFrames(concat(whiteNoise(16000 * 3, -40), noisy), { vad: true })
  assert.ok(g.filter(Boolean).length * 32 > 800, 'fala sobre ruído')
})

test('SpeechGate com o modelo: ruído alto não vai ao STT; fala vai (e o pedaço pode trazer a probabilidade pronta)', () => {
  const toPcm = (x: Float32Array): Uint8Array =>
    new Uint8Array(
      Int16Array.from(x, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)))).buffer
    )
  const noise = toPcm(whiteNoise(16000 * 3, -30))
  const gn = new SpeechGate({ vad: true })
  gn.push(noise)
  assert.equal(gn.analyze(0, noise.length).send, null, 'ruído: nada ao STT')
  assert.equal(gn.vadActive, true)
  const speech = toPcm(concat(new Float32Array(4000), SPEECH))
  const gs = new SpeechGate({ vad: true })
  gs.push(speech)
  assert.ok(gs.analyze(0, speech.length).send, 'fala: vai ao STT')
  // probabilidade informada pelo chamador (a chamada do celular): 0 → nunca voz
  const ge = new SpeechGate({ vad: true })
  for (let o = 0; o < speech.length; o += 1024) ge.push(speech.subarray(o, o + 1024), 0)
  assert.equal(ge.analyze(0, speech.length).send, null)
  // sem o modelo: o nível de sempre (sinal sintético acima da ativação vai)
  const tone = toPcm(syntheticSpeech(2000))
  const gl = new SpeechGate()
  gl.push(tone)
  assert.ok(gl.analyze(0, tone.length).send)
  assert.equal(gl.vadActive, false)
  assert.ok(dbToRms(-45) > 0)
})

test('fim de turno: uma fala aberta fecha em MAX_UTTERANCE_MS mesmo sem o silêncio exigido', () => {
  const g = new AdaptiveTurnGate(DEFAULT_TURN_TIMING, 0.5)
  assert.equal(g.push(1, 32), 'start')
  let ev: string | null = null
  let ms = 32
  while (ms < MAX_UTTERANCE_MS + 1000 && ev !== 'end') {
    ev = g.push(1, 32)
    ms += 32
  }
  assert.equal(ev, 'end')
  assert.ok(Math.abs(ms - MAX_UTTERANCE_MS) <= 64, `fechou em ${ms} ms`)
  assert.equal(g.speaking, false)
  assert.equal(g.push(1, 32), 'start', 'a próxima fala abre outro turno')
})
