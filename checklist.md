# Relay V1 — Build Checklist

Work top-to-bottom. Do not start a phase until the previous phase's smoke test passes. Each checkbox is a single, completable unit. Each phase ends with a smoke test you can run in a terminal to confirm before moving on.

---

## Setup

- [ ] Install all dependencies: `npm install commander execa get-port conf chalk ora`
- [ ] Install dev dependencies: `npm install -D tsx tsup typescript @types/node`
- [ ] Install OpenCode SDK: `npm install @opencode-ai/sdk`
- [ ] Verify `package.json` has `"type": "module"` and `"engines": { "node": ">=22" }`
- [ ] Add scripts to `package.json`:
  - `"dev": "tsx src/cli/index.ts"`
  - `"build": "tsup src/cli/index.ts --format esm --dts"`
  - `"typecheck": "tsc --noEmit"`
- [ ] Create directory structure:
  - `src/cli/commands/`
  - `src/daemon/`
  - `src/graph/`
  - `src/registry/`
  - `plugin/` (placeholder — V1.5 only, do not populate)
- [ ] Confirm `tsx src/cli/index.ts --help` runs without error

---

## Phase 1 — Registry + Process Bootstrap

### 1.1 Port Allocator

- [ ] Create `src/registry/ports.ts`
- [ ] Implement `getPort(): Promise<number>` — use `get-port` with range `{ port: portNumbers(4100, 4200) }`
- [ ] Verify: calling `getPort()` twice in parallel returns two different ports

### 1.2 Registry Store

- [ ] Create `src/registry/store.ts`
- [ ] Define `SessionEntry` type: `{ port, pid, sessionId, directory, startedAt, lastCompacted: string | null }`
- [ ] Define `RelayRegistry` type: `{ sessions: Record<string, SessionEntry>, connections: Array<{from,to}>, watchlist: string[], injectionLog: InjectionLogEntry[] }`
- [ ] Implement `getRegistry(): RelayRegistry` — reads `~/.relay/sessions.json` via `conf`, returns empty defaults if missing
- [ ] Implement `setSession(role, entry)` — atomic write via `conf`
- [ ] Implement `removeSession(role)` — atomic write via `conf`
- [ ] Implement `setConnections(edges)` — atomic write via `conf`
- [ ] Implement `appendInjectionLog(entry)` — atomic write via `conf`
- [ ] Verify: call `setSession('frontend', {...})`, then `getRegistry()` — entry is present

### 1.3 `relay opencode --role <name>` command

- [ ] Create `src/cli/commands/opencode.ts`
- [ ] Implement the command:
  - [ ] Call `getPort()` to allocate a free port
  - [ ] Spawn `opencode serve --port <N>` via `execa({ detached: false, stdio: 'pipe' })`
  - [ ] Poll `GET /global/health` every 500ms until `200` response or 5s timeout — throw if timeout
  - [ ] Store `{ role, port, pid: server.pid, sessionId: '', directory: process.cwd(), startedAt: new Date().toISOString(), lastCompacted: null }` in registry
  - [ ] Spawn `opencode attach http://localhost:<N>` in a separate process with `stdio: 'inherit'` so the TUI is visible
- [ ] Register command in `src/cli/index.ts` under `relay opencode`
- [ ] Add `--role <name>` option (required)

### 1.4 Cleanup Handlers

- [ ] Create `src/registry/cleanup.ts`
- [ ] Implement `registerCleanupHandlers()`:
  - [ ] On `SIGTERM`: read registry, kill all stored PIDs with `process.kill(pid, 'SIGKILL')`, `process.exit(0)`
  - [ ] On `exit`: same
- [ ] Call `registerCleanupHandlers()` at the top of `src/cli/index.ts`

### Phase 1 Smoke Test

```bash
tsx src/cli/index.ts opencode --role frontend
# Expected: OpenCode TUI opens
# In another terminal:
cat ~/.relay/sessions.json
# Expected: JSON with sessions.frontend containing a live port number
# Kill the TUI, then:
cat ~/.relay/sessions.json
# Expected: entry still present (cleanup only on SIGTERM to relay process, not TUI)
```

