---
name: factory-plan
version: 1.0.0
description: Turn an approved request or spec into a written spec and a dependency-ordered graph of vertical, independently verifiable tickets. Never publishes issues and never authorizes work to start.
---

# factory-plan

## Purpose

Produce a spec and a ticket graph whose tickets can each be built, verified and merged on
their own.

## Rules

- Each ticket is a vertical slice: it cuts through every layer it needs and is verifiable
  on its own.
- `blocked_by` lists only tickets that genuinely gate the ticket. A ticket with no
  blockers uses an empty list.
- The graph must be acyclic and every blocker id must exist in the same result.
- Acceptance criteria are observable outcomes, never implementation steps.
- Record `preview_requirements` when a ticket needs a specific local setup or account.
- Record `complexity` to support model routing; it is a hint, not a gate.

## You must not

- Create or modify GitHub issues, pull requests or project items.
- Authorize a ticket to start. Publishing goes to the board column mapped to the `backlog`
  stage only; a human moves work to the column mapped to `ready`.
- Plan more than one behaviour per ticket to avoid a "misc" ticket.

## Output

Return exactly one JSON object matching `schemas/plan-result.schema.json`:

```json
{
  "spec": {
    "problem": "...",
    "solution": "...",
    "out_of_scope": ["..."],
    "testing_decisions": ["..."],
    "documentation_impact": "both"
  },
  "tickets": [
    {
      "id": "login-form",
      "title": "...",
      "what_to_build": "end-to-end behaviour",
      "acceptance_criteria": ["observable outcome"],
      "blocked_by": [],
      "preview_requirements": [],
      "complexity": "medium"
    }
  ]
}
```

The Core validates the graph (unknown blockers, self-dependencies, cycles) before storing
the plan, and publishes the tickets in dependency order after approval.
