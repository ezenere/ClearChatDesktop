import { useEffect, useRef, useState } from 'react'
import type { ProviderTestResult } from '@shared/ipc'
import { draftToInput, type ProviderDraft } from '@shared/providerDraft'
import { api, errorMessage } from './api'

// o formulário (rascunho, troca de tipo, headers, validação) é puro e fica em @shared/providerDraft
// (o app mobile vendora); aqui só o teste de conexão, que usa o IPC
export {
  draftToInput,
  draftWithBaseUrl,
  draftWithKind,
  parseHeaders,
  PROVIDER_KIND_NAME,
  type ProviderDraft
} from '@shared/providerDraft'

export function useProviderTest(): {
  testing: boolean
  result: ProviderTestResult | null
  /** `id`: provedor já salvo (ChatGPT: o login é por provedor). */
  test: (d: ProviderDraft, id?: string) => Promise<void>
  reset: () => void
} {
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<ProviderTestResult | null>(null)
  const test = async (d: ProviderDraft, id?: string): Promise<void> => {
    const input = draftToInput(d)
    if (typeof input === 'string') {
      setResult({ ok: false, error: input })
      return
    }
    setTesting(true)
    setResult(null)
    try {
      setResult(
        await api.providers.test({
          ...(id ? { id } : {}),
          kind: input.kind,
          baseUrl: input.baseUrl,
          apiKey: input.apiKey,
          headers: input.headers
        })
      )
    } catch (err) {
      setResult({ ok: false, error: errorMessage(err) })
    } finally {
      setTesting(false)
    }
  }
  return { testing, result, test, reset: () => setResult(null) }
}

/**
 * Id do provedor NOVO, gerado no formulário: o ChatGPT entra antes de salvar e o login fica guardado
 * por esse id (o `providers.create` aceita o id e confere o formato, que não existe e o login).
 * Fechar o formulário sem salvar com ele (Cancelar, trocar de página, fechar as Configurações)
 * descarta o login feito — revoga e apaga, nada fica órfão. `keep()`: o provedor foi criado com
 * este id (chame só depois do `create` dar certo).
 */
export function useNewProviderId(): { id: string; keep: () => void } {
  const [id] = useState(() => crypto.randomUUID())
  const kept = useRef(false)
  useEffect(
    () => () => {
      if (!kept.current) void api.chatgpt.discard(id)
    },
    [id]
  )
  return {
    id,
    keep: () => {
      kept.current = true
    }
  }
}