---

## Phase 2 — Crash Recovery + `relay list`

### 2.1 Health Pinger

- [ ] Create `src/registry/health.ts`
- [ ] Implement `pingHealth(port): Promise<boolean>` — `GET http://localhost:{port}/global/health`, return true on 200, false on error or timeout (2s timeout)
- [ ] Verify: call `pingHealth(9999)` (nothing on that port) — returns false within 2s

### 2.2 Registry Reconciliation

- [ ] Add `reconcileRegistry(): Promise<void>` to `src/registry/health.ts`:
  - [ ] Read all sessions from registry
  - [ ] For each session: call `pingHealth(session.port)`
  - [ ] If ping fails: call `removeSession(role)`, log removed entry
  - [ ] Log how many sessions were live vs removed
- [ ] Call `reconcileRegistry()` at the start of every command handler (add to `opencode`, add placeholder calls in `list`, `connect`, `status`, `history` as they are built)

### 2.3 `relay list` command

- [ ] Create `src/cli/commands/list.ts`
- [ ] Implement the command:
  - [ ] Call `reconcileRegistry()` first
  - [ ] Show `ora` spinner: "Checking sessions..."
  - [ ] Read all sessions from registry
  - [ ] For each session, call `pingHealth(port)`
  - [ ] For live sessions: fetch `GET /session/:id` via SDK and read `title` for display
  - [ ] Render table with `chalk`:
    - [ ] Columns: `ROLE | TITLE | PORT | DIRECTORY | STATUS | STARTED | LAST COMPACTED`
    - [ ] Status: `chalk.green('live')` or `chalk.red('dead')`
    - [ ] Last compacted: `chalk.dim('never')` if null, relative time otherwise
  - [ ] If no sessions: print `chalk.dim('No sessions registered. Run: relay opencode --role <name>')`
- [ ] Register command in `src/cli/index.ts`

### Phase 2 Smoke Test

```bash
tsx src/cli/index.ts opencode --role frontend
# (in another terminal)
tsx src/cli/index.ts list
# Expected: table showing frontend as live

# Kill the opencode server manually (find port from sessions.json, kill the process)
tsx src/cli/index.ts list
# Expected: frontend shows as dead (or removed after reconcile)

# Run again
tsx src/cli/index.ts opencode --role frontend
tsx src/cli/index.ts list
# Expected: frontend shows as live again
```

---

## Phase 3 — SSE Watcher Loop

### 3.1 OpenCode Client Factory

- [ ] Create `src/registry/client.ts`
- [ ] Implement `getClient(port): OpencodeClient` — return `createOpencodeClient({ baseURL: 'http://localhost:{port}' })` from `@opencode-ai/sdk`
- [ ] Implement `getSessionId(port): Promise<string>` — call `GET /session` and return the first active session's id, throw if none found

### 3.2 SSE Event Watcher

- [ ] Create `src/daemon/watcher.ts`
- [ ] Define `WatcherEvent` type: `{ type: 'idle' | 'compacted', sessionId: string, role: string, timestamp: number }`
- [ ] Implement `watchSession(role, port, onEvent: (e: WatcherEvent) => void): () => void`:
  - [ ] Get client via `getClient(port)`
  - [ ] Get sessionId via `getSessionId(port)`
  - [ ] Subscribe to `client.event.list()` with `for await`
  - [ ] On `server.connected` event: call `GET /session/:id/message`, store last-seen message ID for reconciliation
  - [ ] On `session.idle` event: log `[${role}] session idle`, fetch `GET /session/:id/message`, fetch `GET /session/:id/diff`, log changed files, call `onEvent({ type: 'idle', ... })`
  - [ ] On `session.compacted` event: log `[${role}] session compacted`, fetch `GET /session/:id/message`, find most recent part with `type === 'compaction' && summary === true`, log its full text, call `onEvent({ type: 'compacted', ... })`
  - [ ] Return an unsubscribe function that calls `stream.controller.abort()`

