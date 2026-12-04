// Estado do sync de skills (contexto sem JSX): o provedor e os controles moram em CloudSkills.tsx; a
// árvore de Configurações → Skills lê daqui se a nuvem está pronta e quantas skills há nela.
import { createContext, useContext } from 'react'
import type { CloudSkill } from '@shared/sync'

export interface SkillSyncState {
  ready: boolean
  tracked: Set<string>
  cloud: CloudSkill[]
  reload: () => Promise<void>
}

export const SkillSyncCtx = createContext<SkillSyncState>({
  ready: false,
  tracked: new Set(),
  cloud: [],
  reload: async () => {}
})

/** Sync de skills (dentro de `SkillSyncProvider`). */
export const useSkillSync = (): SkillSyncState => useContext(SkillSyncCtx)
