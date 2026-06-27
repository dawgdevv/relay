# Relay — Project Context

This file exists to prevent implementation drift. Read it before writing any code. It answers the question "why are we building this, exactly?" so that every implementation decision can be checked against the original intent.

---

## What We Are Building

A CLI tool called `relay` that coordinates multiple independently-driven OpenCode sessions by intercepting OpenCode's own compaction summaries, storing them in a persistent decision graph, and routing them to peer sessions. Each session contributes to the graph. Each session reads from it. The graph is the shared memory of the project across all AI sessions.

That is the entire product. Nothing more, nothing less.

---

## The One Problem We Are Solving

A developer runs two OpenCode sessions on the same project — one for the frontend, one for the backend. The backend session changes the authentication endpoint to return a Bearer token instead of a session cookie. The frontend session does not know this happened. The frontend session continues generating code that reads cookies. Both sessions are individually correct. Together they are broken.

This is **context drift between independently-driven sessions**. The developer discovers it at integration time, after both sessions have built on top of the stale assumption. The fix is manual: copy-paste the relevant context from one session into the other.

Relay automates that copy-paste — but instead of running an extra LLM to classify what's worth forwarding, Relay intercepts what OpenCode's own compaction agent already produces: a structured summary of everything the session knows, did, and decided. That summary IS the signal. Relay routes it. No inference needed.

---

## The Exact User We Are Building For

A developer who:

1. Runs multiple OpenCode sessions in parallel on the same project
2. Drives each session themselves (they are not handing control to an orchestrator)
3. Wants each session to have deep, accumulated context about its domain
4. Does not want to manually synchronize context between sessions

This is not a mass-market user. It is a specific developer profile. Do not generalize the product beyond this profile during V1.

---

## What Relay Is Not

**Not an orchestrator.** Relay does not tell sessions what to do. It does not spawn subagents. It does not delegate tasks. It observes sessions that a human is already driving and routes signal between them. The developer is always in control of every session.

**Not an observability tool.** Relay does not exist to log or visualize what sessions are doing. `relay status` and `relay history` are debugging instruments for the coordination mechanism, not the primary product. Do not expand them into a session dashboard.

**Not a session manager.** Relay starts sessions as part of its coordination setup, but it is not a process manager for OpenCode. Its session ownership is a means to an end — knowing which sessions are connected — not a feature in itself.

**Not a classifier.** Relay does not run a third LLM to decide what is worth forwarding. OpenCode's compaction agent already does that work. Relay intercepts the compaction output and routes it. Do not introduce `@anthropic-ai/sdk` or any LLM call into the routing path.

**Not Claude Code or Cursor support (yet).** V1 is OpenCode-only. The adapter interface is designed to be cross-tool but Claude Code is Phase 7. During V1 implementation, do not add Claude Code support, do not add flags for other tools, do not abstract prematurely. Get the OpenCode path working end-to-end first.

---

## The Core Mechanic

Relay is a pure sidecar in V1. It operates entirely over HTTP and SSE — no plugin installation required. The entire coordination loop runs from outside the OpenCode processes.

**V1 — pure sidecar (HTTP + SSE only):**

```
Every turn   →  session.idle fires (SSE)
                 daemon fetches GET /session/:id/message + GET /session/:id/diff (REST)
                 merges changed files + last turn text into live Tier 1 graph node
                 evaluates milestone: trigger compaction if conditions met
                 [zero LLM — per-turn, turn-level]

Every ~20min →  Relay calls POST /session/:id/compact (milestone trigger)
  or 3 hits       session.compacted fires (SSE)
  or 15 turns     daemon reads compaction summary from GET /session/:id/message
                  (filter: type === 'compaction' && summary === true — no /summary endpoint)
                  parses structured sections, writes new Tier 1 node, supersedes old
                  Relay post-processes: adds PEER_AWARENESS from current graph state
                  injects into peer sessions via POST /session/:id/prompt_async
                  [one LLM call — scheduled, session-level rich summary]

On connect    →  relay connect exports both sessions via opencode session export
  (once)          extracts last 15 messages + edit/write tool history
                  writes bootstrap Tier 1 nodes, injects [Relay · role · bootstrap] to peers
                  [zero LLM — connect-time only, full-fidelity history]
```

**V1.5 — optional plugin enhancement (`relay install`):**

Once the user sees the value and opts in, the plugin adds two improvements:

```
Every file write  →  tool.execute.after (Hook 1)
                      real-time per-file detection, not just per-turn
                      watchlist hits arrive in seconds, not at turn end

Before compaction →  experimental.session.compacting (Hook 3)
                      peer context is injected INTO the compaction prompt
                      compaction summary naturally includes PEER_AWARENESS
                      (V1 adds PEER_AWARENESS via post-processing; V1.5 bakes it in)
```

The plugin makes Relay better. It does not make Relay possible. V1 delivers full coordination value without any plugin.

Every line of V1 implementation code maps to one of the sidecar mechanisms above (turn-level update, compaction node, or connect-time bootstrap). If it does not, ask whether it belongs in V1.

---

## The Decision Graph — Rules That Cannot Be Broken

The graph is the persistent shared memory of the project. It has one structural rule that keeps it healthy forever:

**One Tier 1 (live) node per role, always.**

When the backend session compacts, its new compaction summary becomes the new Tier 1 backend node. The previous Tier 1 backend node is immediately marked as superseded and moved to Tier 2. Tier 1 never grows beyond the number of roles. It is always current. It is always small enough to inject in full.

The three tiers:
- **Tier 1 (live):** one per role, always the latest compaction summary, always injected to peers
- **Tier 2 (recent):** the last 3 compaction nodes per role, 72-hour retention, injected only if peer hasn't seen them
- **Tier 3 (archive):** everything older than 72 hours, never auto-injected, queryable via `relay history`

Supersession is explicit — each new Tier 1 node carries a `supersedes` field pointing to the node it replaces. When Relay queries the graph, it only traverses non-superseded Tier 1 and Tier 2 nodes. Stale data is never injected.

---

## The Key Constraints That Cannot Be Violated

**1. Never inject into a session that is mid-turn.** Check that the target session is idle before calling `prompt_async`. Injecting into an active session produces unpredictable behavior.

**2. Always tag injected messages with `[Relay]`.** The plugin must skip compaction hook processing for any session whose last turn begins with `[Relay`. The daemon must skip injection if the session's current turn was triggered by Relay. Without this, injection creates a feedback loop.

**3. SSE is a trigger, REST is the data source.** OpenCode 1.14.42+ has a confirmed bug where `message.part.updated` events from `SyncEvent.run()` are not delivered via SSE. The observation pattern is: wait for `session.compacted` or `session.idle` via SSE, then fetch the full message state from REST. Do not build any logic that depends on streaming partial content through SSE.

**4. The inner OpenCode server process detaches on spawn.** When `opencode serve` is started programmatically, the inner server process immediately reparents to PID 1. Killing the outer spawn does not kill the inner server. Track liveness by health-pinging the port. Kill by port/PID explicitly on SIGTERM. Reconcile the registry on every startup by pinging all stored ports.

**5. Relay triggers compaction — OpenCode's overflow threshold is not the trigger.** Relay calls `POST /session/:id/compact` proactively when milestone conditions are met: 3+ shared file hits since last compaction, OR 20 minutes elapsed, OR 15 turns accumulated — AND session is idle AND token usage is below 65%. There is a confirmed OpenCode bug where compaction enters an infinite loop if triggered near the overflow limit (overflow → compact → still overflow → loop). The 65% guard prevents this. Never trigger at 75%+ usage.

**6. Compaction deduplication guards are mandatory.** Without them the system creates a compaction cascade: a session compacts → Relay injects summary into peer → peer goes idle → Relay triggers compaction on peer → peer injects → original session compacts again → loop. Two data structures prevent this:
   - `compactionInProgress: Set<string>` — session IDs currently compacting, checked before triggering
   - `recentlyCompacted: Map<string, number>` — session ID → last compaction timestamp, enforces 20-minute minimum gap
   Both must exist in the daemon before Relay-triggered compaction is enabled.

**7. Supersession before injection.** When writing a new Tier 1 node, always mark the previous Tier 1 node for this role as superseded before injecting the new node into peer sessions. Peer sessions must never receive both old and new nodes simultaneously.

**8. Conflict detection by file ownership.** If two live Tier 1 nodes from different roles both list the same file as changed, that IS a conflict — flag it and inject a conflict alert into both sessions. Do not try to resolve conflicts automatically. Surface them to the developer.

**9. All writes to `~/.relay/` must be atomic.** The daemon writes `graph.json` on every turn and compaction event. Use `conf`'s atomic write or `fs.rename()` from a temp file. A half-written graph node read by any other process produces silent, hard-to-debug corruption.