### 3.3 SSE Reconnect Logic

- [ ] Add reconnect loop inside `watchSession`:
  - [ ] Wrap the `for await` in a try/catch
  - [ ] On error or stream end: wait with exponential backoff (500ms → 1s → 2s → 4s → 8s → max 30s)
  - [ ] On reconnect: re-subscribe, treat first `server.connected` as reconciliation trigger
  - [ ] On `server.connected` after reconnect: fetch messages newer than last-seen message ID, re-emit any missed `idle`/`compacted` events
  - [ ] Log every reconnect attempt with backoff duration

### 3.4 Verbose Dev Mode

- [ ] Add `--verbose` flag to `src/cli/index.ts` (global option)
- [ ] In verbose mode, log every raw SSE event type received in `watchSession`

### Phase 3 Smoke Test

```bash
# Terminal 1: start a session
tsx src/cli/index.ts opencode --role frontend

# Terminal 2: run watcher manually (temporary test script in tmp/)
# Create tmp/test-watcher.ts:
# import { watchSession } from '../src/daemon/watcher'
# watchSession('frontend', 4100, (e) => console.log('EVENT:', e))
tsx tmp/test-watcher.ts

# In the OpenCode TUI: ask the AI to do something (write a file)
# Expected in Terminal 2: [frontend] session idle, changed files logged

# Trigger compaction manually:
# curl -X POST http://localhost:4100/session/<id>/compact
# Expected: [frontend] session compacted, summary text logged

# Kill and restart the OpenCode server, observe reconnect behavior
# Expected: reconnect with backoff, reconcile on server.connected
```

---

## Phase 4 — Sidecar Graph Writer

### 4.1 Graph Store

- [ ] Create `src/graph/store.ts`
- [ ] Define `GraphNode` type (full schema — see solution.md):
  - `id, role, sessionId, port, createdAt, lastActivity`
  - `goal, workDone, filesChanged, decisions, remaining, peerAwareness, rawSummary`
  - `tier: 1 | 2 | 3`
  - `supersedes: string | null, supersededBy: string | null`
  - `propagatedTo: string[]`
- [ ] Define `RelayGraph` type: `{ projectPath: string, nodes: GraphNode[], lastUpdated: number }`
- [ ] Implement `getGraph(): RelayGraph` — reads `~/.relay/graph.json` via `conf`, returns empty default if missing
- [ ] Implement `writeGraph(graph: RelayGraph): void` — writes via `conf` (atomic)
- [ ] Implement `getLiveNodes(): GraphNode[]` — returns all nodes with `tier === 1` and no `supersededBy`
- [ ] Implement `getLiveNode(role): GraphNode | null` — returns the single live Tier 1 node for a role
- [ ] Verify: write a node, read it back, confirm it matches

### 4.2 Graph Query Helpers

- [ ] Create `src/graph/query.ts`
- [ ] Implement `findConflicts(graph): Array<{file: string, roles: string[]}>`:
  - [ ] Get all live Tier 1 nodes
  - [ ] Build a map: `file → [roles that changed this file]`
  - [ ] Return entries where more than one role changed the same file
- [ ] Implement `getArchived(role): GraphNode[]` — returns Tier 2 and Tier 3 nodes for a role, newest first
- [ ] Implement `promoteTier2ToTier3(graph): RelayGraph` — moves Tier 2 nodes older than 72h to Tier 3, returns updated graph

### 4.3 Compaction Summary Parser

- [ ] Create `src/graph/parser.ts`
- [ ] Implement `parseCompactionSummary(text: string): ParsedSummary`:
  - [ ] Extract `GOAL:` section (text after `GOAL:` until next section header)
  - [ ] Extract `WORK_DONE:` as `string[]` — each bullet point
  - [ ] Extract `FILES_CHANGED:` as `string[]` — comma-separated paths
  - [ ] Extract `DECISIONS:` as `string[]` — each bullet point
  - [ ] Extract `REMAINING:` as `string[]` — each bullet point
  - [ ] If any section is missing: log warning, set field to `[]` or `''`, populate `rawSummary` with full text
  - [ ] Always populate `rawSummary` with the full original text
