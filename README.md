# Relay

**Coordination for independently-driven AI coding sessions.**

---

## The Problem

You're running two OpenCode sessions on the same project — one for the frontend, one for the backend. The backend session changes the auth endpoint to return a Bearer token instead of a session cookie. The frontend session doesn't know. It keeps building code that reads cookies.

Both sessions are individually correct. Together they're broken.

The fix is manual: copy the relevant context from one session into the other. Relay automates that.

---

## What Relay Does

Relay watches your OpenCode sessions. When one session makes a change that matters to another — an API contract change, an auth flow change, a shared type definition, a database schema change — Relay routes that information to the peer session automatically.

It works entirely over HTTP. No plugin installation. No configuration. Point it at your running sessions and it starts coordinating.

```
You (Terminal 1)          You (Terminal 2)
    │                          │
Frontend Session          Backend Session
    │                          │
    └──────────── Relay ───────┘
                   │
            Decision Graph
         (shared project memory)
```

The coordination happens through OpenCode's own compaction system. When a session summarizes its work, Relay intercepts that summary, stores it in a graph, and routes it to peer sessions. No third LLM. No AI classifier. OpenCode's compaction agent does the summarization — Relay does the routing.

---

## How It Works

Relay keeps a **decision graph** — one live node per session role, always current. It updates two ways:

- **Every turn** — after `session.idle`, Relay reads what files changed and updates the graph
- **Every ~20 minutes** — Relay triggers compaction on the session, intercepts the structured summary, and routes it to peer sessions with context added from the current graph

When a session changes a file that's on the watchlist (shared files like `routes/`, `schema.prisma`, `types/`), the peer session gets an alert on the same turn cycle — not at the next compaction.

---

## Usage

```bash
# Start coordinated sessions
relay opencode --role frontend
relay opencode --role backend

# Connect them
relay connect frontend backend

# See what's happening
relay status

# Browse a session's history
relay history --role backend
```

The `relay connect` terminal becomes a live feed:

```
[14:22:01] backend idle — src/auth.ts, routes/login.ts changed
[14:22:01] ⚡ watchlist hit: src/auth.ts → alerting frontend
[14:22:02] ✓ injected alert into frontend
[14:43:17] backend compacted → graph updated
[14:43:18] ✓ injected compaction summary into frontend
```

The frontend session receives:

```
[Relay · backend · compaction · 21 min ago]

GOAL: Implement JWT authentication
WORK_DONE:
• Switched auth endpoint from session cookie to Bearer token
• Updated token validation middleware
FILES_CHANGED: src/auth.ts, routes/login.ts, middleware/auth.ts
PEER_AWARENESS: Backend now uses JWT Bearer tokens — frontend auth headers need updating.

No action required unless this change affects your current work.
```

---

## What Relay Is Not

**Not an orchestrator.** Relay doesn't tell sessions what to do, spawn subagents, or delegate tasks. You drive every session. Relay just makes sure no session operates on stale assumptions.

**Not a session manager.** You can point Relay at sessions you already have running. It doesn't own them.

**Not a replacement for OMO or agent teams.** Those solve top-down task orchestration. Relay solves sideways context propagation between peer sessions you're independently driving. Different problem.

---

## Installation

```bash
npm install -g relay   # coming soon
```

For now, clone and run with `tsx`:

```bash
git clone https://github.com/your-username/relay
cd relay
npm install
npm run dev -- opencode --role frontend
```

Requires Node.js 22+ and OpenCode installed.

---

## Status

**V1 in active development.** Pure sidecar over HTTP — no plugin required. Works with any running OpenCode session.

V1.5 will add an optional OpenCode plugin for real-time per-file detection and richer compaction summaries.
