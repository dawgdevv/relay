import { randomUUID } from 'crypto'

export type GraphNode = {
  id: string
  role: string
  sessionId: string
  port: number
  createdAt: number
  lastActivity: number

  // populated at compaction — structured sections
  goal: string
  workDone: string[]
  filesChanged: string[]
  decisions: string[]
  remaining: string[]
  peerAwareness: string
  rawSummary: string

  // graph metadata
  tier: 1 | 2 | 3
  supersedes: string | null
  supersededBy: string | null
  propagatedTo: string[]
}

export function createNode(
  role: string,
  sessionId: string,
  port: number,
  partial: Partial<GraphNode> = {}
): GraphNode {
  return {
    id: randomUUID(),
    role,
    sessionId,
    port,
    createdAt: Date.now(),
    lastActivity: Date.now(),
    goal: '',
    workDone: [],
    filesChanged: [],
    decisions: [],
    remaining: [],
    peerAwareness: '',
    rawSummary: '',
    tier: 1,
    supersedes: null,
    supersededBy: null,
    propagatedTo: [],
    ...partial,
  }
}

/**
 * Supersede an existing Tier 1 node: mark it replaced, move to Tier 2.
 * Returns a mutated copy — does NOT write to the graph directly.
 */
export function supersede(oldNode: GraphNode, newNodeId: string): GraphNode {
  return { ...oldNode, tier: 2, supersededBy: newNodeId }
}

/**
 * Promote Tier 2 nodes older than 72 hours to Tier 3.
 * Returns a new array with any promotions applied.
 */
export function promoteStaleToTier3(nodes: GraphNode[]): GraphNode[] {
  const cutoff = Date.now() - 72 * 60 * 60 * 1000
  return nodes.map((n) =>
    n.tier === 2 && n.createdAt < cutoff ? { ...n, tier: 3 as const } : n
  )
}