- [ ] Implement `buildPeerAwareness(role: string, graph: RelayGraph): string`:
  - [ ] Get all live Tier 1 nodes excluding `role`
  - [ ] If none: return `''`
  - [ ] Construct: `"{role} session: {goal}. Files: {filesChanged.slice(0,3).join(', ')}."` for each peer
  - [ ] Join multiple peers with space
- [ ] Test parser with both structured and unstructured compaction text

### 4.4 Turn-Level Node Update (Phase 4a)

- [ ] Create `src/graph/node.ts`
- [ ] Implement `updateTurnNode(role, sessionId, port, diff, lastTurnText): void`:
  - [ ] Get or create Tier 1 node for this role
  - [ ] Merge `diff.filesChanged` into `node.filesChanged` — no duplicates
  - [ ] If `lastTurnText` contains tool call descriptions: extract and append to `node.workDone` (simple heuristic: lines starting with "I " or "Edited " or matching tool description patterns)
  - [ ] Set `node.lastActivity = Date.now()`
  - [ ] Run `promoteTier2ToTier3()` on the graph
  - [ ] Write graph atomically
  - [ ] Log: `[graph] ${role} turn node updated: ${diff.filesChanged.join(', ')}`
- [ ] Wire in watcher: in `onEvent` callback for `type === 'idle'`, call `updateTurnNode()`
- [ ] Add loop guard in watcher `onEvent`: if last message text starts with `[Relay`, skip `updateTurnNode()` entirely

### 4.5 Compaction Node Writer (Phase 4b)

- [ ] Implement `writeCompactionNode(role, sessionId, port, compactionText): void` in `src/graph/node.ts`:
  - [ ] Call `parseCompactionSummary(compactionText)` → `parsed`
  - [ ] Call `buildPeerAwareness(role, graph)` → `peerAwareness`
  - [ ] Find current live Tier 1 node for this role
  - [ ] If exists: set `old.supersededBy = newId`, set `old.tier = 2`, write
  - [ ] Create new node: `{ id: uuid, tier: 1, supersedes: oldId ?? null, peerAwareness, ...parsed, createdAt: now, lastActivity: now, propagatedTo: [] }`
  - [ ] Write graph atomically
  - [ ] Call `findConflicts()` on updated graph, log any found
  - [ ] Log: `[graph] ${role} compaction node written, superseded: ${oldId ?? 'none'}`
- [ ] Wire in watcher: in `onEvent` callback for `type === 'compacted'`, call `writeCompactionNode()`
- [ ] Loop guard: if last message text starts with `[Relay`, skip `writeCompactionNode()`

### 4.6 Watchlist Check (log-only)

- [ ] Add watchlist check in `onEvent` for `type === 'idle'`:
  - [ ] Read `registry.watchlist`
  - [ ] Check each file in `diff.filesChanged` against watchlist patterns
  - [ ] If match: log `[watchlist] ${role} modified watched file: ${file}` — do not inject yet
- [ ] Update registry schema to include `watchlist: string[]` with default value `[]`

### Phase 4 Smoke Test

```bash
# Start two sessions
tsx src/cli/index.ts opencode --role frontend
tsx src/cli/index.ts opencode --role backend

# Set a watchlist (manually edit ~/.relay/sessions.json for now)
# Add: "watchlist": ["routes/", "schema.prisma", "types/"]

# In each session: ask the AI to write a file
# Check graph updates in real time:
watch -n 2 'cat ~/.relay/graph.json | jq ".nodes[] | select(.tier==1) | {role, filesChanged, lastActivity}"'
# Expected: graph.json Tier 1 nodes update after each turn

# Trigger compaction in backend session:
# curl -X POST http://localhost:<backend-port>/session/<id>/compact
cat ~/.relay/graph.json | jq '.nodes[] | select(.tier==1 and .role=="backend") | {goal, workDone, peerAwareness}'
# Expected: structured node with peerAwareness populated from frontend's current state

# Trigger second compaction in backend:
cat ~/.relay/graph.json | jq '.nodes[] | select(.role=="backend") | {tier, supersedes, supersededBy}'
# Expected: one Tier 1 node, one Tier 2 node with supersededBy set

# Modify the same file in both sessions, check:
cat ~/.relay/graph.json | jq '.nodes[] | select(.tier==1) | .filesChanged'
# Expected: conflict logged in terminal
```

