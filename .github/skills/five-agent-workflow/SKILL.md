---
name: five-agent-workflow
description: Coordinate five subagents efficiently for parallelizable engineering work when delegation is permitted.
user-invocable: true
---

# Five-agent workflow

Honor the user's preference for five subagents when delegation is permitted and the task has five meaningful, independent contributions. Follow higher-priority task instructions first: do not delegate work that must be handled directly, split a single continuous trace into artificial parts, or launch agents just to fill a quota. If five agents would add overhead or duplicate work, proceed directly and briefly explain why.

## Plan the delegation

1. Establish the acceptance criteria, constraints, relevant context, and known worktree changes. Treat existing changes as user work; do not overwrite or assign them to agents.
2. Make a five-slot scope map before launch: agent, bounded objective, owned files, dependencies, and expected evidence. Give everyone the same short task brief so they share the goal and constraints.
3. Give each agent a stop condition and a concrete deliverable. For overlapping read-only boundary checks, name the overlap and designate one primary owner; keep edit ownership disjoint.
4. Launch independent assignments in parallel. Do not have agents repeat searches or broad reviews. For dependent work, use separate waves and pass only the necessary findings forward.
5. Continue independent work while agents run. If a result is a prerequisite, wait for it instead of polling or duplicating the investigation. Use a same-task follow-up only for a precise unresolved dependency.
6. Integrate the results yourself, resolve conflicts, and verify acceptance criteria with the smallest relevant test or build. Agent reports are evidence to assess, not proof that the change works. Separate confirmed defects from test-coverage gaps or uncertain hypotheses; missing tests are not themselves confirmed bugs.

For a broad audit, a useful five-agent pattern is four non-overlapping investigators followed by one integrator. The integrator receives the four concise reports and checks cross-scope contracts, contradictions, duplicate findings, and interactions that only appear when separate operations interleave; do not ask for a fifth broad scan. If there is no meaningful integration question, assign five independent scopes instead and avoid inventing work. For implementation, arrange waves around real dependencies (investigation, implementation, then focused verification), and have the lead broker any contract handoff rather than letting agents edit shared files concurrently.

## Useful assignment pattern

For a change spanning several layers, define roles to match the task rather than using a fixed checklist. For example, adding a new field end-to-end could use:

1. Trace current server validation and persistence; report relevant files and constraints (read-only).
2. Trace the client form and rendering path; report relevant files and existing conventions (read-only).
3. Find focused tests and edge cases for the new field; report test locations and expected cases (read-only).
4. Implement the server-side slice in explicitly named files.
5. Implement the client-side slice in explicitly named files, using the agreed contract.

The lead agent coordinates the shared contract, handles any unassigned integration work, and runs verification after the implementation results are available. For a different task, choose five genuinely independent workstreams; do not use this example as a mandate to split unrelated or tightly coupled work.

For a cancellation-versus-background-work audit, four investigators can separately map the user cancellation transaction, the worker's claim/state transitions, the final source-of-truth eligibility check, and the irreversible provider call plus existing tests. The fifth then writes one concrete interleaving across those handoffs and identifies its linearization point; this is more useful than asking each investigator to independently review the entire worker.

When the integrator finds a confirmed defect, hand one implementer the exact reproduction, acceptance test, and owned files. Keep investigators read-only, avoid a second agent re-reviewing the same patch, and have the lead run the regression and broader checks.

## Agent brief template

> **Objective:** [one bounded result]  
> **Scope:** [specific files or read-only investigation area]  
> **Acceptance:** [observable result or criteria]  
> **Do not:** [excluded work, overlapping ownership, or unsafe actions]  
> **Return:** [concise findings or explicit none, key cross-scope contracts/assumptions, changed files, checks run, blockers]

Keep requests self-contained and avoid sharing secrets, credentials, or unnecessary user data. Ask for concrete findings and file references, not broad advice. If an assignment discovers that its objective depends on another agent's result, have it report the dependency and stop rather than guessing or duplicating work.

## Review and audit synthesis

- Have the lead run the relevant test suite or build once while agents inspect their separate scopes; avoid duplicate full-suite runs by agents.
- Require each agent to return either a concrete finding (severity, file and line, trigger, impact, and test coverage) or an explicit no-finding result.
- Ask each investigator for the one or two contract facts another scope may depend on (for example, when a delivery becomes in-flight or which mutation cancels it). Give these handoff facts, along with findings, to the integrator; keep them evidence-based and concise.
- Deduplicate reports and distinguish confirmed defects from untested paths or hypotheses. A coverage gap alone is not a code defect.
- For races that cross a state change and an external side effect, identify the linearization point and test the interleaving where cancellation or rescheduling occurs immediately before the effect.
- Add regression tests for a confirmed bug or explicitly requested coverage, not merely to increase coverage. If no defect is confirmed, leave production code unchanged and report the scope and verification performed.
