# Relay V1 Roadmap

## Governing Principle

Build in layer order. Each layer is testable in isolation before the next one depends on it. Never skip forward — the anti-patterns in each phase are validated from real production failures on the OpenCode SDK. Shortcuts here create bugs that surface in Phase 5 when they are hardest to debug.

**Layer order:** Registry → Crash recovery → SSE watcher → Sidecar graph writer → Injection + dedup guards → CLI completeness

**V1 is a pure sidecar.** No plugin. No `relay install`. No `@opencode-ai/plugin`. Everything runs over HTTP and SSE. The plugin is V1.5 — built after V1 ships and proves value.

---

## Phase 1 — Registry + Process Bootstrap

**Goal:** `relay opencode --role frontend` starts a real OpenCode session and stores it in the registry. Nothing else.

**Tasks:**

- [ ] Implement `getPort()` — allocate a free port in range 4100–4200 using `get-port`. Check if occupied before returning.
- [ ] Implement registry schema (`~/.relay/sessions.json`) using `conf`. Schema: `{ sessions: { [role]: { port, pid, sessionId, directory, startedAt, lastCompacted } }, connections: [], watchlist: [], injectionLog: [] }`.
- [ ] Implement `relay opencode --role <name>`:
  - Allocate free port via `getPort()`
  - Spawn `opencode serve --port <N>` using `execa`, detached false, stdio pipe
  - Poll `GET /global/health` until `200` or 5 second timeout
  - Extract the inner server's PID (the inner process detaches immediately, PPID becomes 1; detect via health endpoint response or process listing)
  - Write `{ role, port, pid, sessionId: '', directory: cwd(), startedAt: now, lastCompacted: null }` to registry
  - Launch `opencode attach http://localhost:<N>` in a separate subprocess so the developer gets a TUI
- [ ] Ensure the Relay plugin is installed: copy `plugin/relay.ts` to `~/.config/opencode/plugin/relay.ts` if not already present or if outdated.
- [ ] Register `process.on('SIGTERM')` and `process.on('exit')` cleanup handlers that kill all tracked PIDs before exit.

**Anti-pattern to avoid:** Do not use `createOpencode()` from the SDK as the entry point. It couples TUI + server into one call. Relay needs to control them independently — server first, PID tracked, TUI launched separately. Use `createOpencodeClient()` for the HTTP client once the server is confirmed healthy.

**Done when:** Running `relay opencode --role frontend` opens an OpenCode TUI, `cat ~/.relay/sessions.json` shows the correct entry with a live port, and `~/.config/opencode/plugin/relay.ts` exists.

---

## Phase 2 — Crash Recovery + `relay list`

**Goal:** `relay list` shows live and dead sessions accurately. Stale registry entries are cleaned automatically.

**Tasks:**

- [ ] Implement `reconcileRegistry()` — on every Relay startup, call `GET /global/health` on every registered port. Remove entries where the health ping fails or times out. Log what was removed.
- [ ] Call `reconcileRegistry()` at the start of every command (`relay list`, `relay connect`, `relay status`, `relay history`).
- [ ] Implement `relay list`:
  - Read registry
  - Ping each registered port
  - For live sessions: fetch `GET /session/:id` and read the `title` field for human-readable labels
  - Render table: `role | title | port | directory | status (live/dead) | started | last compacted`
  - Use `chalk` for color (green = live, red = dead) and `ora` spinner while pinging

**Anti-pattern to avoid:** Do not rely on PID existence checks to determine if a server is alive. The inner OpenCode server detaches from its parent (PPID becomes 1). A PID check tells you nothing about the inner server's state. The only reliable liveness signal is a successful HTTP response from `GET /global/health`. Poll at startup; do not poll continuously.

**Done when:** Start a session, kill it manually, run `relay list` — it shows the session as dead. Start it again — it shows live. The registry never shows a dead session as live.

---

## Phase 3 — SSE Watcher Loop

**Goal:** Relay reliably detects `session.compacted` and `session.idle` events and reads the final conversation state and file diffs. No graph writes yet — just reliable event detection and logging.

**Tasks:**

