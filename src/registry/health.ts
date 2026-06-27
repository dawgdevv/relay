import { createOpencodeClient } from '@opencode-ai/sdk'
import chalk from 'chalk'
import { getRegistry, removeSession } from './store.js'

export function makeClient(port: number) {
  return createOpencodeClient({ baseUrl: `http://localhost:${port}` })
}

export async function pingHealth(port: number): Promise<boolean> {
  try {
    const client = makeClient(port)
    await client.session.list()
    return true
  } catch {
    return false
  }
}

export async function waitForHealth(port: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await pingHealth(port)) return true
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

export async function reconcileRegistry(): Promise<void> {
  const registry = getRegistry()
  const roles = Object.keys(registry.sessions)

  for (const role of roles) {
    const entry = registry.sessions[role]
    const alive = await pingHealth(entry.port)
    if (!alive) {
      console.log(chalk.yellow(`  [reconcile] removing stale session: ${role} (port ${entry.port})`))
      removeSession(role)
    }
  }
}
