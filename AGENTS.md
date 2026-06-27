# AGENTS.md — Instructions for AI Agents Working on Relay

You are working on **Relay** — a CLI tool that coordinates multiple independently-driven OpenCode sessions by intercepting OpenCode's compaction summaries, storing them in a persistent decision graph, and routing them to peer sessions. There is no third LLM. OpenCode's compaction agent does the summarization. Relay does the routing.

**V1 is a pure sidecar over HTTP and SSE. There is no plugin in V1.** The plugin (`@opencode-ai/plugin`) is a V1.5 enhancement added after V1 ships. Do not implement plugin code, do not install `@opencode-ai/plugin`, do not write `relay install` during V1 work.

**Before writing any code, read these four files in order:**

1. `context.md` — Why we are building this, the core mechanic, and constraints that cannot be violated. Read this first, every time. It prevents implementation drift.
2. `problem.md` — The exact problem being solved, who it is for, and what does not solve it. Use this to check whether a feature belongs in V1.
3. `solution.md` — The full architecture: plugin system, decision graph, compaction prompt, injection mechanics, tech stack, all five CLI commands. Use this as the source of truth for implementation decisions.
4. `roadmap.md` — Six build phases in strict dependency order, each with concrete tasks, anti-patterns, and a done-when definition. Use this to know what to build next and in what order.

---

## Rules for Working on This Codebase

### Always check context.md before adding anything new

If you are about to add a feature, a dependency, a command, or a significant abstraction, check it against `context.md` first. If it does not map to the core mechanic defined there, it does not belong in V1. Stop and ask before adding it.

### The build phases are ordered for a reason — do not skip forward

The phases in `roadmap.md` are not suggestions. Do not implement Phase 5 (plugin + injection) before Phase 4 (graph writer) is proven writing correct nodes against real sessions. Do not implement Phase 4 before Phase 3 (SSE watcher) is stable. The ordering exists because of real failure modes from real production integrations on the OpenCode SDK.

### The loop guard comes before injection — always

Before enabling any code path that calls `prompt_async` to inject into a session:
1. Confirm the `[Relay]` tag check exists in `plugin/relay.ts` — the compacting hook must return early without modifying context if the session's last turn begins with `[Relay`
2. Confirm the daemon skips injection if the target session's last turn was Relay-tagged

Test this explicitly. Do not assume it works.

### Supersede before inject — always

When writing a new Tier 1 graph node, the operation order is mandatory:
1. Find the existing Tier 1 node for this role
2. Mark it as superseded (set `supersededBy`, move to Tier 2)
3. Write the new Tier 1 node
4. Only then inject the new node into peer sessions

Never reverse steps 3 and 4. Peer sessions must never receive both old and new nodes simultaneously.

### SSE is a trigger, REST is the data source

Never write logic that depends on receiving `message.part.updated` or `message.updated` via the SSE stream. These are confirmed broken in OpenCode 1.14.42+. The correct pattern is: wait for `session.compacted` or `session.idle` via SSE, then fetch state from REST. Document this in any code touching SSE so future agents do not reintroduce the dependency.

### Use the SDK, not raw fetch

All OpenCode API calls go through `@opencode-ai/sdk`. Do not write raw `fetch` calls for OpenCode endpoints. The SDK provides typed responses, built-in retries, and SSE iteration. If an SDK method does not cover what you need, check the SDK source before writing around it.

### The graph is the source of truth

`~/.relay/graph.json` managed by `conf` is the source of truth for session coordination state. When reading peer context, read the graph. When a session compacts, write to the graph. Do not pass session state through any mechanism other than the graph and `prompt_async` injection.

### There is no plugin in V1

Do not add `@opencode-ai/plugin`. Do not write `relay install`. Do not implement any plugin hooks. V1 is pure sidecar over HTTP and SSE. The plugin directory (`plugin/`) exists in the repo as a placeholder for V1.5 work only — do not populate it during V1 implementation.

### There is no third LLM in V1

Do not add `@anthropic-ai/sdk`. Do not add any LLM call to the routing, classification, or injection path. The architecture deliberately eliminates the third LLM by using OpenCode's compaction agent as the summarizer. If you find yourself reaching for an LLM to classify or summarize something, stop — that is a design drift. Ask before proceeding.

### The dedup guards must exist before Relay-triggered compaction is enabled

Before any code path calls `POST /session/:id/compact`, both of these must be implemented and tested in `src/daemon/compaction.ts`:
- `compactionInProgress: Set<string>` — blocks re-entry while a session is already compacting
- `recentlyCompacted: Map<string, number>` — enforces a 20-minute minimum gap between compactions