- [ ] Implement `watchSession(role, client)`:
  - Subscribe to `client.event.list()` SSE stream
  - On `server.connected`: treat as reconciliation trigger — fetch `GET /session/:id/message` and store last-seen message ID
  - On `session.compacted`: log that compaction fired, fetch messages from REST, find the most recent part with `type === 'compaction' && summary === true`, log its full text and confirm the structured sections (GOAL, WORK_DONE, FILES_CHANGED, DECISIONS, REMAINING, PEER_AWARENESS) are present
  - On `session.idle`: log idle, fetch messages and diff from REST, log changed files
  - On stream error or disconnect: reconnect with exponential backoff (500ms → 1s → 2s → 4s → max 30s), reconcile on reconnect
- [ ] Implement `reconcileOnReconnect(sessionId, lastSeenMessageId)`:
  - Fetch latest messages from REST
  - Find messages newer than `lastSeenMessageId`
  - If any compaction parts are present and unseen, log them as missed events
- [ ] Wire verbose logging: every SSE event type received is printed in dev mode.

**Anti-pattern to avoid:** Do not depend on receiving `message.part.updated` or `message.updated` via SSE. Starting with OpenCode 1.14.42, events from `SyncEvent.run()` are not delivered through the SSE stream. The pattern is always: SSE trigger → REST fetch. Build nothing that requires streaming partial content from SSE.

Also: the `/global/event` SSE stream ignores `Last-Event-ID` on reconnect — events emitted during a gap are permanently lost. `server.connected` on reconnect is the only recovery signal. Reconcile from REST immediately when it fires.

**Done when:** Run a real OpenCode session until it compacts (or trigger manually with `POST /session/:id/compact`). Relay logs show `session.compacted` received, the compaction summary text printed, and the structured sections correctly identified. `session.idle` events log changed file paths from the diff. Log is stable across intentional SSE disconnects.

---

## Phase 4 — Sidecar Graph Writer

**Goal:** Both sidecar graph update mechanisms write correct nodes to `~/.relay/graph.json`. Supersession is correct. Conflict detection works. No injection yet — log only. Pure HTTP, no plugin.

### 4a — Turn-level node update (on `session.idle`)

- [ ] Initialize `~/.relay/graph.json` using `conf`. Schema: `{ projectPath: string, nodes: GraphNode[], lastUpdated: number }`.
- [ ] Implement `updateTurnNode(role, sessionId, diff)`:
  - Find current Tier 1 node for this role, create one if none exists
  - Merge `diff.filesChanged` into node's `filesChanged` (deduplicate)
  - Extract notable content from last turn text: if the last message contains tool calls with descriptions, append to `workDone`
  - Update `lastActivity` timestamp
  - Write atomically
  - Log what changed
- [ ] Wire: on `session.idle`, call `GET /session/:id/diff` → `updateTurnNode()` → check watchlist → log result
- [ ] Loop guard in daemon: if session's last message starts with `[Relay`, skip `updateTurnNode()` and watchlist check entirely

### 4b — Compaction node writer (on `session.compacted`)

- [ ] Implement `parseCompactionSummary(text: string): ParsedSummary`:
  - Parse by section headers: `GOAL:`, `WORK_DONE:`, `FILES_CHANGED:`, `DECISIONS:`, `REMAINING:`
  - Return `{ goal, workDone, filesChanged, decisions, remaining, rawSummary }`
  - Graceful fallback to `rawSummary` if sections are missing — log the failure
- [ ] Implement `buildPeerAwareness(role, graph): string`:
  - Read all live Tier 1 nodes for roles other than `role`
  - Construct a one-sentence summary: "Frontend session is building auth UI expecting Bearer tokens. Schema session completed users table migration."
  - This is the V1 post-processing replacement for what V1.5's Hook 3 bakes in
- [ ] Implement `writeCompactionNode(role, sessionId, parsed, peerAwareness)`:
  - Find current Tier 1 node for this role
  - Set `supersededBy` on old node, move it to Tier 2 atomically
  - Create new node: `{ tier: 1, supersedes: oldNodeId, createdAt: now, lastActivity: now, peerAwareness, ...parsed }`
  - Write atomically, log what was written
- [ ] Implement `findConflicts(graph)`: compare `filesChanged` across all live Tier 1 nodes, return `{ file, roles[] }[]`, log any found
- [ ] Implement Tier 2 → Tier 3 promotion: on every graph write, scan Tier 2 nodes older than 72h, move to Tier 3
- [ ] Wire: on `session.compacted` → `parseCompactionSummary()` → `buildPeerAwareness()` → `writeCompactionNode()` → `findConflicts()` → log all

**Do not enable injection in Phase 4. Log only.**

