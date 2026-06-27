# How Relay Works

## The Model: Teammates at a Standup

Relay is a **peer-to-peer session coordination bus** backed by a **persistent decision graph**. Each session is independently operated by a developer, has its own deep accumulated context, makes its own decisions, and contributes to a shared graph. When one session's compaction fires, its structured summary becomes a graph node that is routed to peer sessions. Each session reads the graph; each session writes to it.

```
You (Terminal 1)              You (Terminal 2)
    │                              │
Frontend Session            Backend Session
    │                              │
    │  ┌── Relay Plugin ──┐        │  ┌── Relay Plugin ──┐
    │  │ compacting hook  │        │  │ compacting hook  │
    │  │ reads graph →    │        │  │ reads graph →    │
    │  │ enriches prompt  │        │  │ enriches prompt  │
    │  └──────────────────┘        │  └──────────────────┘
    │                              │
    └──────── Relay Daemon ─────────┘
              │
         Decision Graph
        ~/.relay/graph.json
         (one live node per role)
```

No orchestrator. No hierarchy. No third LLM. OpenCode's compaction agent does the summarization — Relay intercepts the output, stores it as a graph node, and routes it to peers.

---

## V1 — Pure Sidecar Architecture

Relay V1 operates entirely over HTTP and SSE. No plugin installation required. The developer runs `relay connect` pointing at their existing OpenCode servers and coordination begins immediately.

```
~/.relay/
  sessions.json   ← port, pid, sessionId per role
  graph.json      ← all graph nodes (live + archived)
```

All writes to these files are atomic — `conf` atomic write or `fs.rename()` from a temp file. Never use `fs.writeFile()` directly.

### Daemon Loop 1 — SSE Subscriber (one per session)

Subscribes to `client.event.list()`. Processes two event types:

**On `session.idle`:**
1. Call `GET /session/:id/message` — get last turn text
2. Call `GET /session/:id/diff` — get changed files this turn
3. Update live Tier 1 graph node for this role: merge `filesChanged`, append notable text from last turn to `workDone` if present
4. Check `filesChanged` against project watchlist — if any match, immediately inject a watchlist alert to peer sessions via `prompt_async` (no poller needed in pure sidecar — daemon does it directly)
5. Evaluate milestone conditions for Relay-triggered compaction:
   ```typescript
   const shouldCompact = (
     watchlistHitsThisSession >= 3   ||
     minutesSinceLastCompaction > 20 ||
     turnsThisSession >= 15
   ) && tokenUsage < 0.65
        && !compactionInProgress.has(sessionId)
        && (Date.now() - (recentlyCompacted.get(sessionId) ?? 0)) > 20 * 60_000
   ```
6. If milestone met: add to `compactionInProgress`, call `POST /session/:id/compact`
7. Loop guard: if last message starts with `[Relay`, skip steps 3–6 entirely