**10. The plugin is V1.5, not V1.** Do not add `@opencode-ai/plugin`, do not write plugin hooks, do not add `relay install` during V1 implementation. The sidecar architecture delivers full coordination value via pure HTTP. The plugin is an opt-in enhancement added after V1 ships and proves value.

---

## The Tech Stack (locked for V1)

- **Runtime:** Node.js 22+, TypeScript, `tsx` for dev, `tsup` for build
- **OpenCode API:** `@opencode-ai/sdk` — all HTTP and SSE calls
- **CLI:** `commander` — 5 commands: `opencode`, `list`, `connect`, `status`, `history`
- **Process spawning:** `execa`
- **Port allocation:** `get-port`
- **Registry + Graph:** `conf` — `~/.relay/sessions.json` and `~/.relay/graph.json`
- **Terminal output:** `chalk` + `ora`

**`@opencode-ai/plugin` is NOT in the V1 stack.** The plugin is a V1.5 enhancement. V1 is pure sidecar over HTTP.

**`@anthropic-ai/sdk` is NOT in the V1 stack.** The architecture eliminates the need for a third LLM. OpenCode's compaction agent does the summarization. Relay does the routing. Do not add any LLM call to the routing path.

Do not add dependencies outside this list without a specific reason. Do not use SQLite for V1 — both stores are `conf` JSON. Do not use axios or node-fetch.

---

## The Build Order (non-negotiable)

Phase 1: Registry + process bootstrap (`relay opencode --role X`)
Phase 2: Crash recovery + `relay list`
Phase 3: SSE watcher loop (logs `session.idle` and `session.compacted`, no graph writes yet)
Phase 4: Sidecar graph writer (turn-level node update on `session.idle`; compaction node on `session.compacted`; log only, no injection)
Phase 5: Injection + dedup guards (`[Relay]` loop guard, `compactionInProgress`/`recentlyCompacted` guards, `prompt_async` enabled, Relay-triggered compaction enabled)
Phase 6: `relay connect` + `relay status` + `relay history` wired end-to-end

Do not skip phases. Phase 4 must run in log-only mode against real sessions — verify that both graph update mechanisms produce correct, parseable nodes before Phase 5 enables injection. The dedup guards must exist before Relay-triggered compaction is enabled in Phase 5.

---

## The One Thing That Determines Whether Relay Is Useful

The graph update cycle and the deduplication guards that keep it stable.

The graph is useful if it is current and if it never cascades. Connect-time session export bootstrap eliminates the cold-start window — peers have context from the moment `relay connect` runs, not after the first compaction 20–30 minutes later. `session.idle` + diff keeps the graph current at the turn level — every turn the live node is updated with what changed. Relay-triggered compaction keeps it current at the summary level on a predictable schedule. These mechanisms together mean the graph is never empty at connect, never more than one turn stale for file changes, and never more than 20 minutes stale for full structured summaries.

The dedup guards are the difference between a system that runs stably and one that cascades into a compaction loop that burns tokens and fills both sessions with noise. They are not optional. They go in before Relay-triggered compaction goes in.

When in doubt about an implementation decision, ask: does this keep the graph more current, or does this prevent the system from cascading? If neither, deprioritize it for V1.

---

## What Success Looks Like for V1

Two OpenCode sessions already running on the same project. The developer runs `relay connect frontend backend`. No plugin installation. No session restart. It just connects.

Within seconds, Relay exports both sessions, seeds bootstrap graph nodes from their recent history, and injects each session's context into its peer — no waiting for the first compaction cycle.

The backend session edits `routes/auth.ts`. On the next `session.idle`, the daemon fetches the diff, sees `routes/auth.ts` changed, updates the live Tier 1 backend graph node, and sends a watchlist alert to the frontend session within seconds of the turn completing.

Across the next 15 turns, the daemon tracks activity. After 20 minutes, Relay triggers compaction on the backend session — at 65% token usage. The compaction LLM produces a structured summary. Relay intercepts it, post-processes it to add a `PEER_AWARENESS` field derived from the current frontend graph node, writes the new Tier 1 backend node (superseding the previous), and injects the full summary into the frontend session.

The developer did nothing manually. No plugin was installed. The graph never went more than one turn stale for file-level changes and never more than 20 minutes stale for full summaries.

That is V1.