**Anti-pattern to avoid:** Do not try to infer missing compaction structure with heuristics. In V1, the Relay-structured compaction prompt does not exist (that is a V1.5 plugin feature). The compaction summary will use OpenCode's default format. Parse what section headers you find, fall back to `rawSummary`, continue. `buildPeerAwareness()` always works because it reads from the graph, not from the compaction text.

Supersession is write-before-inject. Old node must be marked superseded before the new node is ever injected. Enforce this ordering.

**Done when:** Run two real OpenCode sessions. On every turn, verify `graph.json` Tier 1 nodes update with changed files. Trigger compaction in one session — verify new Tier 1 node with parsed sections + `peerAwareness`, old node moved to Tier 2. Trigger a second compaction — verify the Tier 2 chain is correct. Modify the same file in both sessions — verify conflict is logged.

---

## Phase 5 — Injection + Dedup Guards

**Goal:** Injection is wired with the loop guard in place. Dedup guards are in place before Relay-triggered compaction is enabled. Full end-to-end sidecar path works. No plugin.

**Tasks:**

- [ ] Implement daemon loop guard:
  - Before calling `prompt_async` on any session, check if that session's last message begins with `[Relay`
  - If yes, skip injection for this event cycle
  - Also skip `updateTurnNode()` for this session on the `session.idle` following a Relay injection
- [ ] Implement `injectNode(targetRole, graphNode)`:
  - Check target is idle (not mid-turn)
  - Format message using compaction injection template
  - Call `POST /session/:id/prompt_async`
  - Log to `injectionLog` in registry
- [ ] Implement `injectWatchlistAlert(targetRole, file)` and `injectConflictAlert(roles, conflict)`
- [ ] Wire watchlist alerts: in `session.idle` handler, after checking `filesChanged` against watchlist, call `injectWatchlistAlert()` for each match to each peer session
- [ ] Implement dedup guards in `src/daemon/compaction.ts`:
  ```typescript
  const compactionInProgress = new Set<string>()      // sessionIds currently compacting
  const recentlyCompacted = new Map<string, number>() // sessionId → last compaction timestamp
  ```
  Both must exist before the next task.
- [ ] Implement `canTriggerCompaction(sessionId, tokenUsage)`:
  - Returns false if: `compactionInProgress.has(sessionId)` OR `tokenUsage >= 0.65` OR last compaction was < 20 min ago
  - Returns true otherwise
- [ ] Wire Relay-triggered compaction in `session.idle` handler:
  - Evaluate milestones: `watchlistHitsThisSession >= 3 || minutesSinceLastCompaction > 20 || turnsThisSession >= 15`
  - If milestone met and `canTriggerCompaction()` returns true: add to `compactionInProgress`, call `POST /session/:id/compact`
  - In `session.compacted` handler: remove from `compactionInProgress`, update `recentlyCompacted`
- [ ] Implement connect-time bootstrap in `src/daemon/bootstrap.ts`:
  - Export both sessions: `execa('opencode', ['session', 'export', sessionId, '--format', 'json'])`
  - Extract last 15 assistant messages; collect `filesChanged` from edit/write tool calls; extract text from last turn for `workDone` / `goal`
  - Write bootstrap Tier 1 nodes for each role (no supersession — nodes may not exist yet)
  - Inject bootstrap context into each peer as `[Relay · {role} · bootstrap]`
  - No LLM call; no compaction trigger at connect
- [ ] Wire in `relay connect`: call bootstrap on both sessions before starting the watcher loop
- [ ] Test dedup guard: trigger compaction manually, confirm `compactionInProgress` blocks a second trigger until cleared. Confirm `recentlyCompacted` blocks re-trigger for 20 minutes.
- [ ] Test loop guard: inject a `[Relay]`-tagged message into a session, confirm the daemon skips `updateTurnNode()` on the next `session.idle`, confirm the next `session.compacted` does not produce a further injection.

**Injection message template — bootstrap node (connect-time only):**
```
[Relay · {fromRole} · bootstrap]

GOAL: {node.goal}
WORK_DONE:
{node.workDone.map(x => `• ${x}`).join('\n')}
FILES_CHANGED: {node.filesChanged.join(', ')}

Context from {fromRole} session history (last 15 turns). Full compaction summary will follow on next milestone.
```

**Injection message template — compaction node:**
```
[Relay · {fromRole} · compaction · {relativeTime}]

GOAL: {node.goal}
WORK_DONE:
{node.workDone.map(x => `• ${x}`).join('\n')}
FILES_CHANGED: {node.filesChanged.join(', ')}
DECISIONS:
{node.decisions.map(x => `• ${x}`).join('\n')}
PEER_AWARENESS: {node.peerAwareness}

No action required unless this change affects your current work.
```