**On `session.compacted`:**
1. Call `GET /session/:id/message`, find the most recent part where `type === 'compaction' && summary === true` (see [OpenCode Summary Sources](#opencode-summary-sources))
2. Parse structured sections (GOAL / WORK_DONE / FILES_CHANGED / DECISIONS / REMAINING)
3. **Post-process to add peer awareness:** read current live Tier 1 nodes for all peer roles, construct a `peerAwareness` sentence from their current state — "Backend session is implementing JWT auth, affecting routes/auth.ts"
4. Write new Tier 1 node (with the post-processed `peerAwareness`) → supersede previous → move old to Tier 2
5. Run conflict detection: check new node's `filesChanged` against other live Tier 1 nodes
6. Inject new node into all peer sessions via `prompt_async`
7. If conflict found, inject conflict alert into both sessions
8. Remove from `compactionInProgress`, update `recentlyCompacted`

**Note on V1 vs V1.5 for peer awareness in compaction:**
In V1, `PEER_AWARENESS` is added by Relay post-processing the summary after compaction. In V1.5 (plugin), peer awareness is baked into the compaction prompt itself so the compaction LLM writes the `PEER_AWARENESS` section directly. The peer session receives equally useful information in both cases — the path to get there differs.

---

## OpenCode Summary Sources

OpenCode has three distinct ways to read session context. People often refer to these interchangeably as "the summary endpoint." There is no dedicated `GET /summary` route. Each source has a different mechanism, output fidelity, and Relay use case.

### 1 — Session Title (lightweight, automatic)

OpenCode auto-generates a `title` on every session from the first user message, using a small model. Default titles follow `New session - {ISO timestamp}` until replaced.

- **Access:** `GET /session/:id` — the `title` field on the session object
- **Output:** One sentence. Not structured. Not useful for graph node content.
- **Relay use:** `relay list` — human-readable labels per session. Zero LLM cost, always available.

### 2 — Compaction Summary (rich, on-demand)

When `SessionCompaction.process()` runs, OpenCode creates a synthetic assistant message with `mode: "compaction"` and a part where `type === 'compaction' && summary === true`. This is the rich structured summary — everything the session knows, did, and decided.

- **Access:** `GET /session/:id/message` — scan messages for the compaction part. No dedicated endpoint.
- **Output:** Full compaction text, parseable into GOAL / WORK_DONE / FILES_CHANGED / DECISIONS / REMAINING when the prompt produces structured sections.
- **Relay use:** Watcher loop on `session.compacted` — primary graph node content after every compaction.

**Extraction (one REST call, no plugin):**

```typescript
const messages = await client.session.message.list({
  path: { id: sessionId }
})

const compactionMessage = [...messages]
  .reverse()
  .find(msg =>
    msg.parts.some(p => p.type === 'compaction' && p.summary === true)
  )

const summaryPart = compactionMessage?.parts.find(
  p => p.type === 'compaction' && p.summary === true
)

const summaryText = summaryPart?.text  // full compaction summary text
```

### 3 — Session Export (full fidelity, CLI only)

The OpenCode CLI exposes `opencode session export` — full session data as JSON including all messages, parts, tool calls, and metadata. Unlike compaction (lossy, potentially truncating detail), export preserves exact decisions, rationale, and context.

- **Access:** Subprocess only — not an HTTP endpoint:
  ```typescript
  const { stdout } = await execa('opencode', [
    'session', 'export', sessionId, '--format', 'json'
  ])
  const fullSession = JSON.parse(stdout)
  ```
- **Output:** Complete uncompressed session history.
- **Relay use:** `relay connect` — once at startup, before the watcher loop. Export both sessions, extract the last 10–15 messages, seed bootstrap graph nodes, inject peer context immediately. No waiting for the first compaction cycle.

### When Relay Uses Each

```
Session title (GET /session/:id)
  → relay list
  → human-readable label per session
  → zero LLM cost, always available

Compaction summary (GET /session/:id/message → filter summary:true)
  → watcher loop on session.compacted
  → structured milestone summary
  → primary graph node content after compaction

Session export (opencode session export :id --format json)
  → relay connect (once, at startup)
  → full uncompressed history
  → last N messages bootstrap initial graph nodes
  → richer initial context than waiting for first compaction
```

---

## V1.5 — Optional Plugin Enhancement

After V1 ships and proves value, `relay install` adds two improvements via the OpenCode plugin system. The plugin installs to `~/.config/opencode/plugin/relay.ts` and loads automatically in all sessions.

**What the plugin adds:**

**`tool.execute.after`** — real-time per-file detection. Instead of waiting for `session.idle` to see what changed, the plugin fires after every file write. Watchlist alerts arrive in seconds of the file being written, not at end of turn.

**`experimental.session.compacting`** — cross-session aware compaction. The plugin injects peer graph nodes into the compaction prompt before the LLM runs and replaces the prompt with Relay's structured format. The compaction LLM writes `PEER_AWARENESS` directly rather than Relay constructing it post-hoc.

**What does not change between V1 and V1.5:** The graph, the node schema, the supersession logic, the injection format, the dedup guards, all five CLI commands. The plugin is a transport upgrade, not an architecture change.

**Why the plugin is V1.5 not V1:** Most OpenCode issues in production are caused by misbehaving plugins. The troubleshooting guide starts with "disable plugins first." Developers are conditioned to be suspicious of plugins. Requiring a plugin installation before Relay can provide any value creates a friction barrier that prevents adoption. V1 delivers the full coordination value with zero installation. The plugin makes it better — it does not make it possible.

---

## Deduplication Guards

These two data structures live in the daemon process and prevent compaction cascades. They are mandatory before Relay-triggered compaction is enabled.

```typescript
// in the daemon process — module scope
const compactionInProgress = new Set<string>()       // sessionIds currently compacting
const recentlyCompacted = new Map<string, number>()  // sessionId → last compaction timestamp (ms)

function canTriggerCompaction(sessionId: string, tokenRatio: number): boolean {
  if (compactionInProgress.has(sessionId)) return false
  if (tokenRatio >= 0.65) return false
  const lastCompacted = recentlyCompacted.get(sessionId) ?? 0
  const minutesSince = (Date.now() - lastCompacted) / 60_000
  return minutesSince >= 20
}

// call before triggering
compactionInProgress.add(sessionId)

// call after session.compacted received
compactionInProgress.delete(sessionId)
recentlyCompacted.set(sessionId, Date.now())
```

Without these guards: session A compacts → Relay injects summary into B → B goes idle → Relay evaluates milestone on B → B compacts → Relay injects into A → A goes idle → cascade. Both sessions fill with context and burn tokens in an infinite compaction loop.

---

## The Decision Graph

The graph is the persistent shared memory of the project. It lives at `~/.relay/graph.json` and is managed by `conf`.

### The One Rule: One Live Node Per Role

The graph never grows unbounded. One Tier 1 node per role, always. Every compaction replaces the previous one. The graph always contains exactly `number_of_roles` live nodes — always current, always small enough to inject in full.

### Three Tiers

```
Tier 1 — Live (hot)
  One node per role. Always the latest compaction summary.
  Continuously updated between compactions by Hook 1+2 (file events + turn flush).
  Superseded by next compaction — moved to Tier 2 immediately.

Tier 2 — Recent (warm)
  Last 3 compaction nodes per role, retained for 72 hours.
  Injected only to sessions that haven't seen them yet.
  Moved to Tier 3 after 72 hours.

Tier 3 — Archive (cold)
  Everything older than 72 hours.
  Never auto-injected. Queryable via: relay history --role backend
  Retained for the full project lifetime.
```

### Node Schema

The Tier 1 live node is continuously mutated by Hook 2 (turn flush) between compaction cycles. When a compaction fires, a new Tier 1 node is created from the compaction output, and the previous one is moved to Tier 2.

```typescript
type GraphNode = {
  id: string                        // uuid
  role: string                      // 'frontend' | 'backend' | 'infra' | etc.
  sessionId: string
  port: number
  createdAt: number                 // when this node was first created (compaction time)
  lastActivity: number              // updated by Hook 2 on every turn flush

  // populated at compaction — structured sections from Relay compaction prompt
  goal: string                      // GOAL: section
  workDone: string[]                // WORK_DONE: section (also appended by Hook 2)
  filesChanged: string[]            // FILES_CHANGED: section (also updated by Hook 2)
  decisions: string[]               // DECISIONS: section
  remaining: string[]               // REMAINING: section
  peerAwareness: string             // PEER_AWARENESS: section
  rawSummary: string                // full compaction text (fallback for malformed output)

  // graph metadata
  tier: 1 | 2 | 3
  supersedes: string | null         // id of the node this one replaces
  supersededBy: string | null       // id of the node that replaced this one
  propagatedTo: string[]            // session ids that received this node
}
```

### Supersession Is Explicit

When a new Tier 1 node is written:
1. Find the current Tier 1 node for this role
2. Set its `supersededBy` to the new node's id, move it to Tier 2
3. Set the new node's `supersedes` to the old node's id
4. Write the new node as Tier 1
5. Only then inject into peer sessions

Peer sessions never see both old and new nodes simultaneously.

### Conflict Detection — No LLM Required

If two live Tier 1 nodes from different roles both list the same file in `filesChanged`, that is a structural conflict. Relay detects it by checking file ownership after every graph write:

```typescript
const conflict = findFileConflicts(graph.getLiveTier1Nodes())
if (conflict) {
  for (const role of conflict.roles) {
    await inject(role, formatConflictAlert(conflict))
  }
}
```

Relay flags the conflict and injects an alert into both sessions. It does not attempt to resolve the conflict — that is the developer's decision.

---

## The Compaction Prompt

The plugin replaces OpenCode's default compaction prompt with a Relay-structured version. This makes the output directly parseable as a graph node without any inference:

```
You are generating a structured handoff summary for a multi-session project.
Another process (Relay) will read this summary and share it with peer sessions.
You MUST structure your response exactly as shown — no prose, no deviation.

GOAL: [one sentence — what this session is working toward right now]
WORK_DONE:
- [bullet — specific change made this compaction cycle]
- [bullet — ...]
FILES_CHANGED: [comma-separated file paths, relative to project root]
DECISIONS:
- [bullet — architectural decision made, with reasoning]
- [bullet — ...]
REMAINING:
- [bullet — what comes next in this session's work]
- [bullet — ...]
PEER_AWARENESS: [one sentence — the single most important thing peer sessions need to know immediately]
```

Relay parses this by section header. Each section maps directly to a `GraphNode` field. No LLM inference. No ambiguity.

---

## Relay-Triggered Compaction

Relay owns the compaction cadence — it does not wait for OpenCode's overflow threshold (75%). Compaction quality degrades when the session is already near the token limit. Triggering at 65% produces better summaries and prevents the confirmed infinite-loop bug (overflow → compact → still overflow → loop).

**Milestone conditions (any one sufficient, all guards must pass):**
```typescript
const milestoneReached = (
  watchlistHitsThisSession >= 3  ||
  minutesSinceLastCompaction > 20 ||
  turnsThisSession >= 15
)
const guardsPass = (
  sessionIsIdle                                              &&
  tokenUsage < 0.65                                          &&
  !compactionInProgress.has(sessionId)                       &&
  (Date.now() - (recentlyCompacted.get(sessionId) ?? 0)) > 20 * 60_000
)
if (milestoneReached && guardsPass) trigger()
```

**`relay connect` startup sequence — export bootstrap (not initial compaction):**

Relay does not wait for the first compaction cycle to populate the graph. On connect, it exports both sessions and seeds bootstrap nodes immediately:

```
relay connect frontend backend

  step 1: export both sessions
    execa opencode session export <frontend-id> --format json
    execa opencode session export <backend-id>  --format json

  step 2: extract last 15 messages from each
    filter: role === 'assistant', last 15 turns
    collect: tool calls where tool === 'edit' or 'write'
    collect: text parts for decision extraction

  step 3: write bootstrap graph nodes
    frontend node: filesChanged from tool history, text from last turn
    backend node:  filesChanged from tool history, text from last turn

  step 4: immediately inject bootstrap context into each peer
    frontend gets: backend's bootstrap node as [Relay · backend · bootstrap]
    backend gets:  frontend's bootstrap node as [Relay · frontend · bootstrap]

  step 5: start watcher loop
    from this point: session.idle + diff + session.compacted as normal
```

Both sessions have each other's current context within seconds of connect. Relay-triggered compaction continues on the normal milestone schedule (20 min / 3 watchlist hits / 15 turns) — bootstrap replaces the old "trigger compaction on connect" pattern, which burned tokens and added latency before any coordination value.

---

## The Technical Stack

| Layer | Technology | Reason |
|---|---|---|
| Runtime (dev) | `tsx` | 25x faster than ts-node, zero config, ESM-native |
| Runtime (prod) | `tsup` → single JS binary | npm-installable CLI |
| OpenCode API | `@opencode-ai/sdk` | Official, fully typed, SSE + REST built-in |
| CLI | `commander` | Zero deps, right size for 5 commands |
| Process spawning | `execa` | Spawning `opencode serve` and `opencode attach` |
| Port allocation | `get-port` | Guaranteed free port, one line |
| Registry | `conf` → `~/.relay/sessions.json` | Session registry, atomic JSON |
| Graph | `conf` → `~/.relay/graph.json` | Decision graph, atomic JSON |
| Terminal output | `chalk` + `ora` | Color and spinner |

**`@opencode-ai/plugin` is not in the V1 stack.** The plugin is a V1.5 enhancement. V1 is pure sidecar over HTTP.

**`@anthropic-ai/sdk` is not in the stack.** The architecture eliminates the need for a third LLM. OpenCode's compaction agent produces all summaries. Relay routes them.

---

## The Five Commands

**`relay opencode --role <name>`**
Allocates a free port, spawns `opencode serve --port <N>`, confirms health, stores `{ role, port, pid, sessionId, directory }` in `~/.relay/sessions.json`, launches `opencode attach http://localhost:<N>` for the developer. Also ensures the Relay plugin is installed at `~/.config/opencode/plugin/relay.ts`.

**`relay list`**
Reads the registry, pings `GET /global/health` on each port, fetches `GET /session/:id` for live sessions to display the auto-generated `title` as a human-readable label. Renders live vs dead sessions with roles, ports, directories, titles, and the last time each session compacted.

**`relay connect <roleA> <roleB>`**
Exports both sessions via `opencode session export`, writes bootstrap Tier 1 nodes from the last 15 messages, injects bootstrap context into each peer, then starts the watcher daemon. Prints a live feed of every compaction event and watchlist hit. Runs until SIGINT.

**`relay status`**
Reads the graph and injection log. Renders: for each role, the current Tier 1 node summary, when it was last compacted, and what was injected into which peer. The instrument panel.

**`relay history --role <name>`**
Renders all Tier 2 and Tier 3 nodes for a given role in reverse chronological order — the full decision history of that session over the project lifetime.

---

## The Registry and Graph Stores

**`~/.relay/sessions.json`** — session registry:

```typescript
interface RelayRegistry {
  sessions: {
    [role: string]: {
      port: number
      pid: number
      sessionId: string
      directory: string
      startedAt: string
      lastCompacted: string | null
    }
  }
  connections: Array<{ from: string; to: string }>
  watchlist: string[]               // file paths to alert on between compactions
  injectionLog: Array<{
    timestamp: string
    fromRole: string
    toRole: string
    nodeId: string
    type: 'compaction' | 'watchlist-alert' | 'conflict-alert'
  }>
}
```

**`~/.relay/graph.json`** — decision graph:

```typescript
interface RelayGraph {
  projectPath: string
  nodes: GraphNode[]
  lastUpdated: number
}
```

On every Relay startup: ping health on all registered ports, remove dead entries. On SIGTERM/exit: kill all tracked server PIDs, flush injection log.

---

## Key Design Decisions and Why

**Why three summary sources, two ongoing graph update mechanisms?**
Connect-time bootstrap (session export) eliminates the cold-start problem — the graph is populated from minute one, not after the first compaction 20–30 minutes in. Two mechanisms keep it current after connect: `session.idle` + diff for turn-level file changes (watchlist alerts within seconds), and `session.compacted` for rich structured milestone summaries. Compaction alone would leave peers blind between compactions; turn-level updates alone lack structured decision history. Bootstrap + both ongoing mechanisms together make coordination immediately useful and continuously current.

**Why session export bootstrap instead of initial compaction on connect?**
Triggering compaction at connect burns tokens, adds latency, and risks the cascade if dedup guards are not fully wired. Session export is lossless, synchronous, and requires no LLM call. Extracting the last 15 messages plus edit/write tool history produces richer initial context than a fresh compaction would for sessions that already have history. Compaction remains on the normal milestone schedule after connect.

**Why does Relay trigger compaction rather than waiting for OpenCode's 75% threshold?**
OpenCode compacts at 75% token usage. At that point, the model is already somewhat degraded — quality drops significantly after ~50% context. Triggering at 65% means the compaction LLM has more headroom to reason clearly about what happened, producing higher-quality graph nodes. Earlier compaction also means the session's context is regularly refreshed, not just rescued at overflow. Additionally, the overflow-triggered compaction has a known infinite-loop bug — triggering early eliminates the risk entirely.

**Why does `session.idle` update the graph directly in V1 (no plugin hook)?**
The HTTP SSE stream exposes `session.idle` as a reliable event. The daemon subscribes to it, fetches the diff immediately via `GET /session/:id/diff`, and updates the live Tier 1 node. This gives turn-level granularity without any plugin. In V1.5, the plugin's `tool.execute.after` improves this to file-level granularity within the turn — but the per-turn update via HTTP is sufficient for V1 coordination.

**Why is `PEER_AWARENESS` post-processed in V1 instead of baked into the compaction prompt?**
Without the plugin, the compaction LLM runs with its default prompt — it cannot know about peer sessions. Relay reads the compaction summary after it's generated, reads the current live Tier 1 nodes for peer roles, and constructs a `peerAwareness` field from them before writing the graph node and injecting into peers. The peer session receives equally useful information. In V1.5 the plugin bakes this awareness directly into the compaction prompt, making the compaction LLM itself aware of peers when it writes the summary. Better output, same result.

**Why are `compactionInProgress` and `recentlyCompacted` mandatory?**
Without them: A compacts → inject into B → B goes idle → milestone check passes on B → B compacts → inject into A → A goes idle → A compacts → infinite cascade. Two in-memory sets in the daemon prevent this entirely. They cost nothing. They go in before Relay-triggered compaction goes in.

**Why one Tier 1 node per role?**
Without this constraint, the graph grows unbounded, fills with superseded and contradictory nodes, and injects stale data into peer sessions. The single-node-per-role rule prevents staleness, noise, and contradiction at the structural level — before any code runs.

**Why `prompt_async` instead of `POST /session/:id/message`?**
`prompt_async` returns 204 immediately. The synchronous endpoint blocks until the AI finishes responding. A daemon injecting into multiple sessions simultaneously cannot block on each.

**Why `conf` JSON instead of SQLite?**
A project with five roles running for a week has ~35 archive nodes. SQLite adds a native dependency, a migration story, and a build step for what is a flat array filter. `conf` is a JSON file you can `cat` and debug in 10 seconds.

---

## The Project File Structure

```
relay/
  src/
    cli/
      index.ts              ← commander entry point
      commands/
        opencode.ts         ← relay opencode --role X
        list.ts             ← relay list
        connect.ts          ← relay connect A B
        status.ts           ← relay status
        history.ts          ← relay history --role X

    daemon/
      watcher.ts            ← SSE subscriber per session (session.idle + session.compacted)
      compaction.ts         ← Relay-triggered compaction + compactionInProgress/recentlyCompacted guards
      graph-writer.ts       ← turn-level updates (session.idle) + compaction nodes (session.compacted)
      bootstrap.ts          ← connect-time session export → bootstrap graph nodes + peer injection
      injector.ts           ← routes nodes, watchlist alerts, conflict alerts via prompt_async

    graph/
      store.ts              ← atomic reads/writes to graph.json (never fs.writeFile directly)
      node.ts               ← GraphNode type + tier management + supersession logic
      query.ts              ← getLiveNodes(), getArchived(), findConflicts()
      parser.ts             ← parseCompactionSummary() + buildPeerAwareness() + extractBootstrapFromExport()

    registry/
      store.ts              ← sessions.json via conf
      health.ts             ← reconcileRegistry(), ping /global/health

    opencode/               ← existing: database/home utilities (do not modify)

  plugin/                   ← V1.5 ONLY — do not build in V1
    relay.ts                ← deployed to: ~/.config/opencode/plugin/relay.ts
                              Hook 1: tool.execute.after (real-time file tracking)
                              Hook 3: experimental.session.compacting (bakes peer context into prompt)

  package.json
  tsconfig.json
```

---

## How This Differs from Orchestration

| Dimension | OMO / Agent Teams | Relay |
|---|---|---|
| Who drives each session? | The orchestrator AI | The developer |
| Session context depth | Shallow, task-scoped | Deep, accumulated over hours |
| Communication model | Top-down delegation | Compaction graph routing |
| What gets coordinated | Who does which task | What each session knows and decided |
| Coordination signal | Task instructions | Structured compaction summaries |
| Human role | Supervisor | Driver of every session |
| LLM cost of coordination | N/A (built-in) | Zero — uses OpenCode's own compaction LLM |

---

## The Cross-Tool Vision (Post-V1)

Every architectural decision in V1 is made assuming the transport will be swapped in Phase 7. The adapter interface isolates tool-specific behavior:

```typescript
interface AgentAdapter {
  observe(onCompacted: (sessionId: string) => void, onIdle: (sessionId: string) => void): () => void
  getCompactionSummary(sessionId: string): Promise<string | null>  // GET /message → compaction part
  getSessionTitle(sessionId: string): Promise<string>               // GET /session/:id → title
  exportSession(sessionId: string): Promise<ExportedSession>         // opencode session export subprocess
  getDiff(sessionId: string): Promise<FileDiff[]>
  inject(sessionId: string, message: string): Promise<void>
  triggerCompaction(sessionId: string): Promise<void>
  health(): Promise<boolean>
}
```

OpenCode implements this adapter over HTTP. Claude Code implements it over AgentAPI. The graph, the node types, the supersession logic, the injection loop guard — all of it stays entirely unchanged. The transport is behind the interface boundary from day one.
