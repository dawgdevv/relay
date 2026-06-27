import chalk from 'chalk'
import type { GraphNode } from './node.js'

export interface ParsedSummary {
  goal: string
  workDone: string[]
  filesChanged: string[]
  decisions: string[]
  remaining: string[]
  peerAwareness: string
  rawSummary: string
}

/**
 * Parse a compaction summary text into structured sections.
 * Falls back to rawSummary if the structured sections are missing —
 * the default OpenCode compaction prompt does not produce structured output.
 */
export function parseCompactionSummary(text: string): ParsedSummary {
  const raw = text.trim()

  const extract = (header: string, nextHeaders: string[]): string => {
    const pattern = new RegExp(`${header}:?\\s*\\n?([\\s\\S]*?)(?=${nextHeaders.map((h) => `${h}:`).join('|')}|$)`, 'i')
    const match = raw.match(pattern)
    return match ? match[1].trim() : ''
  }

  const extractBullets = (text: string): string[] => {
    if (!text) return []
    return text
      .split('\n')
      .map((line) => line.replace(/^[-•*]\s*/, '').trim())
      .filter((line) => line.length > 0)
  }

  const allHeaders = ['GOAL', 'WORK_DONE', 'FILES_CHANGED', 'DECISIONS', 'REMAINING', 'PEER_AWARENESS']

  const goal = extract('GOAL', allHeaders.slice(1))
  const workDoneRaw = extract('WORK_DONE', allHeaders.slice(2))
  const filesChangedRaw = extract('FILES_CHANGED', allHeaders.slice(3))
  const decisionsRaw = extract('DECISIONS', allHeaders.slice(4))
  const remainingRaw = extract('REMAINING', allHeaders.slice(5))
  const peerAwarenessRaw = extract('PEER_AWARENESS', [])

  const hasStructure = goal || workDoneRaw || filesChangedRaw || decisionsRaw

  if (!hasStructure) {
    console.log(chalk.dim('  [parser] no structured sections found — using rawSummary fallback'))
  }

  // FILES_CHANGED is comma-separated (or bullet-listed)
  const filesChanged = filesChangedRaw.includes('\n')
    ? extractBullets(filesChangedRaw)
    : filesChangedRaw.split(',').map((f) => f.trim()).filter(Boolean)

  return {
    goal: goal || raw.split('\n')[0] || '',
    workDone: extractBullets(workDoneRaw),
    filesChanged,
    decisions: extractBullets(decisionsRaw),
    remaining: extractBullets(remainingRaw),
    peerAwareness: peerAwarenessRaw,
    rawSummary: raw,
  }
}

/**
 * Build a peerAwareness string from current live Tier 1 nodes of peer roles.
 * This is the V1 post-processing replacement for V1.5's Hook 3 (which bakes
 * peer context into the compaction prompt itself).
 */
export function buildPeerAwareness(currentRole: string, liveNodes: GraphNode[]): string {
  const peers = liveNodes.filter((n) => n.role !== currentRole)
  if (peers.length === 0) return ''

  return peers
    .map((n) => {
      const goal = n.goal || n.rawSummary.split('\n')[0] || `working on ${n.filesChanged.slice(0, 2).join(', ')}`
      const files = n.filesChanged.length > 0 ? ` (files: ${n.filesChanged.slice(0, 3).join(', ')})` : ''
      return `${n.role} session: ${goal}${files}`
    })
    .join('. ')
}