**Injection message template — watchlist alert:**
```
[Relay · {fromRole} · change detected]
{file} was modified (+{lines} lines).
Full context from {fromRole} session will arrive at next compaction.
```

**Injection message template — conflict alert:**
```
[Relay · conflict detected]
Both {roleA} and {roleB} sessions modified {file} in their latest compaction.
{roleA}: "{nodeA.peerAwareness}"
{roleB}: "{nodeB.peerAwareness}"
These changes may contradict each other. Review required.
```

**Anti-pattern to avoid (critical):** Dedup guards must exist before Relay-triggered compaction is enabled. Do not add the `POST /session/:id/compact` call without `compactionInProgress` and `recentlyCompacted` in place. The cascade failure is silent at first and then accelerates until tokens are exhausted.

**Done when:** Run two connected sessions. Relay bootstraps both from session export at connect — peer sessions receive bootstrap injections within seconds. Confirm: (1) compaction summaries are intercepted and graph nodes written with `peerAwareness` field populated from the other session's current state, (2) peer session receives correctly-formatted injection on compaction, (3) watchlist file change produces an alert in the peer session on the next `session.idle`, (4) peer session responding to injection does not trigger further injection (loop guard confirmed), (5) manual second compaction trigger within 20 minutes is blocked by `recentlyCompacted` guard.

---

## Phase 6 — CLI Completeness

**Goal:** All five commands are implemented and wired end-to-end. `relay connect` is the full orchestration point. `relay status` and `relay history` are the instrument panel and audit trail.

**Tasks:**

- [ ] Implement `relay connect <roleA> <roleB>`:
  - Call `reconcileRegistry()` — verify both sessions are live
  - Write bidirectional edges `{ from: roleA, to: roleB }` and `{ from: roleB, to: roleA }` to connections
  - Export both sessions and run connect-time bootstrap (write Tier 1 nodes, inject bootstrap context to peers)
  - Start `watchSession()` daemon on both sessions
  - Print live feed: `[12:04:32] backend compacted → graph updated → injecting into frontend...` → `[12:04:33] ✓ injected`
  - Run until SIGINT
- [ ] Implement `relay status`:
  - Read graph Tier 1 nodes — render current state per role: goal, last files changed, last compacted
  - Read injectionLog — render recent forwarding events
  - Render conflict alerts if any live conflicts exist
- [ ] Implement `relay history --role <name>`:
  - Read all Tier 2 and Tier 3 nodes for the specified role
  - Render in reverse chronological order: timestamp, goal, workDone, superseded-by (if applicable)
- [ ] Implement session persistence across restarts:
  - When `relay connect` starts, check if connection edges already exist in the registry
  - If yes, resume watching those sessions without requiring re-registration
  - Reconcile graph state from REST on startup
- [ ] Wire SIGTERM cleanup in the connect daemon: close SSE subscriptions, flush injectionLog, kill tracked PIDs, exit cleanly.

**Anti-pattern to avoid:** `relay status` is not a nice-to-have. It is the instrument panel. Without it, you cannot tell if the graph is being updated correctly or if injections are being delivered. Build it as a first-class command with real data, not placeholder output.

**Done when:** Full end-to-end: two sessions, `relay connect frontend backend`, both compact, both receive injections, `relay status` shows current Tier 1 nodes for both roles with correct content, `relay history --role backend` shows the historical compaction trail. Killing and restarting `relay connect` resumes from existing graph state without losing history.

---

## V1 Complete

The definition of done for Relay V1 (pure sidecar — no plugin):