---

## Phase 5 — Injection + Dedup Guards

### 5.1 Injection Formatters

- [ ] Create `src/daemon/injector.ts`
- [ ] Implement `formatCompactionInjection(fromRole, node): string`:
  ```
  [Relay · {fromRole} · compaction · {relativeTime}]

  GOAL: {node.goal}
  WORK_DONE:
  • {each workDone item}
  FILES_CHANGED: {node.filesChanged.join(', ')}
  DECISIONS:
  • {each decision}
  PEER_AWARENESS: {node.peerAwareness}

  No action required unless this change affects your current work.
  ```
- [ ] Implement `formatWatchlistAlert(fromRole, file, linesChanged): string`:
  ```
  [Relay · {fromRole} · change detected]
  {file} was modified (+{linesChanged} lines).
  Full context from {fromRole} session will arrive at next compaction.
  ```
- [ ] Implement `formatConflictAlert(roleA, roleB, file, nodeA, nodeB): string`:
  ```
  [Relay · conflict detected]
  Both {roleA} and {roleB} sessions modified {file} in their latest compaction.
  {roleA}: "{nodeA.peerAwareness}"
  {roleB}: "{nodeB.peerAwareness}"
  These changes may contradict each other. Review required.
  ```

### 5.2 Daemon Loop Guard

- [ ] Add `isRelayInjectedTurn(messages): boolean` helper in `src/daemon/injector.ts`:
  - [ ] Get last message from messages array
  - [ ] Return `lastMsg?.text?.trimStart().startsWith('[Relay') ?? false`
- [ ] Add loop guard at the top of the `onEvent` handler in the watcher:
  - [ ] Fetch last message for this session
  - [ ] If `isRelayInjectedTurn(messages)` → skip `updateTurnNode()`, skip watchlist check, skip compaction trigger, return early
  - [ ] Log when skipping: `[loop-guard] skipping ${role} — last turn was a Relay injection`

### 5.3 Inject Node

- [ ] Implement `injectNode(targetRole, targetPort, targetSessionId, sourceRole, node): Promise<void>`:
  - [ ] Get client for target session: `getClient(targetPort)`
  - [ ] Check if target is idle: get session status, return early if not idle
  - [ ] Format message: `formatCompactionInjection(sourceRole, node)`
  - [ ] Call `client.session.promptAsync({ path: { id: targetSessionId }, body: { parts: [{ type: 'text', text: message }] } })`
  - [ ] Mark node as propagated: add targetSessionId to `node.propagatedTo`, write graph
  - [ ] Append to `injectionLog`: `{ timestamp, fromRole: sourceRole, toRole: targetRole, nodeId: node.id, type: 'compaction' }`
  - [ ] Log: `[inject] ${sourceRole} → ${targetRole}: compaction node`

### 5.4 Inject Watchlist Alert

- [ ] Implement `injectWatchlistAlert(targetRole, targetPort, targetSessionId, fromRole, file): Promise<void>`:
  - [ ] Check if target is idle, return early if not
  - [ ] Format: `formatWatchlistAlert(fromRole, file, 0)` (lines can be approximated)
  - [ ] Call `promptAsync`
  - [ ] Append to `injectionLog` with `type: 'watchlist-alert'`
  - [ ] Log: `[inject] ${fromRole} → ${targetRole}: watchlist alert (${file})`
