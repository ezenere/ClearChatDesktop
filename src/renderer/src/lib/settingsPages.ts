// Subpáginas de cada aba das Configurações (formato puro — ids, títulos e termos da busca; o
// conteúdo vem de cada aba em `components/`). Páginas dinâmicas (uma persona, uma coleção, um
// provedor, um conector, uma pasta de skills) não entram aqui: a busca acha a aba e a lista.
// Ver lib/pageTree.ts.
import type { PageShape } from './pageTree'
import type { SettingsTab } from '../store'

type Pages = readonly PageShape[]

const DEFAULTS: Pages = [
  {
    id: 'prompt',
    title: 'System prompt padrão',
    keywords: ['system prompt', 'prompt do sistema', 'instruções', 'restaurar padrão']
  },
  {
    id: 'title',
    title: 'Título automático',
    keywords: [
      'título automático',
      'modelo para o título',
      'prompt de geração',
      'limite de tokens',
      'usar as memórias',
      'tokens de pensamento'
    ]
  }
]

const AUDIO: Pages = [
  {
    id: 'dictation',
    title: 'Ditado',
    keywords: [
      'push-to-talk',
      'ptt',
      'tecla',
      'nível de ativação',
      'parar por silêncio',
      'silêncio que encerra a gravação',
      'gravação'
    ]
  },
  {
    id: 'stt',
    title: 'Transcrição',
    keywords: [
      'stt',
      'voz → texto',
      'transcrição',
      'parciais ao vivo',
      'final rápida',
      'motor local nas parciais',
      'reserva'
    ]
  },
  {
    id: 'tts',
    title: 'Fala',
    keywords: [
      'tts',
      'texto → voz',
      'elevenlabs',
      'voz',
      'testar voz',
      'clipes de voz',
      'streaming por websocket',
      'estabilidade',
      'velocidade da voz',
      'formato de saída'
    ]
  },
  {
    id: 'local',
    title: 'Modelos locais',
    keywords: [
      'modelos locais',
      'offline',
      'gpu',
      'modo avançado',
      'kokoro',
      'whisper',
      'whisper.cpp',
      'vosk',
      'nemotron',
      'xtts',
      'omnivoice',
      'vibevoice',
      'qwen3-tts',
      'runtime',
      'minhas vozes',
      'baixar modelo'
    ]
  },
  {
    id: 'call',
    title: 'Chamada de voz',
    keywords: [
      'chamada de voz disponível',
      'modelo da chamada',
      'o agente pode encerrar a chamada',
      'parâmetros da chamada'
    ],
    children: [
      {
        id: 'turn',
        title: 'Fim da sua vez de falar',
        keywords: [
          'fim de turno adaptativo',
          'especular pela api',
          'silêncio que encerra a fala',
          'fala completa',
          'afirmação',
          'fala inacabada'
        ]
      },
      {
        id: 'barge',
        title: 'Falar por cima da resposta',
        keywords: [
          'volume ao falar por cima',
          'abaixar a voz',
          'interromper',
          'interromper com palavras',
          'volume volta'
        ]
      },
      {
        id: 'fillers',
        title: 'Preâmbulos',
        keywords: ['preâmbulos', 'fillers', 'espera do preâmbulo', 'editar os preâmbulos']
      },
      {
        id: 'waiting',
        title: 'Frases de espera',
        keywords: ['frases de demora', 'manter viva', 'obrigado por aguardar', 'frases de espera']
      },
      {
        id: 'tool-phrases',
        title: 'Frases de ferramenta',
        keywords: ['frases de ferramenta', 'vou pesquisar isso']
      },
      {
        id: 'tags',
        title: 'Tags de voz',
        keywords: ['tags de voz', 'instrução das tags', 'risos', 'sussurra', 'elevenlabs v3']
      }
    ]
  }
]

