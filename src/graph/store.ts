/**
 * Atomic reads/writes to ~/.relay/graph.json via conf.
 * Never use fs.writeFile() directly — all writes go through conf's atomic write.
 */
import Conf from 'conf'
import os from 'os'
import path from 'path'
import type { GraphNode } from './node.js'

export interface RelayGraph {
  projectPath: string
  nodes: GraphNode[]
  lastUpdated: number
}

const RELAY_DIR = path.join(os.homedir(), '.relay')

let _store: Conf<RelayGraph> | null = null

function getStore(): Conf<RelayGraph> {
  if (!_store) {
    _store = new Conf<RelayGraph>({
      cwd: RELAY_DIR,
      configName: 'graph',
      defaults: {
        projectPath: process.cwd(),
        nodes: [],
        lastUpdated: 0,
      },
    })
  }
  return _store
}

export function readGraph(): RelayGraph {
  return getStore().store
}

export function writeGraph(graph: RelayGraph): void {
  const store = getStore()
  store.store = { ...graph, lastUpdated: Date.now() }
}

export function getNodes(): GraphNode[] {
  return getStore().get('nodes')
}

export function setNodes(nodes: GraphNode[]): void {
  const store = getStore()
  store.set('nodes', nodes)
  store.set('lastUpdated', Date.now())
}

export function initGraph(projectPath: string): void {
  const store = getStore()
  if (!store.get('projectPath')) {
    store.set('projectPath', projectPath)
  }
}