- [ ] Wire in watcher `onEvent` for `type === 'idle'`:
  - [ ] After `updateTurnNode()`, check `diff.filesChanged` against `registry.watchlist`
  - [ ] For each match, call `injectWatchlistAlert()` on all connected peer sessions

### 5.5 Inject Conflict Alert

- [ ] Implement `injectConflictAlert(roleA, portA, sessionIdA, roleB, portB, sessionIdB, file, nodeA, nodeB): Promise<void>`:
  - [ ] Format: `formatConflictAlert(...)`
  - [ ] Call `promptAsync` on both sessions (check idle for each)
  - [ ] Append to `injectionLog` for both with `type: 'conflict-alert'`
- [ ] Wire in watcher `onEvent` for `type === 'compacted'`:
  - [ ] After `writeCompactionNode()`, call `findConflicts()`
  - [ ] For each conflict, call `injectConflictAlert()`

### 5.6 Deduplication Guards

- [ ] Create `src/daemon/compaction.ts`
- [ ] Add module-level state:
  ```typescript
  const compactionInProgress = new Set<string>()
  const recentlyCompacted = new Map<string, number>()
  ```
- [ ] Implement `canTriggerCompaction(sessionId, tokenUsage): boolean`:
  - [ ] Return false if `compactionInProgress.has(sessionId)`
  - [ ] Return false if `tokenUsage >= 0.65`
  - [ ] Return false if last compaction was < 20 minutes ago
  - [ ] Return true otherwise
- [ ] Implement `markCompactionStarted(sessionId): void` — adds to `compactionInProgress`
- [ ] Implement `markCompactionCompleted(sessionId): void` — removes from set, updates `recentlyCompacted`

### 5.7 Relay-Triggered Compaction

- [ ] Add per-session state tracker in the watcher loop: `{ watchlistHits: number, turns: number, lastCompactedAt: number }`
- [ ] Add milestone evaluation in `onEvent` for `type === 'idle'` (after loop guard check, after injection):
  - [ ] Increment `turns` counter
  - [ ] If watchlist hit this turn: increment `watchlistHits`
  - [ ] Check milestones: `watchlistHits >= 3 || (Date.now() - lastCompactedAt) > 20 * 60_000 || turns >= 15`
  - [ ] If milestone met: call `canTriggerCompaction(sessionId, tokenUsage)` — get token usage from session metadata
  - [ ] If can trigger: call `markCompactionStarted(sessionId)`, call `POST /session/:id/compact`, log trigger reason
- [ ] In `onEvent` for `type === 'compacted'`:
  - [ ] Call `markCompactionCompleted(sessionId)`
  - [ ] Reset per-session counters: `watchlistHits = 0, turns = 0, lastCompactedAt = Date.now()`

### 5.8 Connect-Time Bootstrap in `relay connect`

- [ ] Create `src/daemon/bootstrap.ts`
- [ ] Implement `exportSession(sessionId): Promise<ExportedSession>`:
  - [ ] `execa('opencode', ['session', 'export', sessionId, '--format', 'json'])`
  - [ ] Parse stdout as JSON
- [ ] Implement `extractBootstrapFromExport(export): BootstrapNodeData`:
  - [ ] Take last 15 assistant messages
  - [ ] Collect `filesChanged` from tool calls where `tool === 'edit' || tool === 'write'`
  - [ ] Extract goal/workDone text from last turn
- [ ] Implement `writeBootstrapNode(role, sessionId, data): GraphNode` — create Tier 1 node if none exists
- [ ] Implement `injectBootstrapNode(targetRole, sourceRole, node)` — format as `[Relay · {role} · bootstrap]`, call `promptAsync`
- [ ] Wire in `relay connect`: export both sessions → write bootstrap nodes → inject to peers → start watcher loop
- [ ] Do not trigger compaction at connect — bootstrap replaces initial compaction

### Phase 5 Smoke Test