Do not enable Relay-triggered compaction without these guards. The cascade failure accumulates silently and only becomes obvious when both sessions exhaust their token budgets.

### All filesystem writes to ~/.relay/ must be atomic

`graph.json` is written by the daemon on every turn and every compaction event. Use `conf`'s atomic write or `fs.rename()` from a temp file for every write. Never use `fs.writeFile()` directly on `graph.json`.

---

## The Library List — Locked for V1

You may only use the packages listed below. If you believe a task genuinely requires something outside this list, **stop and ask the user explicitly** before installing or importing anything new. Do not silently add dependencies. Do not substitute an unlisted package because it seems equivalent.

**Allowed packages — production:**

| Package | Version pin | Purpose |
|---|---|---|
| `commander` | `^15.0.0` | CLI framework — the 5 commands |
| `@opencode-ai/sdk` | latest | All OpenCode API calls — SSE, REST, types |
| `execa` | latest | Spawning `opencode serve` and `opencode attach` subprocesses |
| `get-port` | latest | Allocating free ports in range 4100–4200 |
| `conf` | latest | Registry (`~/.relay/sessions.json`) and graph (`~/.relay/graph.json`) storage |
| `chalk` | latest | Terminal color output |
| `ora` | latest | Terminal spinners |

**Allowed packages — dev only:**

| Package | Purpose |
|---|---|
| `tsx` | TypeScript runner for development |
| `tsup` | Build tool — compiles to single distributable JS |
| `typescript` | Type checking |
| `@types/node` | Node.js type definitions |

**Explicitly forbidden — do not use these regardless of how natural they seem:**

- `@opencode-ai/plugin` — plugin is V1.5, not V1. Do not add this.
- `@anthropic-ai/sdk` — there is no third LLM in V1. Do not add this.
- `openai`, `@google/generative-ai`, any other LLM SDK — same reason
- `axios`, `node-fetch`, `got`, `ky` — use `@opencode-ai/sdk` for OpenCode HTTP; Node.js built-in `fetch` for anything else
- `sqlite3`, `better-sqlite3`, `drizzle`, `prisma` — use `conf` JSON for all state in V1
- `winston`, `pino`, `bunyan` — use `console.log` with `chalk` for V1 logging
- `jest`, `vitest`, `mocha` — no test framework in V1 unless explicitly requested
- `dotenv` — no `.env` file loading; use environment variables directly
- `lodash`, `ramda`, `underscore` — use native JS/TS
- `bun` runtime — do not switch the runtime; stay on Node.js 22+ with `tsx`
- Any package not in the allowed list above

**Override rule:** If the user says "use X" or "add X", that overrides this rule for that specific package. User instruction always takes precedence.

---

## Key Technical Facts

These are confirmed bugs, constraints, and behaviors that affect every layer of the implementation. Full context is in `solution.md` and `roadmap.md`. This is the quick-reference version.

**OpenCode inner server detaches on spawn.** When `opencode serve` is started programmatically, the inner server process reparents to PID 1. Killing the outer process does not kill the inner server. Track liveness by health-pinging the port, not by PID.

**SSE stream does not support `Last-Event-ID`.** The server resubscribes fresh on reconnect. Events during the gap are permanently lost. Treat `server.connected` as a reconciliation trigger — re-fetch state from REST immediately.

**`session.idle` and `session.compacted` are reliable. `message.part.updated` is not.** Use the former as triggers. Fetch state from REST after they fire.

**`prompt_async` is fire-and-forget.** Returns 204 immediately. Use it for all injection. The synchronous `POST /session/:id/message` blocks until the AI responds — wrong for a coordination daemon.

**Relay triggers compaction, not OpenCode's overflow.** The 65% guard (not 70%, not 75%) is correct. There is a confirmed infinite loop bug if compaction is triggered when the session is already near the overflow limit. The `compactionInProgress` set prevents re-entry. The `recentlyCompacted` map enforces a 20-minute minimum gap. Both must be in place before any `POST /session/:id/compact` call.

**Two ongoing mechanisms update the graph in V1 (plus connect-time bootstrap).** `session.idle` + `GET /diff` updates the live Tier 1 node after every turn — file-level changes are captured per-turn. `session.compacted` writes a full structured node with `peerAwareness` post-processed from the current graph state. Both run in the daemon over pure HTTP. On `relay connect`, `opencode session export` bootstraps initial Tier 1 nodes from the last 15 messages — zero LLM, no cold start. The plugin's per-file-write Hook 1 and compaction-prompt Hook 3 improve granularity in V1.5 but are not needed in V1.

**There is no `/summary` HTTP endpoint.** Compaction summaries live in the message list as parts where `type === 'compaction' && summary === true`. Session titles live on `GET /session/:id`. Full history is available via `opencode session export` (CLI subprocess only).

