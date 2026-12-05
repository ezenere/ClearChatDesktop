// Navegação lateral de Configurações (lógica PURA — sem React/DOM; testada em e2e/settingsNav.test.ts):
// grupos e ordem das abas, índice de palavras-chave por aba e a busca "Procurar" — que também acha as
// subpáginas de cada aba (lib/settingsPages.ts: "whitelist" → Aprovações › Listas).
import type { SettingsTab, SettingsTarget } from '../store'
import { navHit, normalizeSearch, type PageShape } from './pageTree'
import { SETTINGS_PAGES } from './settingsPages'

export { normalizeSearch }

/** Subpágina de uma aba achada pela busca (ex.: Áudio › Modelos locais). */
export interface SettingsNavSub {
  /** Destino de `setSettingsOpen` (ex.: 'audio/local'). */
  target: SettingsTarget
  /** Caminho dentro da aba ("Listas › Comandos"). */
  label: string
}

export interface SettingsNavItem {
  id: SettingsTab
  /** Rótulo (e nome acessível do botão — os testes e2e clicam por ele, `exact: true`). */
  label: string
  /** Título da página quando difere do rótulo (ex.: "Conectores · Servidores MCP"). */
  title?: string
  /**
   * Termos das configurações da PRÓPRIA página da aba (minúsculas; acentos são ignorados). Os das
   * subpáginas ficam nelas (lib/settingsPages.ts).
   */
  keywords: string[]
}

export interface SettingsNavGroup {
  id: 'general' | 'agent' | 'connections'
  label: string
  items: SettingsNavItem[]
}

// Geral: o que vale para o uso do dia a dia (padrões do Novo chat, personas escolhidas nele, voz).
// Agente: o que o agente pode fazer e saber (aprovações das tools, memória, skills, web).
// Conexões: com quem o app fala (endpoints de modelo/voz e a conta de sync).
export const SETTINGS_NAV: SettingsNavGroup[] = [
  {
    id: 'general',
    label: 'Geral',
    items: [
      {
        id: 'defaults',
        label: 'Novos chats',
        keywords: ['persona padrão', 'modelo padrão', 'pasta de trabalho', 'diretório', 'padrões']
      },
      {
        id: 'presets',
        label: 'Personas',
        keywords: [
          'preset',
          'perfil',
          'nova persona',
          'duplicar',
          'ícone',
          'modelo',
          'raciocínio',
          'parâmetros',
          'system prompt',
          'tools',
          'ferramentas',
          'diretório raiz',
          'sandbox',
          'assinatura',
          'compactação',
          'janela de contexto',
          'voz da persona'
        ]
      },
      {
        id: 'appearance',
        label: 'Aparência',
        keywords: [
          'tema',
          'modo escuro',
          'modo claro',
          'cores',
          'cor do tema',
          'fundo tingido',
          'balões',
          'visual'
        ]
      },
      {
        id: 'audio',
        label: 'Áudio',
        keywords: ['microfone', 'idioma do ditado', 'idioma', 'voz', 'áudio', 'este dispositivo']
      }
    ]
  },
  {
    id: 'agent',
    label: 'Agente',
    items: [
      {
        id: 'approvals',
        label: 'Aprovações',
        keywords: [
          'sempre permitir',
          'perguntar',
          'comandos',
          'processos',
          'terminal',
          'shell',
          'páginas',
          'busca web',
          'escrever arquivo',
          'editar arquivo',
          'enviar para chat',
          'subagente',
          'delegar',
          'gravar memória',
          'agendamentos',
          'aceitar edições dentro da raiz',
          'segurança',
          'permissões'
        ]
      },
      {
        id: 'memory',
        label: 'Memórias',
        keywords: [
          'memória',
          'coleções',
          'categorias',
          'detalhes',
          'resumo',
          'tópicos',
          'fixar',
          'sempre carregar',
          'lembrar'
        ]
      },
      {
        id: 'skills',
        label: 'Skills',
        keywords: [
          'habilidades',
          'skill.md',
          'pastas de skills',
          'adicionar pasta',
          'reescanear',
          'precedência',
          'abrir pasta',
          '.claude/skills'
        ]
      },
      {
        id: 'mcp',
        label: 'Conectores',
        title: 'Conectores · Servidores MCP',
        keywords: [
          'mcp',
          'model context protocol',
          'conector',
          'servidor mcp',
          'oauth',
          'stdio',
          'http',
          'ferramentas externas',
          'ativar neste computador'
        ]
      },
      {
        id: 'web',
        label: 'Pesquisa na web',
        keywords: [
          'buscadores',
          'busca',
          'search',
          'internet',
          'duckduckgo',
          'brave',
          'resultados',
          'intervalo entre pesquisas',
          'user-agent'
        ]
      },
      {
        id: 'maps',
        label: 'Tempo e mapas',
        keywords: [
          'previsão do tempo',
          'clima',
          'weather',
          'open-meteo',
          'lugares próximos',
          'openstreetmap',
          'google',
          'agent tools'
        ]
      }
    ]
  },
  {
    id: 'connections',
    label: 'Conexões',
    items: [
      {
        id: 'providers',
        label: 'Provedores',
        keywords: [
          'api key',
          'chave de api',
          'base url',
          'endpoint',
          'openrouter',
          'openai',
          'anthropic',
          'elevenlabs',
          'headers',
          'servidor local'
        ]
      },
      {
        id: 'account',
        label: 'Conta',
        keywords: [
          'sync',
          'sincronização',
          'sincronizar',
          'nuvem',
          'login',
          'entrar',
          'criar conta',
          'servidor',
          'desbloquear',
          'bloquear',
          'sair'
        ]
      }
    ]
  }
]

