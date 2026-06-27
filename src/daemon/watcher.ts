/**
 * SSE watcher — one instance per session.
 *
 * Trigger rules (confirmed for OpenCode 1.14.42+):
 *   - session.idle  → fetch messages + diff from REST, then process
 *   - session.compacted → fetch messages from REST, find summary message
 *   - server.connected  → reconciliation trigger; re-fetch latest state
 *
 * NEVER depend on message.part.updated or message.updated via SSE.
 * These events are broken in OpenCode 1.14.42+. SSE is trigger only; REST
 * is the data source.
 */

import chalk from 'chalk'
import type { OpencodeClient, Event, Part, TextPart } from '@opencode-ai/sdk'

export interface WatcherCallbacks {
  onIdle: (sessionId: string) => Promise<void>
  onCompacted: (sessionId: string) => Promise<void>
  onReconnect: (sessionId: string) => Promise<void>
}

interface WatcherState {
  lastSeenMessageId: string | null
  running: boolean
}

function log(role: string, msg: string): void {
  const ts = new Date().toLocaleTimeString()
  console.log(`${chalk.dim(ts)} ${chalk.cyan(`[${role}]`)} ${msg}`)
}

function isTextPart(part: Part): part is TextPart {
  return part.type === 'text'
}

/**
 * Fetch compaction summary text for a session.
 * Finds the most recent message with summary=true and extracts its text parts.
 */
export async function fetchCompactionSummary(
  client: OpencodeClient,
  sessionId: string
): Promise<string | null> {
  try {
    const { data: messages } = await client.session.messages({ path: { id: sessionId } })
    if (!messages) return null

    // Find the most recent assistant message with summary: true
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (msg.info.role === 'assistant' && (msg.info as { summary?: boolean }).summary === true) {
        const text = msg.parts
          .filter(isTextPart)
          .map((p) => p.text)
          .join('\n')
        return text || null
      }
    }
    return null
  } catch (err) {
    log('watcher', chalk.red(`Failed to fetch compaction summary: ${err}`))
    return null
  }
}

/**
 * Subscribe to SSE for a single session and dispatch to callbacks.
 * Reconnects with exponential backoff on stream error or disconnect.
 */
export async function watchSession(
  role: string,
  sessionId: string,
  client: OpencodeClient,
  callbacks: WatcherCallbacks,
  signal?: AbortSignal
): Promise<void> {
  const state: WatcherState = { lastSeenMessageId: null, running: true }
  let backoffMs = 500
  const maxBackoffMs = 30_000

  if (signal) {
    signal.addEventListener('abort', () => {
      state.running = false
    })
  }

  while (state.running) {
    try {
      log(role, 'subscribing to event stream...')

      const { stream } = await client.global.event()

      for await (const globalEvent of stream) {
        if (!state.running) break

        const event = globalEvent.payload as Event

        if (event.type === 'server.connected') {
          log(role, chalk.dim('server.connected — reconciling state'))
          backoffMs = 500
          try {
            const { data: messages } = await client.session.messages({ path: { id: sessionId } })
            if (messages && messages.length > 0) {
              state.lastSeenMessageId = messages[messages.length - 1].info.id
            }
          } catch {
            // Non-fatal: server is up but session state unavailable yet
          }
          await callbacks.onReconnect(sessionId)
          continue
        }

        if (event.type === 'session.idle') {
          if (event.properties.sessionID !== sessionId) continue
          log(role, chalk.green('session.idle'))
          backoffMs = 500
          await callbacks.onIdle(sessionId)
          continue
        }

        if (event.type === 'session.compacted') {
          if (event.properties.sessionID !== sessionId) continue
          log(role, chalk.yellow('session.compacted'))
          backoffMs = 500
          await callbacks.onCompacted(sessionId)
          continue
        }
      }
    } catch (err) {
      if (!state.running) break
      log(role, chalk.red(`stream error: ${err}. reconnecting in ${backoffMs}ms...`))
    }

    if (!state.running) break

    await new Promise((r) => setTimeout(r, backoffMs))
    backoffMs = Math.min(backoffMs * 2, maxBackoffMs)
  }

  log(role, chalk.dim('watcher stopped'))
}
