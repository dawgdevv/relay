import type { GraphNode } from './node.js'
import { getNodes } from './store.js'

/** All live Tier 1 nodes (one per role). */
export function getLiveNodes(): GraphNode[] {
  return getNodes().filter((n) => n.tier === 1 && !n.supersededBy)
}

/** Live Tier 1 node for a specific role, or undefined. */
export function getLiveNodeForRole(role: string): GraphNode | undefined {
  return getLiveNodes().find((n) => n.role === role)
}

/** Tier 2 (recent) nodes — all roles. */
export function getRecentNodes(): GraphNode[] {
  return getNodes().filter((n) => n.tier === 2)
}

/** Tier 3 (archive) nodes for a specific role in reverse chronological order. */
export function getArchivedNodes(role: string): GraphNode[] {
  return getNodes()
    .filter((n) => n.tier === 3 && n.role === role)
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** Full history (Tier 2 + Tier 3) for a role, newest first. */
export function getHistoryForRole(role: string): GraphNode[] {
  return getNodes()
    .filter((n) => (n.tier === 2 || n.tier === 3) && n.role === role)
    .sort((a, b) => b.createdAt - a.createdAt)
}

export interface Conflict {
  file: string
  roles: string[]
  nodeIds: string[]
}

/**
 * Structural conflict detection: two live Tier 1 nodes listing the same file
 * in filesChanged = conflict. No LLM needed.
 */
export function findConflicts(nodes?: GraphNode[]): Conflict[] {
  const live = nodes ?? getLiveNodes()
  const fileToRoles = new Map<string, { role: string; nodeId: string }[]>()

  for (const node of live) {
    for (const file of node.filesChanged) {
      const existing = fileToRoles.get(file) ?? []
      existing.push({ role: node.role, nodeId: node.id })
      fileToRoles.set(file, existing)
    }
  }

  const conflicts: Conflict[] = []
  for (const [file, entries] of fileToRoles.entries()) {
    if (entries.length > 1) {
      conflicts.push({
        file,
        roles: entries.map((e) => e.role),
        nodeIds: entries.map((e) => e.nodeId),
      })
    }
  }
  return conflicts
}
