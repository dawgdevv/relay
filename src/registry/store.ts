import Conf from 'conf'
import os from 'os'
import path from 'path'

export interface SessionEntry {
  port: number
  pid: number
  sessionId: string
  directory: string
  startedAt: string
  lastCompacted: string | null
}

export interface InjectionLogEntry {
  timestamp: string
  fromRole: string
  toRole: string
  nodeId: string
  type: 'compaction' | 'watchlist-alert' | 'conflict-alert'
}

export interface RelayRegistry {
  sessions: Record<string, SessionEntry>
  connections: Array<{ from: string; to: string }>
  watchlist: string[]
  injectionLog: InjectionLogEntry[]
}

const RELAY_DIR = path.join(os.homedir(), '.relay')

let _store: Conf<RelayRegistry> | null = null

function getStore(): Conf<RelayRegistry> {
  if (!_store) {
    _store = new Conf<RelayRegistry>({
      cwd: RELAY_DIR,
      configName: 'sessions',
      defaults: {
        sessions: {},
        connections: [],
        watchlist: [],
        injectionLog: [],
      },
    })
  }
  return _store
}

export function getRegistry(): RelayRegistry {
  return getStore().store
}

export function setRegistry(registry: RelayRegistry): void {
  getStore().store = registry
}

export function getSession(role: string): SessionEntry | undefined {
  return getStore().get('sessions')[role]
}

export function setSession(role: string, entry: SessionEntry): void {
  const store = getStore()
  const sessions = { ...store.get('sessions') }
  sessions[role] = entry
  store.set('sessions', sessions)
}

export function removeSession(role: string): void {
  const store = getStore()
  const sessions = { ...store.get('sessions') }
  delete sessions[role]
  store.set('sessions', sessions)
}

export function getAllRoles(): string[] {
  return Object.keys(getStore().get('sessions'))
}

export function addConnection(from: string, to: string): void {
  const store = getStore()
  const connections = [...store.get('connections')]
  const exists = connections.some((c) => c.from === from && c.to === to)
  if (!exists) {
    connections.push({ from, to })
    store.set('connections', connections)
  }
}

export function getConnections(): Array<{ from: string; to: string }> {
  return getStore().get('connections')
}

export function logInjection(entry: InjectionLogEntry): void {
  const store = getStore()
  const log = [...store.get('injectionLog'), entry]
  if (log.length > 500) log.splice(0, log.length - 500)
  store.set('injectionLog', log)
}

export function updateSessionId(role: string, sessionId: string): void {
  const store = getStore()
  const sessions = { ...store.get('sessions') }
  if (sessions[role]) {
    sessions[role] = { ...sessions[role], sessionId }
    store.set('sessions', sessions)
  }
}

export function updateLastCompacted(role: string): void {
  const store = getStore()
  const sessions = { ...store.get('sessions') }
  if (sessions[role]) {
    sessions[role] = { ...sessions[role], lastCompacted: new Date().toISOString() }
    store.set('sessions', sessions)
  }
}
