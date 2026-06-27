# The Problem Relay Solves

## The Core Pain: Context Drift Across Independently-Driven Sessions

When a developer works on a large project using multiple AI coding sessions in parallel — one for the frontend, one for the backend, one for infrastructure — each session builds up deep, accurate context about its own domain. But these sessions are blind to each other.

The backend session changes the auth token format from session cookies to Bearer tokens. The frontend session, still operating on its stale understanding, generates code that reads cookies. Both pieces of code are correct in isolation. Together they are broken. Nobody catches it until integration time.

This is **context drift** at the session coordination layer. It is not a bug in any individual AI tool. It is an architectural gap between independently-driven sessions that have no mechanism to propagate decisions to their peers.

Nearly 65% of enterprise AI failures in 2025 were attributed to context drift or memory loss during multi-step reasoning — agents failing silently, producing plausible-looking output while operating on degraded or incomplete understanding. Relay targets exactly this failure mode, but at the developer tooling layer rather than inside a single agent.

---

## Why This Hurts More Than It Looks

The damage is silent and cumulative. A session does not crash when it operates on wrong assumptions — it generates confident, well-structured, wrong code. The developer reviewing that code has to catch the inconsistency manually, which requires understanding both sessions' contexts simultaneously. That is the exact thing that becomes impossible as each session grows longer and more specialized.

59% of developers regularly use three or more AI tools. When context is inconsistent across those tools, the problem compounds silently into entire features without anyone catching it.

The practical result is that developers spend significant time doing manual context synchronization:

- Copy-pasting relevant decisions from one session into another
- Re-explaining the same architectural choice to each session separately
- Discovering mid-PR that two sessions made incompatible assumptions
- Restarting sessions with context summaries just to ensure alignment

This is a coordination tax on every multi-session workflow. It scales with the number of sessions, the length of each session, and the rate of cross-domain decisions. The longer you work, the worse it gets.

There is also a **cold-start gap**: even after two sessions are linked, coordination tools that wait for the first compaction cycle leave peers blind for 20–30 minutes while each session accumulates enough turns to trigger a milestone summary. Relay closes this gap at connect time by exporting session history and bootstrapping the graph immediately — before any compaction fires.

---

## What Does Not Solve This

### Orchestration Tools (OMO, Agent Teams)

OMO and similar tools solve **top-down task delegation**. An orchestrator spawns subagents, assigns tasks, and collects results. This eliminates the need for peer coordination because there are no peers — there is a commander and there are workers.

But this model requires handing control to an orchestrator. The developer is no longer driving each session. The subagents have shallow, task-scoped context — they receive a delegated instruction and execute it. They do not accumulate deep domain understanding over hours of work.

For developers who want to remain in control of every session, who want each AI session to have rich accumulated context about its domain, and who are building systems complex enough that they don't trust an AI orchestrator to make cross-domain architectural decisions autonomously — orchestration is not the answer.

**OMO answers: "Who should do this work?"**
**The problem Relay solves: "Does anyone need to know about what just happened?"**
These are different questions.

### Observability Tools (Braintrust, LangSmith, Arize)

These tools are read-only. They tell you after the fact that two sessions diverged. They do not prevent the divergence or route signals between sessions in real time. They are forensics, not coordination.

### Agent Memory / Context Windows

Larger context windows and persistent memory solve the problem of _a single session_ forgetting what happened earlier in _its own conversation_. They do not solve the problem of _one session_ not knowing what happened in _a different session_.

---

## The Exact Gap

The gap Relay fills is precise: **cross-session, cross-domain change propagation for independently-driven developer sessions**.

The triggering event is a decision made in one session that changes an assumption held by another session. The propagation mechanism needs to be intelligent — it must distinguish between changes that matter to peers (API contract changes, auth flow changes, schema changes, shared type changes) and changes that are purely local (internal refactors, test updates, comment edits).

Nobody has shipped a dedicated tool that solves this. The adjacent tools either solve a different problem (orchestration, observability) or solve it only within a single tool's ecosystem (OpenCode agent teams, opencode-sessions plugin). The cross-tool, cross-session coordination layer for human-driven parallel development sessions does not exist as a product.

---

## The Market Timing Reality

The window for this problem to matter at the tooling level is 12–18 months. The ecosystem is moving toward hierarchical orchestration where agents don't need to coordinate because they have a shared planner above them. OpenCode is already building native agent-to-subagent delegation into its runtime.

But that shift does not cover the developer profile Relay targets:

- Developers running multiple long-lived sessions who want independent control of each
- Multi-person workflows where different developers own different sessions
- Projects where the developer does not trust autonomous orchestration with cross-domain architectural decisions
- Cases where accumulated session context is too valuable to discard by spinning up fresh orchestrated subagents

This is a real, specific user profile — not a mass market, but a validated one. And it is the user profile for whom the peer-to-peer coordination model is not just acceptable but _preferable_ to orchestration.