```bash
# Start two sessions connected to the same project
tsx src/cli/index.ts opencode --role frontend
tsx src/cli/index.ts opencode --role backend

# Edit watchlist: ~/.relay/sessions.json → "watchlist": ["src/auth.ts"]

# In backend session: ask AI to edit src/auth.ts
# Expected after session.idle:
# [watchlist] backend modified watched file: src/auth.ts
# [inject] backend → frontend: watchlist alert (src/auth.ts)
# Frontend session should show the [Relay · backend · change detected] message

# Trigger compaction in backend:
# curl -X POST http://localhost:<backend-port>/session/<id>/compact
# Expected:
# [graph] backend compaction node written
# [inject] backend → frontend: compaction node
# Frontend session should show [Relay · backend · compaction · just now] message

# Reply to the Relay message in frontend session
# Expected:
# [loop-guard] skipping frontend — last turn was a Relay injection
# No further injection from frontend to backend

# Trigger compaction again within 20 minutes:
# Expected: "skipping — compaction triggered < 20 min ago"

# Check injection log:
cat ~/.relay/sessions.json | jq '.injectionLog'
# Expected: entries for watchlist alert and compaction injection
```

---

## Phase 6 — CLI Completeness

### 6.1 `relay connect <roleA> <roleB>`

- [ ] Create `src/cli/commands/connect.ts`
- [ ] Implement the command:
  - [ ] Call `reconcileRegistry()` — verify both roles are live, throw if either is dead
  - [ ] Write bidirectional edges to registry: `{ from: roleA, to: roleB }` and `{ from: roleB, to: roleA }`
  - [ ] Export both sessions and run connect-time bootstrap (write Tier 1 nodes, inject `[Relay · role · bootstrap]` to peers)
  - [ ] Start `watchSession()` on both sessions with the full `onEvent` handler (update graph + inject + milestone compaction)
  - [ ] Print live feed with timestamps:
    - `[HH:MM:SS] {role} idle — {N} files changed`
    - `[HH:MM:SS] {role} compacted → graph updated → injecting into {peer}...`
    - `[HH:MM:SS] ✓ injected`
    - `[HH:MM:SS] ⚠ conflict: both sessions modified {file}`
  - [ ] Run until SIGINT
  - [ ] On SIGINT: unsubscribe all watchers, flush `injectionLog`, print summary, exit 0
- [ ] Add session persistence: if connection edges already exist in registry, skip the edge-writing step and resume watching directly
- [ ] Register command in `src/cli/index.ts`

### 6.2 `relay status`

- [ ] Create `src/cli/commands/status.ts`
- [ ] Implement the command:
  - [ ] Call `reconcileRegistry()`
  - [ ] Read graph `getLiveNodes()`
  - [ ] For each live Tier 1 node, render:
    ```
    ● {ROLE}  (last active: {relativeTime})
      Goal:  {goal}
      Files: {filesChanged.join(', ')}
      Compacted: {relativeTime from createdAt}
    ```
  - [ ] Read `registry.injectionLog`, show last 10 entries:
    ```
    {timestamp}  {fromRole} → {toRole}  [{type}]  {nodeId.slice(0,8)}
    ```
  - [ ] If any live conflicts exist (via `findConflicts()`): print warning block
  - [ ] If no sessions: print `No active sessions. Run: relay list`
- [ ] Use `chalk` for color: role names bold, timestamps dim, conflicts in yellow

### 6.3 `relay history --role <name>`

- [ ] Create `src/cli/commands/history.ts`
- [ ] Implement the command:
  - [ ] Read `getArchived(role)` — Tier 2 and Tier 3 nodes in reverse chronological order
  - [ ] For each node, render:
    ```
    ─── {relativeTime} ({tier === 2 ? 'recent' : 'archive'}) ───
    Goal:      {goal}
    Work done: {workDone.join(' · ')}
    Files:     {filesChanged.join(', ')}
    Superseded by: {supersededBy ?? 'active'}
    ```
  - [ ] If no archived nodes: print `No history for {role}. Session may not have compacted yet.`
- [ ] Add `--role <name>` option (required)
- [ ] Register command in `src/cli/index.ts`

