// Páginas das configurações do chat e do editor de persona (2026-12-04): uma árvore só, as duas
// telas preenchem o conteúdo (components/config/ConfigPages.tsx). Páginas que só existem num dos
// lados (Geral e Índice da sessão no chat; Persona de origem e Contexto só no chat) somem do outro
// pelo `buildPages`. Formato puro — ids, títulos e termos da busca (ver lib/pageTree.ts).
import { navHit, normalizeSearch, type PageShape } from './pageTree'

export type ConfigTab = 'general' | 'model' | 'chat' | 'tools' | 'memory' | 'voice'

/** `general` só existe no chat (a persona tem o próprio cabeçalho). */
export const CONFIG_TABS: readonly ConfigTab[] = [
  'general',
  'model',
  'chat',
  'tools',
  'memory',
  'voice'
]

/** Só no chat: título, informações e apagar. É onde "Propriedades" e o ⚙ abrem. */
const GENERAL: PageShape = {
  id: 'general',
  title: 'Geral',
  keywords: [
    'título',
    'renomear',
    'nome do chat',
    'gerar título',
    'apagar chat',
    'excluir chat',
    'informações',
    'criado em',
    'id do chat'
  ]
}

const MODEL: PageShape = {
  id: 'model',
  title: 'Modelo',
  keywords: ['modelo', 'raciocínio', 'reasoning effort', 'esforço', 'system prompt', 'prompt'],
  children: [
    {
      id: 'params',
      title: 'Parâmetros',
      keywords: [
        'temperature',
        'temperatura',
        'top_p',
        'top_k',
        'max_tokens',
        'tokens de saída',
        'frequency penalty',
        'presence penalty',
        'seed'
      ]
    },
    {
      id: 'request',
      title: 'Cache e corpo da request',
      keywords: ['token caching', 'cache', 'cache_control', 'body extra', 'json', 'request']
    }
  ]
}

const CHAT: PageShape = {
  id: 'chat',
  title: 'Chat',
  keywords: [
    'persona de origem',
    'salvar como persona',
    'voltar a herdar',
    'contexto em uso',
    'compactar agora',
    'diretório raiz',
    'pasta'
  ],
  children: [
    {
      id: 'compaction',
      title: 'Janela e compactação',
      keywords: [
        'janela de contexto',
        'compactação',
        'compactar automaticamente',
        'sugerir compactação',
        'prompt de compactação'
      ]
    },
    {
      id: 'root',
      title: 'Raiz e ambiente',
      keywords: [
        'confinar à raiz',
        'sandbox',
        'bwrap',
        'caminho dos anexos',
        'cópia dos anexos',
        'anexos para as tools',
        'bloco de ambiente',
        'ambiente no prompt'
      ]
    },
    {
      id: 'signature',
      title: 'Assinatura do app',
      keywords: ['assinatura', 'user-agent', 'identificação do app']
    }
  ]
}

const TOOLS: PageShape = {
  id: 'tools',
  title: 'Tools',
  keywords: ['ferramentas'],
  children: [
    {
      id: 'list',
      title: 'Ferramentas',
      keywords: [
        'ligar ferramenta',
        'shell',
        'arquivos',
        'web',
        'também no celular',
        'completa',
        'carregada'
      ]
    },
    {
      id: 'skills',
      title: 'Skills',
      keywords: ['skills', 'prompt de apoio', 'list_skills'],
      children: [
        {
          id: 'settings',
          title: 'Ajustes das skills',
          keywords: ['skills ativas', 'skills nos subagentes', 'prompt de apoio das skills']
        }
      ]
    },
    {
      id: 'mcp',
      title: 'Conectores',
      keywords: ['mcp', 'conectores', 'servidores'],
      children: [
        {
          id: 'details',
          title: 'Ajustes dos conectores',
          keywords: ['tools do conector', 'instruções do servidor', 'conectores nos subagentes']
        }
      ]
    },
    {
      id: 'subagents',
      title: 'Subagentes',
      keywords: ['subagentes', 'system prompt dos subagentes']
    },
    {
      id: 'approvals',
      title: 'Aprovações',
      keywords: ['aprovação', 'perguntar', 'aprovar sempre', 'aceitar edições', 'modo de aprovação']
    },
    {
      id: 'smart',
      title: 'Smart-Approve',
      keywords: ['juiz', 'modelo do juiz', 'smart-approve', 'cache do juiz', 'pensamento do juiz'],
      children: [
        {
          id: 'context',
          title: 'Ambiente e contexto',
          keywords: [
            'descrição do ambiente',
            'contexto capturado',
            'coleta de contexto',
            'resumidor'
          ]
        },
        {
          id: 'advanced',
          title: 'Avançado',
          keywords: ['rótulos', 'histórico enviado', 'máx. de tokens do juiz'],
          children: [
            {
              id: 'prompt',
              title: 'Prompt do juiz',
              keywords: ['prompt do juiz', 'template', 'prompt personalizado']
            }
          ]
        },
        {
          id: 'test',
          title: 'Testar',
          keywords: ['testar juiz', 'chamada de exemplo']
        }
      ]
    },
    {
      id: 'sending',
      title: 'Envio e limites',
      keywords: [
        'tools compactadas',
        'tool_search',
        'busca nativa',
        'tools nativas',
        'texto das tools',
        'saída máx. por ferramenta',
        'salvar em arquivo'
      ]
    }
  ]
}