export const SETTINGS_NAV_ITEMS: SettingsNavItem[] = SETTINGS_NAV.flatMap((g) => g.items)

export function settingsNavItem(id: SettingsTab): SettingsNavItem {
  return SETTINGS_NAV_ITEMS.find((i) => i.id === id) ?? SETTINGS_NAV_ITEMS[0]
}

/** Árvore de páginas da aba (raiz = a aba; filhos = lib/settingsPages.ts). */
export function settingsTabShape(id: SettingsTab): PageShape {
  const item = settingsNavItem(id)
  return {
    id,
    title: item.title ?? item.label,
    keywords: item.keywords,
    children: SETTINGS_PAGES[id]
  }
}

/** Destino de `setSettingsOpen` de um caminho dentro da aba (`['lists']` → `approvals/lists`). */
export function settingsTarget(tab: SettingsTab, path: readonly string[]): SettingsTarget {
  return (path.length ? `${tab}/${path.join('/')}` : tab) as SettingsTarget
}

export interface SettingsNavMatch {
  item: SettingsNavItem
  /** 5 = título começa com a busca, 4 = contém; 3/2/1 = palavra-chave igual/prefixo/contém. */
  score: number
  /** O que casou, mostrado sob o item: a subpágina ("Listas › Comandos") e/ou a palavra-chave. */
  keyword?: string
  /** A busca casou numa subpágina: clicar abre ela (ex.: 'audio/local'). */
  sub?: SettingsNavSub
}

export interface SettingsNavFilter {
  /** Grupos na ordem original, só com os itens que casam (grupos vazios somem). */
  groups: { group: SettingsNavGroup; matches: SettingsNavMatch[] }[]
  /** Melhor resultado (o que o Enter abre): maior `score`; empate → ordem da barra. */
  best: SettingsNavItem | null
  /** Subpágina do melhor resultado (quando quem casou foi ela). */
  bestSub: SettingsNavSub | null
  total: number
}

function matchItem(item: SettingsNavItem, query: string): SettingsNavMatch | null {
  const hit = navHit(settingsTabShape(item.id), query, item.keywords)
  if (!hit) return null
  const sub = hit.sub
    ? { target: settingsTarget(item.id, hit.sub.path), label: hit.sub.label }
    : undefined
  return {
    item,
    score: hit.score,
    ...(hit.keyword ? { keyword: hit.keyword } : {}),
    ...(sub ? { sub } : {})
  }
}

/** Filtra a barra lateral pela busca "Procurar" (abas e subpáginas, sem acento/caixa). */
export function filterSettingsNav(query: string): SettingsNavFilter {
  const has = normalizeSearch(query) !== ''
  const groups = SETTINGS_NAV.map((group) => ({
    group,
    matches: has
      ? group.items.flatMap((it) => matchItem(it, query) ?? [])
      : group.items.map((item) => ({ item, score: 0 }))
  })).filter((g) => g.matches.length)
  // empate no título: a aba ("pro" → Provedores) vence a subpágina de outra (Listas › Processos);
  // empate em palavra-chave: a ordem da barra
  const rank = (m: SettingsNavMatch): number =>
    m.score * 10 - (m.score >= 4 && m.sub ? m.sub.target.split('/').length - 1 : 0)
  let best: SettingsNavMatch | null = null
  for (const g of groups) for (const m of g.matches) if (!best || rank(m) > rank(best)) best = m
  return {
    groups,
    best: has ? (best?.item ?? null) : null,
    bestSub: has ? (best?.sub ?? null) : null,
    total: groups.reduce((n, g) => n + g.matches.length, 0)
  }
}
