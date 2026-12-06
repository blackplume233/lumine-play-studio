---
name: poteto-review
description: "Poteto-style (@poteto / Lauren Tan) code & harness review protocol for Lumine Play Studio. Use when reviewing diffs, PRs, or subagent output to catch AI slop, band-aid patches, boundary drift, and missing runtime proof."
---

# Poteto Review Protocol (`@poteto` / All Code Is Slop)

Run a strict, evidence-first code and harness review modeled after Lauren Tan's (`@poteto`) *All Code Is Slop (Except Mine)* and `pstack` / `/poteto-mode` rules, tailored to **Lumine Play Studio**.

If the active platform supports subagents with a dedicated `poteto-reviewer` agent (`.codex/agents/poteto-reviewer.toml`, `.omp/agents/poteto-reviewer.md`, `.pi/agents/poteto-reviewer.md`), you may dispatch it on the target diff/branch; otherwise execute this protocol directly in read-only review mode.

## 1. Pre-Review Recon (`/how` + `/why`)

1. Inspect `git status --short` and the target `git diff`.
2. Read `.memerig/rules/index.md`, `.memerig/rules/core.md`, and relevant `.memerig/spec/` contracts (`README.md`, `guides/ai-friendly-architecture.md`, `control/index.md`, `windows-runtime.md`).
3. Check callers and recent commits (`git log -n 5 --oneline` on touched files) before evaluating design choices.

## 2. Trust Pyramid Checklist

Inspect in priority order (Architecture > Deterministic Checks > Tests/Runtime Proof > Prose):

- **Architecture & Layer Boundaries**:
  - Control Kernel vs Planner/SDK vs Windows Actuator (`InputDriver` pure primitives vs `SemanticActionExecutor` vs `GameContext` vs `MotorRunner` / `InputArbiter`).
  - No duplicated validation/schemas across `services/control`, `services/mcp`, `services/planner`, and `services/session`.
  - No blocking I/O, network calls, or LLM waits inside `Ctrl+F12`, `focus_lost` key release, or 33ms action slices.
- **Anti-Slop & No Band-Aids**:
  - Flag unmotivated `sleep` / `setTimeout` polling workarounds, swallowed exceptions, caller-side hacks, and `@ts-ignore` / `any` escapes.
  - **99% Anti-Slop Comment Rule**: Flag defensive/excuse comments on fragile code and redundant line-narration comments; keep only non-obvious *why* invariants and existing public docstrings.
- **Laziness Protocol (Subtract Before You Add)**:
  - Flag speculative abstractions, unused config knobs, pass-through layers, and unrequested scope-creep edits.
- **Prove It Works**:
  - Run the relevant gates after the last edit (never claim pass from reading code):
    - `python services/session/session.test.py`
    - `node --test services/control/control.test.mjs`
    - `npm --prefix services/mcp run build && npm --prefix services/mcp test`
    - `npm --prefix app run typecheck && npm --prefix app run build`
    - `cargo check --manifest-path app/src-tauri/Cargo.toml`
  - Separate mocked/unit results from live Windows window/game proof; flag fail-closed safety (`input_not_authorized` 403, `input_sent: false`, no leaked tokens).
- **Never Correct Twice (Harness Hardening)**:
  - Every blocking finding must specify the permanent harness guardrail (regression test, type/lint/schema check, or `.memerig/spec/` contract) rather than prose reminders.

## 3. Output Format

Report concisely without filler:
1. **Verdict**: `APPROVE` | `REQUEST_CHANGES` | `BLOCKED` + 1-sentence reason.
2. **Blocking Findings**: `[file:line]` Issue, Root Cause, and Harness Fix.
3. **Non-Blocking / Subtraction**: Slop comments, dead code, or unnecessary abstractions to delete.
4. **Verification Evidence**: Exact commands run, observed results, and mocked/unverified gaps.
