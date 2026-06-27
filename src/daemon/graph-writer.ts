/**
 * Graph writer — two update mechanisms for V1 sidecar:
 *
 * 1. updateTurnNode(role, sessionId, files, lastTurnText)
 *    Called on session.idle. Updates live Tier 1 node with changed files
 *    and any notable content from the last turn. Log only in Phase 4.
 *
 * 2. writeCompactionNode(role, sessionId, parsedSummary, peerAwareness)
 *    Called on session.compacted. Supersedes old Tier 1 node, writes new
 *    one with full structured content. Log only in Phase 4.
 *
 * Supersede-before-inject ordering is enforced here. The old node must be
 * marked superseded BEFORE the new node is ever injected into peer sessions.
 */

import chalk from 'chalk'
import { getNodes, setNodes } from '../graph/store.js'
import { createNode, supersede, promoteStaleToTier3 } from '../graph/node.js'
import { parseCompactionSummary, buildPeerAwareness } from '../graph/parser.js'
import { getLiveNodeForRole, getLiveNodes, findConflicts } from '../graph/query.js'
import type { GraphNode } from '../graph/node.js'
import type { FileDiff } from '@opencode-ai/sdk'

/**
 * Loop guard: skip processing if the session's last turn was a Relay injection.
 * Returns true if the last message text starts with '[Relay'.
 */
export function isRelayInjectedTurn(lastMessageText: string): boolean {
  return lastMessageText.trimStart().startsWith('[Relay')
}

/**
 * Phase 4a: Turn-level update on session.idle.
 * Merges changed files into the live Tier 1 node for this role.
 * Creates a new Tier 1 node if none exists.
 */
export function updateTurnNode(
  role: string,
  sessionId: string,
  port: number,
  diffs: FileDiff[],
  lastTurnText: string
): void {
  const files = diffs.map((d) => d.file)
  let nodes = promoteStaleToTier3(getNodes())

  let liveNode = nodes.find((n) => n.role === role && n.tier === 1 && !n.supersededBy)

  if (!liveNode) {
    // First turn for this role — create a blank Tier 1 node
    liveNode = createNode(role, sessionId, port)
    nodes = [...nodes, liveNode]
    console.log(chalk.dim(`  [graph] created new Tier 1 node for ${role}: ${liveNode.id}`))
  }

  // Merge changed files (deduplicate)
  const mergedFiles = Array.from(new Set([...liveNode.filesChanged, ...files]))

  // Extract notable content from last turn (non-empty lines not starting with [Relay)
  const notableLines = lastTurnText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('[Relay'))
    .slice(0, 2)

  const newWorkDone =
    notableLines.length > 0
      ? Array.from(new Set([...liveNode.workDone, ...notableLines])).slice(-20)
      : liveNode.workDone

  const updatedNode: GraphNode = {
    ...liveNode,
    filesChanged: mergedFiles,
    workDone: newWorkDone,
    lastActivity: Date.now(),
  }

  nodes = nodes.map((n) => (n.id === liveNode!.id ? updatedNode : n))
  setNodes(nodes)

  console.log(
    chalk.dim(
      `  [graph] turn update for ${chalk.cyan(role)}: ` +
        `+${files.length} files → total ${mergedFiles.length} tracked`
    )
  )
  if (files.length > 0) {
    console.log(chalk.dim(`    files: ${files.join(', ')}`))
  }
}

/**
 * Phase 4b: Compaction node writer on session.compacted.
 * Parses the compaction summary, builds peer awareness, supersedes old Tier 1
 * node, writes new Tier 1 node with full structured content.
 *
 * Ordering enforced: supersede BEFORE the new node is returned for injection.
 */
export function writeCompactionNode(
  role: string,
  sessionId: string,
  port: number,
  summaryText: string
): { node: GraphNode; conflicts: ReturnType<typeof findConflicts> } {
  const parsed = parseCompactionSummary(summaryText)

  let nodes = promoteStaleToTier3(getNodes())
  const liveNodes = nodes.filter((n) => n.tier === 1 && !n.supersededBy)
  const peerAwareness = buildPeerAwareness(role, liveNodes)

  // Find current Tier 1 node for this role (may not exist on first compaction)
  const oldNode = liveNodes.find((n) => n.role === role)

  // Create the new Tier 1 node
  const newNode = createNode(role, sessionId, port, {
    ...parsed,
    peerAwareness,
    supersedes: oldNode?.id ?? null,
    createdAt: Date.now(),
    lastActivity: Date.now(),
  })

  // 1. Mark old node as superseded (BEFORE injection — ordering rule)
  if (oldNode) {
    nodes = nodes.map((n) => (n.id === oldNode.id ? supersede(n, newNode.id) : n))
  }

  // 2. Add new Tier 1 node
  nodes = [...nodes, newNode]
  setNodes(nodes)

  // 3. Detect conflicts against the now-updated live nodes
  const freshLiveNodes = nodes.filter((n) => n.tier === 1 && !n.supersededBy)
  const conflicts = findConflicts(freshLiveNodes)

  console.log(chalk.yellow(`  [graph] new Tier 1 node for ${chalk.cyan(role)}: ${newNode.id}`))
  if (oldNode) {
    console.log(chalk.dim(`    superseded: ${oldNode.id} → ${newNode.id}`))
  }
  console.log(chalk.dim(`    goal: ${newNode.goal || '(not structured)'}`))
  console.log(chalk.dim(`    files: ${newNode.filesChanged.join(', ') || '(none)'}`))
  console.log(chalk.dim(`    peerAwareness: ${peerAwareness || '(no peers yet)'}`))

  if (conflicts.length > 0) {
    for (const conflict of conflicts) {
      console.log(
        chalk.red(`  [conflict] ${conflict.file} modified by both: ${conflict.roles.join(' + ')}`)
      )
    }
  }

  return { node: newNode, conflicts }
}

/**
 * Fetch the last turn text from the session's messages.
 * Returns empty string on failure (non-fatal).
 */
export async function getLastTurnText(
  client: { session: { messages: (opts: { path: { id: string } }) => Promise<{ data?: Array<{ info: { role: string; id: string }; parts: Array<{ type: string; text?: string }> }> }> } },
  sessionId: string
): Promise<string> {
  try {
    const { data: messages } = await client.session.messages({ path: { id: sessionId } })
    if (!messages || messages.length === 0) return ''
    // Get the last assistant message
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (msg.info.role === 'assistant') {
        return msg.parts
          .filter((p) => p.type === 'text' && p.text)
          .map((p) => p.text!)
          .join('\n')
          .slice(0, 500)
      }
    }
    return ''
  } catch {
    return ''
  }
}