const MEMORY: PageShape = {
  id: 'memory',
  title: 'Memória',
  keywords: ['memória', 'coleções', 'ler', 'gravar', 'memória nos subagentes'],
  children: [
    {
      id: 'instructions',
      title: 'Instruções no prompt',
      keywords: ['instruções de memória', 'texto de ajuda']
    },
    {
      id: 'extraction',
      title: 'Extração',
      keywords: ['extração automática', 'extrair agora', 'modelo da extração', 'prompt da extração']
    },
    {
      id: 'index',
      title: 'Índice da sessão',
      keywords: ['snapshot', 'índice', 'atualizar índice']
    }
  ]
}

const VOICE: PageShape = {
  id: 'voice',
  title: 'Voz',
  keywords: ['voz', 'áudio'],
  children: [
    { id: 'tts', title: 'Fala', keywords: ['tts', 'texto → voz', 'voz da persona'] },
    { id: 'stt', title: 'Transcrição', keywords: ['stt', 'voz → texto', 'transcrição'] },
    {
      id: 'call',
      title: 'Chamada de voz',
      keywords: ['chamada', 'telefone', 'modelo da chamada', 'encerrar a chamada'],
      children: [
        {
          id: 'prompt',
          title: 'Prompt na chamada',
          keywords: ['prompt do modo voz', 'complementar', 'substituto']
        },
        { id: 'tags', title: 'Tags de voz', keywords: ['tags de voz', 'risos', 'sussurra'] },
        {
          id: 'phrases',
          title: 'Preâmbulos e frases',
          keywords: ['preâmbulos', 'frases de ferramenta', 'fillers']
        },
        { id: 'tools', title: 'Tools na chamada', keywords: ['tools próprias na chamada'] }
      ]
    }
  ]
}

/** As partes (barra lateral do modal do chat; linhas da página da persona — sem Geral). */
export const CONFIG_PAGES: Record<ConfigTab, PageShape> = {
  general: GENERAL,
  model: MODEL,
  chat: CHAT,
  tools: TOOLS,
  memory: MEMORY,
  voice: VOICE
}

/** A árvore inteira (raiz = a persona ou o chat). */
export const CONFIG_ROOT: PageShape = {
  id: '',
  title: 'Configurações',
  children: CONFIG_TABS.map((t) => CONFIG_PAGES[t])
}

/**
 * Seção antiga do painel (`data-section`, destino de `focusConfig`) → página. `contexto` e `raiz`
 * ficam na própria página do Chat.
 */
export const SECTION_PAGE: Record<string, readonly string[]> = {
  modelo: ['model'],
  contexto: ['chat'],
  'contexto-janela': ['chat', 'compaction'],
  raiz: ['chat'],
  aprovacoes: ['tools', 'approvals'],
  'smart-approve': ['tools', 'smart'],
  skills: ['tools', 'skills'],
  'skills-subagentes': ['tools', 'skills', 'settings'],
  conectores: ['tools', 'mcp'],
  'mcp-subagentes': ['tools', 'mcp', 'details'],
  memoria: ['memory'],
  'memoria-subagentes': ['memory'],
  'voice-call': ['voice', 'call']
}

export interface ConfigNavItem {
  id: ConfigTab
  label: string
  keywords: readonly string[]
}

export interface ConfigNavFilter {
  groups: {
    group: { id: string; label: string }
    matches: {
      item: ConfigNavItem
      score: number
      keyword?: string
      /** Subpágina achada: destino `tab/sub/...` de `setChatConfigPath`. */
      sub?: { target: string; label: string }
    }[]
  }[]
  best: ConfigNavItem | null
  bestSub: { target: string; label: string } | null
  total: number
}

const CONFIG_NAV_ITEMS: ConfigNavItem[] = CONFIG_TABS.map((id) => ({
  id,
  label: CONFIG_PAGES[id].title,
  keywords: CONFIG_PAGES[id].keywords ?? []
}))

/** Barra lateral das configurações do chat: as seis partes e a busca (que acha subpáginas). */
export function filterConfigNav(
  query: string,
  /** Abas escondidas (chat remoto: a Voz — §8.6 "Ambiente do host"). */
  hidden: readonly ConfigTab[] = []
): ConfigNavFilter {
  const has = normalizeSearch(query) !== ''
  const items = hidden.length
    ? CONFIG_NAV_ITEMS.filter((i) => !hidden.includes(i.id as ConfigTab))
    : CONFIG_NAV_ITEMS
  const matches = items.flatMap((item) => {
    if (!has) return [{ item, score: 0 }]
    const hit = navHit(CONFIG_PAGES[item.id], query)
    if (!hit) return []
    return [
      {
        item,
        score: hit.score,
        ...(hit.keyword ? { keyword: hit.keyword } : {}),
        ...(hit.sub
          ? { sub: { target: [item.id, ...hit.sub.path].join('/'), label: hit.sub.label } }
          : {})
      }
    ]
  })
  let best: (typeof matches)[number] | null = null
  for (const m of matches) if (!best || m.score > best.score) best = m
  return {
    groups: matches.length ? [{ group: { id: 'chat', label: 'Este chat' }, matches }] : [],
    best: has ? (best?.item ?? null) : null,
    bestSub: has && best && 'sub' in best ? (best.sub ?? null) : null,
    total: matches.length
  }
}