- [ ] `relay opencode --role frontend` and `relay opencode --role backend` start two independent OpenCode sessions (or: `relay connect` attaches to existing sessions)
- [ ] `relay list` shows both sessions as live with correct roles, ports, and last-compacted timestamps
- [ ] `relay connect frontend backend` exports both sessions, bootstraps graph nodes, injects peer context, and starts the coordination loop
- [ ] When a session writes a file on any turn, the live Tier 1 graph node for that role updates with `filesChanged` after `session.idle` fires
- [ ] When a watchlist file is modified, the peer session receives a brief alert on the same `session.idle` cycle (no separate poller needed — daemon handles it inline)
- [ ] When the backend session compacts, the frontend session receives a correctly-structured injection within 10 seconds, including a `PEER_AWARENESS` field constructed from the frontend's current graph state
- [ ] When both sessions modify the same file, a conflict alert is injected into both
- [ ] Relay triggers compaction after 20 minutes or 3 shared file changes, not at OpenCode's 75% overflow threshold
- [ ] A second compaction trigger within 20 minutes is blocked by `recentlyCompacted` guard
- [ ] Responding to a Relay injection does not trigger further injection (daemon loop guard confirmed)
- [ ] `relay status` shows accurate Tier 1 nodes for all roles with parsed structured sections
- [ ] `relay history --role backend` shows all previous compaction nodes in reverse chronological order
- [ ] Killing and restarting `relay` does not leave orphan OpenCode server processes

---

## Post-V1: Plugin Enhancement (V1.5)

After V1 ships and proves adoption, `relay install` adds the OpenCode plugin to `~/.config/opencode/plugin/relay.ts`. This is a single file deployment. No session restart required — it loads in new sessions.

**What V1.5 adds:**

- `tool.execute.after` hook — real-time file-level detection within a turn, not just after `session.idle`. Watchlist alerts arrive in seconds of the file being written instead of at turn end.
- `experimental.session.compacting` hook — peer context is injected into the compaction prompt before the LLM runs. The compaction summary naturally includes `PEER_AWARENESS` from the LLM itself. Relay's `buildPeerAwareness()` post-processing is replaced by richer LLM-generated awareness.

**What does not change in V1.5:** graph schema, node types, supersession logic, injection format, all five CLI commands, dedup guards. The plugin is a transport upgrade only.

**The `relay install` command (V1.5 only):**
```bash
relay install   # copies plugin/relay.ts to ~/.config/opencode/plugin/relay.ts
relay uninstall # removes it
```

---

## Post-V1.5: The Cross-Tool Adapter (Phase 7)

After V1 is proven on OpenCode, the adapter interface is extracted and Claude Code is added as the second implementation.

**The adapter interface:**
```typescript
interface AgentAdapter {
  observe(
    onCompacted: (sessionId: string) => void,
    onIdle: (sessionId: string) => void
  ): () => void
  getCompactionSummary(sessionId: string): Promise<string | null>  // GET /message → compaction part
  getSessionTitle(sessionId: string): Promise<string>               // GET /session/:id → title
  exportSession(sessionId: string): Promise<ExportedSession>         // opencode session export subprocess
  getDiff(sessionId: string): Promise<FileDiff[]>
  inject(sessionId: string, message: string): Promise<void>
  triggerCompaction(sessionId: string): Promise<void>
  health(): Promise<boolean>
}
```

Claude Code implementation uses **AgentAPI** as the HTTP wrapper over the Claude Code CLI. The graph, node types, supersession logic, conflict detection, and injection loop guard remain entirely unchanged. The transport is behind the interface boundary from day one.

---

## Known Risks and Mitigations

| Risk | Severity | Mitigation |
|---|---|---|
| OpenCode SSE bugs suppress events | Medium | SSE trigger → REST fetch; reconcile on `server.connected` |
| Inner OpenCode server process orphans | Medium | Track inner PID; kill on SIGTERM; health-ping reconciliation on startup |
| Compaction infinite loop bug (OpenCode) | Medium | Trigger only below 65% token usage; `compactionInProgress` set blocks re-entry |
| Compaction cascade (Relay-triggered) | Critical | `compactionInProgress` + `recentlyCompacted` (20 min min gap) must exist before Relay triggers any compaction |
| Injection loop | Critical | `[Relay]` tag check in daemon guard; skip `updateTurnNode()` + injection on Relay-injected turns; tested before injection enabled |
| Graph stale data (supersession failure) | High | Supersede-before-inject ordering enforced; atomic writes; explicit test |
| Compaction prompt not structured (V1) | Low | V1 uses default OpenCode prompt; `buildPeerAwareness()` post-processes from graph; graceful fallback to `rawSummary` |
| Multiple processes writing `graph.json` | Low | V1 is single daemon process; all writes via `conf` atomic write; no direct `fs.writeFile` |
| OpenCode ships native session awareness | Medium | Cross-tool adapter + V1.5 plugin differentiate Relay regardless of OpenCode's roadmap |
| Developer suspicious of plugin (V1.5) | Medium | V1 works without plugin — plugin is opt-in after value is proven, not a requirement |
