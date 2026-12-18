import type { AppDb } from './db.js'
import type { SyncHub } from './sync.js'
import type { startSandbox } from './sandbox.js'

export type LiveProc = {
  projectId: string
  userId: string
  sandbox: ReturnType<typeof startSandbox>
}

export type Ctx = {
  db: AppDb
  hub: SyncHub
  rounds: number
  seed: boolean
  runs: Map<string, LiveProc>
  terminals: Map<string, LiveProc>
  metrics: { runs: number; errors: number }
}
