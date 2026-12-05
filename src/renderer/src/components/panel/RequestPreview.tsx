import hljs from 'highlight.js/lib/core'
import json from 'highlight.js/lib/languages/json'
import { CircleAlert, Info } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { RequestPreview as Preview } from '@shared/ipc'
import { api, errorMessage } from '../../lib/api'
import { useStore } from '../../store'
import { CopyButton } from '../chat/Markdown'
import { Modal } from '../ui/layers'
import { Chip } from '../ui/Chip'
import { Spinner } from '../ui/controls'

hljs.registerLanguage('json', json)

function Json({ value }: { value: unknown }): React.JSX.Element {
  const html = useMemo(
    () => hljs.highlight(JSON.stringify(value, null, 2), { language: 'json' }).value,
    [value]
  )
  return (
    <pre
      className="hljs overflow-auto rounded-lg border border-border !bg-control px-4 py-3 font-mono text-[12px] leading-[1.6] break-words whitespace-pre-wrap"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  )
}

function PreviewBody({ sessionId }: { sessionId: string }): React.JSX.Element {
  const flushConfig = useStore((s) => s.flushConfig)
  const [res, setRes] = useState<{ data?: Preview; error?: string } | null>(null)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const chatId = useStore.getState().sessions[sessionId]?.chatId
        if (chatId) await flushConfig(chatId)
        const data = await api.agent.previewRequest(sessionId)
        if (alive) setRes({ data })
      } catch (err) {
        if (alive) setRes({ error: errorMessage(err) })
      }
    })()
    return () => {
      alive = false
    }
  }, [sessionId, flushConfig])

  const data = res?.data
  const full = data
    ? JSON.stringify({ url: data.url, headers: data.headers, body: data.body }, null, 2)
    : ''

  if (!res) {
    return (
      <div className="flex items-center gap-2 py-8 text-[13px] text-subtle">
        <Spinner /> Montando request…
      </div>
    )
  }
  if (!data) {
    return (
      <div className="alert alert-danger text-danger">
        <CircleAlert />
        <span className="min-w-0 break-words">{res.error}</span>
      </div>
    )
  }
  return (
    <div className="space-y-4">
      {/* URL numa linha de um tom só (o JSON abaixo é que é o bloco de código) */}
      <div className="flex h-9 items-center gap-2 rounded-lg bg-control pr-1 pl-3 font-mono text-[12px]">
        <Chip tone="success">POST</Chip>
        <span data-testid="preview-url" className="min-w-0 flex-1 truncate text-fg">
          {data.url}
        </span>
        <span className="flex items-center font-sans">
          <CopyButton text={JSON.stringify(data.body, null, 2)} label="Copiar body" />
          <CopyButton text={full} label="Copiar tudo" />
        </span>
      </div>
      <div>
        <div className="mb-1.5 text-[13px] font-medium text-subtle">Headers</div>
        <Json value={data.headers} />
      </div>
      <div>
        <div className="mb-1.5 text-[13px] font-medium text-subtle">Body</div>
        {data.notes?.map((n) => (
          <div key={n} className="alert alert-accent mb-2">
            <Info />
            <span className="min-w-0">{n}</span>
          </div>
        ))}
        <Json value={data.body} />
      </div>
    </div>
  )
}

export function RequestPreviewModal(): React.JSX.Element {
  const sessionId = useStore((s) => s.previewSessionId)
  const setPreview = useStore((s) => s.setPreview)
  return (
    <Modal
      open={!!sessionId}
      onClose={() => setPreview(null)}
      width={880}
      title="Próxima request"
      subtitle="Exatamente o que será enviado na próxima chamada ao modelo (API key mascarada)."
    >
      {sessionId && <PreviewBody key={sessionId} sessionId={sessionId} />}
    </Modal>
  )
}
