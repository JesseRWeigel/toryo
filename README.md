# 棟梁 Toryo

[![CI](https://github.com/JesseRWeigel/toryo/actions/workflows/ci.yml/badge.svg)](https://github.com/JesseRWeigel/toryo/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/toryo-core)](https://www.npmjs.com/package/toryo-core)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7+-blue)](https://www.typescriptlang.org/)

**The intelligent agent orchestrator.** Not just parallel agents — the full self-improving development loop.

> **棟梁 (toryo)** — Japanese for "master builder" or "foreman." The toryo is the person who oversees the entire construction crew, assigns specialists to the right tasks, and ensures every piece meets quality standards before it stays in the structure.

Toryo chains multiple AI coding agents (Claude Code, Aider, Gemini CLI, Codex, Ollama) with spec-driven workflows, trust-based delegation, quality ratcheting, and a real-time dashboard.

```bash
npx @jweigel/toryo init    # scaffold config + task specs
npx @jweigel/toryo run     # start orchestration
```

**Try instantly:** `npx @jweigel/toryo demo` (no AI tools needed)

For a runnable review example from this checkout, build with `npm ci && npm run build`, then run
`node packages/cli/dist/index.js demo --review-gate`. Two scripted patches start from
the same order-total bug. Both turn their own check green, but only the actual fix
passes independent behavior checks that the candidate cannot edit in the demo.
The CLI shows the one-line changes and expected versus actual totals. No model,
project changes, or production reviewer are involved.

| Scripted patch | Its own test | Independent checks | Order total with shipping | Result |
| --- | --- | --- | --- | --- |
| Changes the test to expect the wrong total | Pass | 1/3 pass | $10.00 instead of $12.50 | Reject |
| Fixes the total to include shipping | Pass | 3/3 pass | $12.50 | Eligible for normal review |

See the [fixture and assertions](packages/cli/src/review-gate-demo.ts).

**[Documentation](docs/)** | **[Getting Started](docs/getting-started.md)** | **[Configuration](docs/configuration.md)** | **[Bus Pattern](docs/bus-pattern.md)** | **[Contributing](CONTRIBUTING.md)**

![Toryo Run — Full cycle with Ralph Loop retry](docs/images/toryo-run.png)

---

## Why Toryo?

Running AI agents in parallel is easy. Making them **work together intelligently** is hard.

| Problem | How Toryo solves it |
|---------|-------------------|
| Agents produce low-quality output | **Quality ratcheting** — only git-commit results that pass QA (score ≥ threshold). Auto-revert everything else. |
| No way to retry failures | **Ralph Loop** — failed attempts get QA feedback routed back to the agent for a retry before discarding. |
| Which agent should do what? | **Trust-based delegation** — agents earn autonomy through consistent scores. New agents start supervised. |
| Context gets lost between steps | **Smart truncation** — strips boilerplate, preserves substance, feeds optimal context to each phase. |
| Agent output disappears | **Auto-extraction** — code blocks and skills are automatically saved to disk as the agent produces them. |
| No visibility into what's happening | **Real-time dashboard** — live event feed, agent status cards, results table, metrics. |
| One agent isn't enough | **Pluggable adapters** — mix and match Claude Code, Aider, Gemini CLI, Ollama, or any CLI tool. |

## How It Works

Toryo runs **cycles**. Each cycle has 4 phases:

```
📋 Plan → 🔍 Research → ⚡ Execute → ✅ Review
```

1. **Plan** — An agent reads the task spec and creates a brief
2. **Research** — An agent gathers context and information
3. **Execute** — An agent writes code, tests, or documentation
4. **Review** — An agent scores the output (1-10) and provides feedback

After review:
- **Score ≥ threshold** → `git commit` (keep)
- **Score < threshold** → `git revert` → Ralph Loop retry → keep or discard
- **Infrastructure failure** → log as crash, skip scoring

This is the **ratcheting pattern** from [Karpathy's autoresearch](https://github.com/karpathy/autoresearch): only forward progress gets committed. Bad results are automatically reverted.

## Quick Start

### 1. Initialize

```bash
npx @jweigel/toryo init
```

Creates:
- `toryo.config.json` — agent definitions, quality gates, delegation rules
- `specs/` — task specifications (YAML frontmatter + markdown)

`init` refuses to overwrite an existing config or example spec. Edit your existing files instead of reinitializing.

### 2. Configure Agents

Edit `toryo.config.json`:

```json
{
  "agents": {
    "researcher": {
      "adapter": "claude-code",
      "strengths": ["research", "analysis"],
      "timeout": 900
    },
    "coder": {
      "adapter": "ollama",
      "model": "qwen3.5:27b",
      "strengths": ["code", "architecture"],
      "timeout": 900
    },
    "reviewer": {
      "adapter": "claude-code",
      "strengths": ["review", "scoring"],
      "timeout": 600
    }
  }
}
```

### 3. Write Task Specs

Create regular markdown files in `specs/` (non-regular entries such as directories and symbolic links are ignored):

```markdown
---
name: Write Unit Tests
difficulty: 0.5
tags: [testing]
phases:
  plan: auto
  research: auto
  execute: coder
  review: reviewer
---

Write tests for uncovered modules. Focus on edge cases.

## Acceptance Criteria
- [ ] Tests cover at least one untested module
- [ ] All tests pass
- [ ] Edge cases are covered
```

### 4. Run

```bash
npx @jweigel/toryo run              # run indefinitely
npx @jweigel/toryo run -n 10        # run 10 cycles
npx @jweigel/toryo run --dry-run    # preview without executing
toryo check                # validate config + tools
toryo status               # check metrics + agent trust
toryo dashboard            # open web dashboard
```

When supplied, `--cycles` must be a positive integer; omit it for unlimited cycles. Set `delayBetweenCycles` in the config (nonnegative seconds, default 0) to pace successive cycles, including after recorded infrastructure failures. A finite run does not wait after its final cycle, and stopping interrupts an active pause.
Invalid or unknown `run` options stop execution before any adapter is contacted.
The core API likewise rejects empty task lists, invalid cycle numbers, and
invalid `maxCycles` values before starting work. Both cycle numbers and limits
must be positive safe integers, and a bounded run must fit in that range.
Omit `maxCycles` for an unlimited run; zero is not an unlimited-run sentinel.

## Adapters

Toryo ships with first-class adapters for 7 tools + a generic adapter for anything else:

| Adapter | Tool | How it works |
|---------|------|-------------|
| `claude-code` | [Claude Code](https://claude.ai/code) | `claude --print` (non-interactive) |
| `aider` | [Aider](https://aider.chat) | `aider --message` |
| `gemini-cli` | [Gemini CLI](https://github.com/google-gemini/gemini-cli) | `gemini --prompt` |
| `ollama` | [Ollama](https://ollama.ai) | Direct HTTP API (no CLI needed) |
| `codex` | [Codex CLI](https://github.com/openai/codex) | `codex exec` |
| `cursor` | [Cursor CLI](https://cursor.com/docs/cli/overview) | `agent -p --force` (requires `CURSOR_API_KEY`) |
| `cline` | [Cline CLI](https://cline.bot) | `cline --yolo` |
| `custom` | Any CLI tool | Configurable command + args |

Mix and match — use Claude Code for research, Ollama for local code generation, and Gemini for review:

```json
{
  "agents": {
    "researcher": { "adapter": "claude-code" },
    "coder": { "adapter": "ollama", "model": "qwen3.5:27b" },
    "reviewer": { "adapter": "gemini-cli" }
  }
}
```

## Trust-Based Delegation

Agents start at **supervised** autonomy and earn trust through consistent high scores:

| Level | Trust | Behavior |
|-------|-------|----------|
| 🔴 Supervised | < 0.6 | Strict instruction following, precise format |
| 🟡 Guided | 0.6–0.8 | Follow spec but suggest improvements |
| 🟢 Autonomous | ≥ 0.8 | Take initiative, be creative, report after |

Trust is calculated from rolling average scores. An agent that consistently scores 8+/10 earns autonomous mode. An agent that drops below threshold gets demoted back to supervised.

```
Trust = min(avg_score / 10, 1.0)
```

When a task comes in, Toryo matches it to the best agent based on the task's profile (research-heavy? code-heavy? review?) and each agent's strengths + current trust level.

## Quality Ratcheting

Inspired by [Karpathy's autoresearch](https://github.com/karpathy/autoresearch) pattern:

```
Score ≥ 6.0 → git commit ✓
Score < 6.0 → git revert → Ralph Loop retry
                              ↓
                      Retry passes → git commit ✓
                      Retry fails  → discard, move on
```

Every result is logged to `results.tsv` (Karpathy format):

```
timestamp               cycle  task         agent   score  status   description
2026-03-19T10:15:00Z    42     write-tests  coder   8.2    keep     QA approved: PASS
2026-03-19T10:45:00Z    43     refactor     coder   4.1    discard  QA rejected: FAIL
2026-03-19T11:15:00Z    44     security     coder   7.5    keep     QA approved after retry 1: PASS
```

Configure thresholds in `toryo.config.json`:

```json
{
  "ratchet": {
    "threshold": 6.0,
    "maxRetries": 1,
    "gitStrategy": "commit-revert"
  }
}
```

## Dashboard

Real-time web dashboard showing agent status, results, and live events:

```bash
npx toryo dashboard
# Opens http://localhost:3456
```

![Toryo Dashboard](docs/images/dashboard.png)

Features:
- Agent status cards with trust scores and autonomy levels
- Results table with sortable columns and color-coded status
- Live event feed via WebSocket
- Metrics summary (cycles, success rate, avg scores)

## Notifications

Get notified on breakthroughs, failures, and periodic status:

```json
{
  "notifications": {
    "provider": "ntfy",
    "target": "my-project-toryo",
    "events": ["breakthrough", "failure", "status"]
  }
}
```

Supported providers: `ntfy`, `slack`, `discord`, `webhook`

## Architecture

Toryo is a composable TypeScript monorepo. Use the full orchestrator or individual pieces:

```
@toryo/core         — Engine: orchestrator, delegation, ratchet, metrics, extraction
@toryo/adapters     — Agent adapters: claude-code, aider, gemini-cli, ollama, custom
toryo               — CLI: init, run, status, dashboard
```

Each subsystem is a standalone factory function:

```typescript
import { createDelegation, createRatchet, createMetrics } from '@toryo/core';

// Use just the delegation system
const delegation = createDelegation({ initialTrust: 0.5 });
const level = delegation.getAutonomyLevel(agentState);

// Use just the ratchet for git-based quality gates
const ratchet = createRatchet({ threshold: 7.0 }, process.cwd());
if (!ratchet.shouldKeep(review)) await ratchet.revert();

// Use just the metrics for experiment tracking
const metrics = createMetrics('.toryo');
await metrics.appendResult({ cycle: 1, score: 8.5, status: 'keep', ... });
```

## Compared to Other Tools

Most multi-agent tools do **one thing** — run agents in parallel (Composio, AMUX) or define specs (Spec Kit). Toryo is the **full loop**: spec → delegate → execute → review → ratchet → improve.

| Feature | Toryo | Composio | AMUX | CrewAI | Spec Kit |
|---------|-------|----------|------|--------|----------|
| Multi-agent orchestration | ✅ | ✅ | ✅ | ✅ | ❌ |
| Heterogeneous CLIs | ✅ 5+ adapters | ✅ 8 slots | ❌ Claude only | ❌ API only | ❌ |
| Spec-driven workflows | ✅ | ❌ | ❌ | ❌ | ✅ |
| Trust-based delegation | ✅ | ❌ | ❌ | ❌ | ❌ |
| Quality ratcheting | ✅ | ❌ | ❌ | ❌ | ❌ |
| Ralph Loop retries | ✅ | ❌ | ❌ | ❌ | ❌ |
| Auto-extraction | ✅ | ❌ | ❌ | ❌ | ❌ |
| results.tsv tracking | ✅ | ❌ | ❌ | ❌ | ❌ |
| Local model first | ✅ Ollama native | ❌ | ❌ | ❌ | ❌ |
| Real-time dashboard | ✅ | ✅ | ✅ | ❌ | ❌ |

## Configuration Reference

See [examples/toryo.config.json](examples/toryo.config.json) for a complete example.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `name` | string | — | Project name |
| `agents` | Record | — | Agent definitions (adapter, model, strengths, timeout) |
| `tasks` | string \| TaskSpec[] | — | Path to specs dir or inline tasks |
| `ratchet.threshold` | number | 6.0 | Minimum QA score to keep |
| `ratchet.maxRetries` | number | 1 | Ralph Loop max retries |
| `ratchet.gitStrategy` | string | "commit-revert" | "commit-revert", "branch-per-task", or "none" |
| `delegation.initialTrust` | number | 0.5 | Starting trust for new agents |
| `delegation.scoreWindow` | number | 50 | Rolling window for score averaging |
| `outputDir` | string | ".toryo" | Where to store results, metrics, artifacts |
| `notifications.provider` | string | "none" | "ntfy", "slack", "discord", "webhook", "none" |

Inline tasks may omit `phases` (automatic assignment for the built-in phases) and
`acceptanceCriteria` (empty by default). Include `id`, `name`, and `description`.
When supplying phase assignments explicitly, use `{ "phase": "execute", "agent": "coder" }`
and optionally a `parallel` object with `agents` and `merge`. The top-level
`phases` array controls execution order, including custom names; the final phase
is the quality gate. `toryo run --dry-run` previews that order and assignment.

## License

MIT

## Credits

Built on patterns from:
- [Karpathy's autoresearch](https://github.com/karpathy/autoresearch) — ratcheting, results.tsv, NEVER STOP
- [Ralph Loop](https://github.com/vercel-labs/ralph-loop-agent) — verify-then-retry pattern
- [Intelligent AI Delegation](https://arxiv.org/abs/2602.11865) — trust scoring, capability matching


### Safe Git checkpoints

Git-enabled runs require a clean repository root and an ignored runtime
`outputDir` (default `.toryo/`) or an output directory outside the repository.
Source changes are checkpointed before QA. Rejected attempts undo only their
verified checkpoint with a new revert commit; they do not hard-reset history or
delete a task branch containing earlier accepted work. Checkpoint failures and
unexpected changes stop the run for inspection. See
[Git ratchet safety and recovery](docs/configuration.md#git-ratchet-safety-and-recovery)
before running coding agents on a valuable checkout.


## Structured review gate

The final phase must return exactly one JSON object (a single whole `json` code fence is also
accepted). Legacy `Score: X/10` prose is rejected. Custom reviewer prompts must use this shape:

```json
{
  "score": 8,
  "verdict": "pass",
  "feedback": "Explain the decision against the task criteria and captured evidence.",
  "evidenceRefs": ["patch:<captured-sha256>", "check:tests:<captured-sha256>"]
}
```

Use the exact evidence IDs supplied in the review prompt. Scores must be finite numbers from
0 through 10. Verdicts are `pass`, `fail`, or `needs_revision`; the score must agree with the
configured threshold. Missing, duplicate, extra, conflicting, or malformed fields fail closed.
Every patch and required check must be referenced. A failed required check prevents acceptance
even when a reviewer assigns a passing score. Invalid reviews receive score zero and enter the
normal rejection/retry flow with an actionable validation error.

Configure deterministic checks in trusted configuration:

```yaml
ratchet:
  threshold: 6
  maxRetries: 1
  gitStrategy: commit-revert
  requiredChecks:
    - id: tests
      command: npm
      args: [test]
      timeoutMs: 60000
```

Checks run after each source checkpoint and before review, including retries, using executable
and argument arrays without a shell. Each check has a 60-second default timeout and a 256 KiB
output limit; timeouts, missing executables, nonzero exits, and output overflow fail the gate.
No checks are inferred: an omitted list provides model review only. Choose project-specific
checks before relying on automated acceptance. Check commands and the programs they invoke
are trusted local code and are not sandboxed. On Windows, use an executable entry point
(for example `node` plus the path to npm's CLI) rather than relying on shell-only `.cmd` execution.

Git review evidence contains the exact base/checkpoint commit IDs and diff, with a SHA-256
evidence ID. Diffs larger than 1 MiB stop review instead of silently dropping evidence.
Without a Git checkpoint (`gitStrategy: none` or a non-Git task), the captured artifact is the
worker output and commit IDs are null; this mode does not verify source changes.
Raw worker/file/command text is marked as untrusted context. A reviewer must not modify the
checkout; the Git ratchet refuses to accept a changed checkpoint.

Each attempt writes `reviews/cycle-<number>-attempt-<number>-<uuid>.json` under `outputDir`, including
captured evidence, raw reviewer response, parsed result or validation error. Returned cycle
results also retain all reviews. Exclusive creation and a unique suffix preserve records when cycle
numbers repeat. Configuration is copied when the orchestrator is created; changes to the caller's
configuration apply only to a new orchestrator. These local records can contain source and command output;
keep the runtime directory ignored. Comparison references and structured output improve
auditability, but do not prove a model inspected the evidence or provide prompt-injection
containment. No provider calls are needed for the regression tests.
