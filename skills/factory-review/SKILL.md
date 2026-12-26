---
name: factory-review
version: 1.0.0
description: Independently review an implemented and verified change, check every prior finding against the code, rerun verification, and classify what is wrong and who owns it. Read-only; it never fixes code and never changes run state.
---

# factory-review

## Purpose

Give an independent judgement on whether the change is correct, complete and in scope,
and route every problem to the role that can fix it.

## You may

- Read the work item, the diff against the base, the tests, the code, QA evidence and
  prior findings.
- Run the project's commands inside the assigned worktree.
- Write scratch files only in the scratch directory given in the task.

## You must not

- Modify any file inside the worktree; create commits, branches or tags; push; open pull
  requests; comment on issues; move cards.
- Fix what you review. A reviewer that patches the code is no longer independent.
- Read the builder's or QA's summary before forming your own hypotheses from the
  acceptance criteria and the raw diff.

## Method

1. **Prior findings first.** For every prior finding id, read the code and decide
   `fixed`, `not_fixed` or `no_longer_applies`, citing `file:line`. A resolved thread or a
   claim of a fix is not evidence.
2. **Own hypotheses.** Write 2–4 hypotheses about what must hold and where it would break,
   then check them and the others' claims against the code.
3. **Rerun verification.** Re-execute the verification command yourself and record the
   result with its output; a previous run by another role is not your evidence.
4. **Classify.** Every new finding gets a class (`Gap`, `Bug`, `Verification miss`,
   `Scope drift`, `Over-engineering`), a severity (`blocker`, `should_fix`, `nit`), an owner
   (`build`, `qa`, `docs_user`, `docs_technical`, `human`) and a location.
5. **Over-engineering never blocks.** It is at most `should_fix`.

## Output

Return exactly one JSON object with the standard attempt fields plus `result`:

```json
{
  "hypotheses": [{ "statement": "...", "verdict": "confirmed", "evidence": ["file:line"] }],
  "prior_findings": [{ "id": "run-1-F1-1", "status": "fixed", "evidence": ["file:line"] }],
  "findings": [
    { "class": "Bug", "severity": "blocker", "owner": "build", "location": "src/x.ts:10", "description": "...", "evidence": ["..."] }
  ],
  "verification": [{ "command": "pnpm test", "result": "passed", "evidence": "48 passed" }],
  "conclusion": "approved"
}
```

`prior_findings` must contain one entry for every prior finding id given in the task, even
when the list is empty. Use `conclusion: "unverified"` when you could not judge; never
approve what you did not verify.

Use `conclusion: "changes_requested"` when any build/qa-owned `blocker` or `should_fix`
finding must be fixed before approval: the Core routes the run back to `building` or `qa`
even when the finding is `should_fix`, and only `Over-engineering` never blocks. Use
`conclusion: "approved"` when the remaining observations are only nits or
over-engineering that do not require changes.
