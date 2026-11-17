#!/usr/bin/env node
/* eslint-disable @typescript-eslint/explicit-function-return-type -- script Node puro (.mjs), sem anotações de tipo */
// Gera `src/shared/sileroVadWeights.ts` (pesos do Silero VAD v6 em float16/base64) a partir do
// `silero_vad_v6.onnx` — o mesmo arquivo que o faster-whisper 1.2.1 empacota
// (faster_whisper/assets/silero_vad_v6.onnx; modelo de https://github.com/snakers4/silero-vad, MIT).
//
//   node scripts/silero-vad-weights.mjs /caminho/para/silero_vad_v6.onnx
//
// Confere o SHA-256 do arquivo (outro modelo = erro), lê os inicializadores do grafo ONNX (protobuf,
// sem dependência), descarta a base da STFT (é uma DFT com janela de Hann — o app usa FFT) e grava
// os demais pesos na ordem de `SILERO_LAYOUT` (@shared/sileroVad), em float16.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const EXPECTED_SHA256 = '4cbf549b8326f60f80f2536d9eefeb450a9abe83365a098031c89719f1be17d2'
/** Ordem e formas — iguais a `SILERO_LAYOUT` em src/shared/sileroVad.ts. */
const LAYOUT = [
  ['encoder.conv_layers.0.weight', [128, 129, 3]],
  ['encoder.conv_layers.0.bias', [128]],
  ['encoder.conv_layers.1.weight', [64, 128, 3]],
  ['encoder.conv_layers.1.bias', [64]],
  ['encoder.conv_layers.2.weight', [64, 64, 3]],
  ['encoder.conv_layers.2.bias', [64]],
  ['encoder.conv_layers.3.weight', [128, 64, 3]],
  ['encoder.conv_layers.3.bias', [128]],
  ['onnx::LSTM_209', [1, 512, 128]],
  ['onnx::LSTM_210', [1, 512, 128]],
  ['onnx::LSTM_211', [1, 1024]],
  ['decoder.conv1d.weight', [1, 128, 1]],
  ['decoder.conv1d.bias', [1]]
]

const path = process.argv[2]
if (!path) {
  console.error('uso: node scripts/silero-vad-weights.mjs <silero_vad_v6.onnx>')
  process.exit(1)
}
const buf = readFileSync(path)
const sha = createHash('sha256').update(buf).digest('hex')
if (sha !== EXPECTED_SHA256) {
  console.error(`SHA-256 diferente (${sha}) — não é o silero_vad_v6.onnx esperado`)
  process.exit(1)
}

// ---- protobuf mínimo: ModelProto.graph(7) → GraphProto.initializer(5) → TensorProto ----
function varint(p) {
  let r = 0
  let s = 0
  let x
  do {
    x = buf[p.i++]
    r += (x & 0x7f) * 2 ** s
    s += 7
  } while (x & 0x80)
  return r
}
function walk(start, end, on) {
  const p = { i: start }
  while (p.i < end) {
    const key = varint(p)
    const field = Math.floor(key / 8)
    const wt = key & 7
    if (wt === 0) on(field, wt, varint(p))
    else if (wt === 2) {
      const len = varint(p)
      on(field, wt, { s: p.i, e: p.i + len })
      p.i += len
    } else if (wt === 1) p.i += 8
    else if (wt === 5) p.i += 4
    else throw new Error(`protobuf: wire type ${wt}`)
  }
}
const tensors = new Map()
walk(0, buf.length, (f, wt, v) => {
  if (f !== 7 || wt !== 2) return
  walk(v.s, v.e, (gf, gwt, gv) => {
    if (gf !== 5 || gwt !== 2) return
    let name = ''
    let raw = null
    let type = 0
    const dims = []
    walk(gv.s, gv.e, (tf, twt, tv) => {
      if (tf === 8) name = buf.subarray(tv.s, tv.e).toString('utf8')
      else if (tf === 9) raw = buf.subarray(tv.s, tv.e)
      else if (tf === 2) type = tv
      else if (tf === 1 && twt === 0) dims.push(tv)
    })
    if (type === 1 && raw) tensors.set(name, { dims, raw })
  })
})

// ---- float32 → float16 (arredondamento ao par mais próximo) ----
const f32 = new Float32Array(1)
const u32 = new Uint32Array(f32.buffer)
function toHalf(v) {
  f32[0] = v
  const x = u32[0]
  const sign = (x >>> 16) & 0x8000
  let e = ((x >>> 23) & 0xff) - 127 + 15
  let m = x & 0x7fffff
  if (e >= 0x1f) return sign | 0x7c00 // estouro → infinito (não ocorre nestes pesos)
  if (e <= 0) {
    if (e < -10) return sign
    m = (m | 0x800000) >>> (1 - e)
    if (m & 0x1000 && m & 0x2fff) m += 0x2000
    return sign | (m >>> 13)
  }
  if (m & 0x1000 && m & 0x2fff) {
    m += 0x2000
    if (m & 0x800000) {
      m = 0
      e++
      if (e >= 0x1f) return sign | 0x7c00
    }
  }
  return sign | (e << 10) | (m >>> 13)
}

let total = 0
for (const [name, shape] of LAYOUT) {
  const t = tensors.get(name)
  if (!t) throw new Error(`peso ausente: ${name}`)
  const n = shape.reduce((a, b) => a * b, 1)
  if (t.raw.length !== n * 4 || t.dims.join(',') !== shape.join(','))
    throw new Error(`forma inesperada em ${name}: [${t.dims}] (${t.raw.length} bytes)`)
  total += n
}
const out = new Uint16Array(total)
let o = 0
for (const [name] of LAYOUT) {
  const { raw } = tensors.get(name)
  for (let i = 0; i < raw.length; i += 4) out[o++] = toHalf(raw.readFloatLE(i))
}
const b64 = Buffer.from(out.buffer).toString('base64')

const header = `// GERADO por scripts/silero-vad-weights.mjs — não editar à mão.
//
// Pesos do Silero VAD v6 (16 kHz) em float16, base64, na ordem de \`SILERO_LAYOUT\`
// (@shared/sileroVad) — ${total} valores. Origem: silero_vad_v6.onnx empacotado pelo faster-whisper
// 1.2.1 (SHA-256 ${sha}); modelo de https://github.com/snakers4/silero-vad.
// A base da STFT do ONNX não está aqui: é uma DFT com janela de Hann (o app calcula por FFT).
//
// MIT License — Copyright (c) 2020-present Silero Team
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
// associated documentation files (the "Software"), to deal in the Software without restriction,
// including without limitation the rights to use, copy, modify, merge, publish, distribute,
// sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all copies or
// substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
// NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
// NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
// DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
// OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

/** Quantidade de valores float16 em \`SILERO_WEIGHTS_F16_B64\`. */
export const SILERO_WEIGHTS_COUNT = ${total}

export const SILERO_WEIGHTS_F16_B64 =
  '${b64}'
`
const dest = resolve(import.meta.dirname, '../src/shared/sileroVadWeights.ts')
writeFileSync(dest, header)
console.log(`gravado ${dest} — ${total} pesos, ${(b64.length / 1024).toFixed(0)} KB em base64`)