const APPROVALS: Pages = [
  {
    id: 'smart',
    title: 'Smart-Approve',
    keywords: [
      'smart-approve',
      'juiz',
      'descrição do ambiente',
      'máx. de tokens da resposta do juiz',
      'padrões globais',
      'padrões do juiz'
    ],
    children: [
      {
        id: 'capture',
        title: 'Coleta de contexto',
        keywords: [
          'coleta automática de contexto',
          'modelo do resumo',
          'resumidor',
          'falas do agente',
          'cache do prompt'
        ],
        children: [
          {
            id: 'prompts',
            title: 'Prompts do resumidor',
            keywords: ['prompt do resumo', 'template da mensagem', 'prompt da derivação']
          }
        ]
      }
    ]
  },
  {
    id: 'lists',
    title: 'Listas',
    keywords: ['whitelist', 'blacklist', 'listas', 'permitidos', 'bloqueados', 'testar'],
    children: [
      { id: 'commands', title: 'Comandos', keywords: ['shell', 'terminal', 'testar comando'] },
      { id: 'processes', title: 'Processos', keywords: ['shell', 'background', 'segundo plano'] },
      { id: 'pages', title: 'Páginas', keywords: ['urls', 'domínios', 'browse_url', 'testar url'] }
    ]
  }
]

const SKILLS: Pages = [
  {
    id: 'cloud',
    title: 'Skills na nuvem',
    keywords: ['nuvem', 'baixar todas', 'sincronizar skills', 'remover da nuvem']
  }
]

const MCP: Pages = [
  {
    id: 'new',
    title: 'Novo conector',
    keywords: ['adicionar conector', 'formulário', 'comando', 'url', 'cabeçalhos', 'login oauth']
  },
  {
    id: 'import',
    title: 'Importar conectores',
    keywords: ['importar', 'claude desktop', 'claude code', 'cursor', 'json', 'mcpservers']
  }
]

const WEB: Pages = [
  {
    id: 'brave-api',
    title: 'Brave Search API',
    keywords: ['brave', 'chave de api', 'resultados por pesquisa', 'testar']
  },
  {
    id: 'exa',
    title: 'Exa',
    keywords: ['exa', 'chave de api', 'resultados por pesquisa', 'testar']
  },
  {
    id: 'tavily',
    title: 'Tavily',
    keywords: ['tavily', 'profundidade', 'chave de api', 'resultados por pesquisa', 'testar']
  }
]

const MAPS: Pages = [
  {
    id: 'google',
    title: 'Chave do Google Maps',
    keywords: ['google maps platform', 'chave do google', 'api key', 'testar chave', 'faturamento']
  }
]

const PROVIDERS: Pages = [
  {
    id: 'new',
    title: 'Novo provedor',
    keywords: ['adicionar provedor', 'testar conexão']
  }
]

const ACCOUNT: Pages = [
  {
    id: 'devices',
    title: 'Dispositivos',
    keywords: ['dispositivos', 'host', 'desconectar', 'controle remoto', 'renomear dispositivo']
  },
  {
    id: 'notifications',
    title: 'Notificações no celular',
    keywords: ['notificações', 'push', 'avisar no celular', 'ausente']
  },
  {
    id: 'mcp',
    title: 'Assistente externo (MCP)',
    keywords: ['mcp', 'claude', 'duet', 'conector', 'assistente externo', 'chave de acesso']
  },
  {
    id: 'security',
    title: 'Segurança',
    keywords: [
      'senha',
      'trocar senha de criptografia',
      'chave de recuperação',
      'chaveiro',
      'segurança'
    ]
  }
]

/** Subpáginas fixas de cada aba (a raiz da árvore é a própria aba). */
export const SETTINGS_PAGES: Record<SettingsTab, Pages> = {
  defaults: DEFAULTS,
  appearance: [],
  presets: [],
  audio: AUDIO,
  approvals: APPROVALS,
  memory: [],
  skills: SKILLS,
  mcp: MCP,
  web: WEB,
  maps: MAPS,
  providers: PROVIDERS,
  account: ACCOUNT
}