**One Tier 1 node per role, always.** The graph never holds more than one live node per role. Every compaction replaces the previous one. This constraint prevents staleness, noise, and contradiction.

**The loop guard lives in the daemon only (V1).** Before any `updateTurnNode()` or `prompt_async` call, check if the session's last message starts with `[Relay`. If yes, skip the update and skip injection for this event cycle. In V1.5, the loop guard is additionally placed in all three plugin hooks.

**`PEER_AWARENESS` is post-processed in V1.** After intercepting a compaction summary, the daemon reads current live Tier 1 nodes for peer roles and constructs a `peerAwareness` string. This replaces what V1.5's Hook 3 would bake into the compaction prompt. Fall back to `rawSummary` if compaction sections are missing — the default OpenCode prompt does not produce structured sections.

**Conflict detection is structural, not semantic.** Two live Tier 1 nodes listing the same file in `filesChanged` = conflict. No LLM needed.

**The daemon is the only process writing `graph.json` in V1.** There are no plugin instances to create write contention. Still use `conf` atomic writes — never `fs.writeFile()` directly.

---

## Project File Map

```
relay/
├── context.md          ← START HERE every session. Core mechanic and hard constraints.
├── problem.md          ← The exact problem, who it's for, what doesn't solve it.
├── solution.md         ← Full architecture, tech stack, all design decisions.
├── roadmap.md          ← Six phases, tasks, anti-patterns, done-when definitions.
├── AGENTS.md           ← This file.
│
├── src/
│   ├── cli/
│   │   ├── index.ts            ← commander entry point, 5 commands registered
│   │   └── commands/
│   │       ├── opencode.ts     ← relay opencode --role X
│   │       ├── list.ts         ← relay list
│   │       ├── connect.ts      ← relay connect A B
│   │       ├── status.ts       ← relay status
│   │       └── history.ts      ← relay history --role X
│   │
│   ├── daemon/
│   │   ├── watcher.ts          ← SSE subscriber per session (session.idle + session.compacted)
│   │   ├── compaction.ts       ← Relay-triggered compaction + compactionInProgress/recentlyCompacted guards
│   │   ├── graph-writer.ts     ← turn-level updates (session.idle) + compaction nodes (session.compacted)
│   │   ├── bootstrap.ts        ← connect-time session export → bootstrap graph nodes + peer injection
│   │   └── injector.ts         ← routes nodes, watchlist alerts, conflict alerts via prompt_async
│   │                             (no watchlist-poller.ts — daemon handles alerts inline on session.idle)
│   │
│   ├── graph/
│   │   ├── store.ts            ← atomic reads/writes to graph.json (conf only, never fs.writeFile)
│   │   ├── node.ts             ← GraphNode type + tier management + supersession
│   │   ├── query.ts            ← getLiveNodes(), getArchived(), findConflicts()
│   │   └── parser.ts           ← parseCompactionSummary() + buildPeerAwareness()
│   │
│   ├── registry/
│   │   ├── store.ts            ← sessions.json via conf
│   │   └── health.ts           ← reconcileRegistry(), ping /global/health
│   │
│   └── opencode/               ← existing: database/home utilities (do not modify)
│
├── plugin/                     ← V1.5 ONLY — do not implement during V1
│   └── relay.ts                ← deployed to: ~/.config/opencode/plugin/relay.ts
│                                 Hook 1: tool.execute.after (real-time file tracking)
│                                 Hook 3: experimental.session.compacting (bakes peer context into prompt)
│
~/.relay/                       ← RELAY STATE (daemon reads/writes, conf atomic writes only)
  sessions.json                 ← session registry
  graph.json                    ← decision graph: all nodes, all tiers (never fs.writeFile)

├── package.json
├── tsconfig.json
└── .gitignore
```

---

## What to Do When You Are Unsure

**Unsure whether something belongs in V1:** Check `context.md` → "What Relay Is Not" and "The Core Mechanic". If it requires the plugin or a third LLM, it is V1.5 or later. If it doesn't map to the sidecar mechanisms (turn-level update on `session.idle`, compaction node on `session.compacted`, or connect-time bootstrap via session export), ask before building it.

**Unsure how something should be implemented:** Check `solution.md`. Every major component has a design decision with a "why" attached.

**Unsure what to build next:** Check `roadmap.md`. Find the current phase. Start with the first incomplete task. Do not jump to the next phase until the current phase's "Done when" is satisfied.

**A design decision in these docs conflicts with something you think is better:** Note the conflict explicitly and surface it before implementing the alternative. These documents encode validated research and real production lessons. They should not be overridden silently.