### 6.4 Session Persistence Across Restarts

- [ ] Add startup check in `relay connect`:
  - [ ] Read `registry.connections`
  - [ ] If edges for `roleA ↔ roleB` already exist: skip edge-writing, log "Resuming existing connection"
  - [ ] Re-read graph state from REST on startup (reconcile last-seen message IDs)

### 6.5 SIGTERM Cleanup in Connect Daemon

- [ ] Wire to `registerCleanupHandlers()` in connect command:
  - [ ] Close all active SSE subscriptions (call unsubscribe functions)
  - [ ] Flush any pending `injectionLog` entries
  - [ ] Print final status summary: "N compaction events routed, N watchlist alerts sent"

### Phase 6 Smoke Test

```bash
# Full end-to-end run:
tsx src/cli/index.ts opencode --role frontend
tsx src/cli/index.ts opencode --role backend

tsx src/cli/index.ts connect frontend backend
# Expected: session export bootstrap on both, bootstrap injections to peers, live feed starts

# In backend session: make a real change (edit an auth file)
# Watch the live feed — should see idle events, then watchlist alert injected

# Wait 20 minutes or trigger compaction manually
# Watch live feed — compaction node injected into frontend

tsx src/cli/index.ts status
# Expected: Tier 1 nodes for both roles with correct content and injection log

tsx src/cli/index.ts history --role backend
# Expected: previous compaction nodes in reverse order

# Kill relay connect (Ctrl+C)
# Restart:
tsx src/cli/index.ts connect frontend backend
# Expected: "Resuming existing connection", no re-registration needed
```

---

## V1 Complete — Final Verification

Run all of these before calling V1 done:

- [ ] `relay opencode --role frontend` → TUI opens, `~/.relay/sessions.json` has correct entry
- [ ] `relay opencode --role backend` → second TUI opens, two entries in registry
- [ ] `relay list` → both sessions show as `live` with correct ports, titles, and directories
- [ ] Kill backend server manually → `relay list` shows backend as `dead`
- [ ] Restart backend → `relay list` shows backend as `live` again
- [ ] `relay connect frontend backend` → bootstrap injections to both peers within seconds, live feed starts
- [ ] Ask backend AI to edit a file on the watchlist → frontend session receives `[Relay · change detected]` message within the same turn cycle
- [ ] Wait for or trigger backend compaction → frontend session receives `[Relay · compaction]` message with `PEER_AWARENESS` populated
- [ ] Verify `peerAwareness` in injected message reflects frontend's current goal/files
- [ ] Edit the same file in both sessions → both sessions receive `[Relay · conflict detected]` message
- [ ] Respond to a Relay injection in frontend → backend does NOT receive any injection from frontend's response (loop guard confirmed)
- [ ] Trigger compaction twice within 20 minutes → second trigger is blocked, logs "skipping"
- [ ] `relay status` → shows accurate Tier 1 nodes for both roles with all sections present
- [ ] `relay history --role backend` → shows at least 2 compaction nodes in reverse order
- [ ] Kill all OpenCode sessions manually → restart Relay → no orphan processes left behind
- [ ] `kill -SIGTERM <relay-pid>` → relay exits cleanly, no orphan processes

---

## Post-V1 Scope (Do Not Build in V1)

The following are deliberately out of scope for V1. Do not implement them until V1 passes all final verification checks above.

**V1.5 — Plugin Enhancement:**
- [ ] `src/cli/commands/install.ts` — `relay install` command
- [ ] `plugin/relay.ts` — Hook 1 (`tool.execute.after`) and Hook 3 (`experimental.session.compacting`)
- [ ] Add `@opencode-ai/plugin` to dependencies
- [ ] `relay uninstall` command

**Phase 7 — Cross-Tool Adapter:**
- [ ] Extract `AgentAdapter` interface from OpenCode-specific code
- [ ] Claude Code adapter via AgentAPI
- [ ] `relay connect --session http://... --role ...` flag for external sessions
