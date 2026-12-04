// Seções "achatadas" (2026-12-04): dentro das páginas aninhadas (configurações do chat e editor de
// persona) as peças do antigo painel não recolhem mais — a subpágina faz o papel do recolher. O
// `CollapsibleSection` lê este contexto e mostra o conteúdo aberto, com ou sem o título (ver
// components/panel/fields.tsx).
import { createContext, useContext } from 'react'

export interface FlatSections {
  /** Mostra o título de cada seção (página com mais de uma). Sem ele, os ícones do cabeçalho da
   *  seção (↺, (?), (i), avisos) vão para o cabeçalho da página. */
  titles?: boolean
  /** Com `titles`: seções sem título (a 1ª de uma página com o mesmo nome — Modelo › Modelo). */
  untitled?: readonly string[]
  /** Ids das seções (nível `section`) desta página; as outras somem. */
  only?: readonly string[]
  /** Ids (seção ou sub) que somem aqui — viraram subpáginas. */
  hide?: readonly string[]
  /** Subs que SÃO a página (sem subtítulo; os ícones vão para o cabeçalho da página). */
  pages?: readonly string[]
}

export const FlatSectionsCtx = createContext<FlatSections | null>(null)

export const useFlatSections = (): FlatSections | null => useContext(FlatSectionsCtx)
