# Execution

Produce the change described by the framing, without leaving the scope.

A mission is executed on the **declared branch** in its
`missions/<folder>/mission.yml` folder, and its PR targets the **declared base**.
Without both, no session: the panel refuses to open it, and the folder is created
at framing (see [`../missions/README.md`](../missions/README.md#branch-and-base)).

## What we do

1. **Open the branch** declared in `missions/<folder>/mission.yml`, from its
   declared `base`. By convention its name is `<type>/<lowercase key>`
   (`feat/mis-41`, `fix/ex-1541`); the declared value is authoritative.
2. **Move the ticket to in progress** in the tracker, once the branch is pushed.
3. **Work in small commits**, one subject per commit, each prefixed with the
   key: `EX-1541: close the panel access`.
4. **Verify as you go**: the targeted tests of the change pass during the
   session, and the change does what the framing announces; the full suite runs
   once, before the PR, not after each review fix. The pane's **Check the tests**
   gesture replays that reading on demand — the branch's tests against the
   playbook's rules, the bounded suite, then the corrections the requester
   validates line by line; it plays no step, moves no ticket and replaces no
   review.
5. **Open the PR** against the declared `base`: title prefixed with the key,
   description that says what it changes and how to verify it.
6. **Have the diff blind-reviewed**: once the PR is filled in, a subagent in a
   fresh context reads the ticket and the diff, then validates or returns its
   findings; a refusal sends back to fixes, then to a fresh review, and the loop
   replays until the verdict "validated", with no maximum number of passes (see
   [Internal blind review](#internal-blind-review)). A finding that comes back
   unchanged does not replay the loop once more: it is recorded in the ticket
   and the journal, and execution ends in review.
7. **Keep the journal**: add the day's section to
   `missions/<folder>/journal.md` — what changed, the proofs, the deviations.
8. **Tick the checklist**: for each verified point, tick `- [x]` in
   `missions/<folder>/checklist.md` and leave the proof there
   (`— *test*: npm test`). A box that cannot be ticked becomes a named
   follow-up, never a silence.

## Exit condition — the mission is "in review"

- [ ] The declared branch is pushed (by convention, named after the key).
- [ ] The PR targets the base declared in the mission folder.
- [ ] Commits are prefixed with the key, one subject per commit.
- [ ] The project tests pass (or the absence of tests is justified in the PR).
- [ ] The PR is open, linked to the ticket.
- [ ] Each acceptance criterion carries its proof in the PR description: the
      scenario that covers it, its test, its screenshot or its dated comment.
- [ ] The internal blind review returns "validated", or its residual finding is
      recorded in the ticket and the journal; the verdict appears there.
- [ ] The journal carries the execution section (changes, proofs, deviations).
- [ ] The checklist is up to date: each ticked box carries its proof, the open
      boxes are named.

## Fill in the PR

A PR is not just a diff: it must be findable in a list and linked to its issue
without opening the code.

- **Assigned** to the person who opened it.
- **Typed** like its issue: `bug` or `story`, never both.
- **Without `in-review` before the verdict**: the label is only set once the
  internal review is closed — validated, or stopped on a recorded residual
  finding — as on the issue it serves.
- **Linked**: `Closes #N` when it finishes the mission, `Ref. #N` when it only
  does part of it. Only the closing keyword fills the issue's **Development**
  section; a `Ref. #N` only creates a cross-reference, visible in the timeline,
  not in Development. A partial PR therefore does not appear there: that is
  expected, not an omission.
- **Same milestone** as the issue when it has one — that is the mission's epic.
  No milestone is created for the occasion: without an epic, the PR carries
  none.

## Internal blind review

Once the PR is filled in, the diff is reviewed cold before moving to review:
that is the exit condition, not a comfort step.

- **Who reviews.** A subagent in a fresh context, briefed with the ticket and
  the diff only — without the journal, the checklist or the session history,
  which tell what execution thought it did.
- **What it reads.** The ticket via the CLI
  (`gh issue view <n> -R <owner>/<repo> --json number,title,body,...`) and the
  PR diff (`gh pr diff <n> -R <owner>/<repo>`), with the acceptance criteria.
- **What it returns.** "Validated", or the findings: for each, the targeted
  criterion and the missing proof. The verdict and the findings are written in
  the journal and the checklist; no review and no comment is published on the
  PR — publishing remains the requester's step.
- **Validated.** The ticket moves to `in-review`, and so does the PR.
- **A refusal.** The session fixes on the branch, pushes, and has it reviewed
  again: the review replays until the verdict "validated", with no maximum
  number of passes. One pass is one review by a subagent in a fresh context.
- **A finding that comes back unchanged.** When the fresh review returns the
  same finding as the one the fix targeted, with no change, the loop does not
  replay once more: the session records in the ticket and the journal the
  residual finding — the finding, the targeted criterion, the missing proof and
  the attempted fix — then ends execution by moving the ticket to `in-review`.
  Review and the requester arbitrate that finding: it is the exit planned by the
  framing, not a stop.
- **An out-of-scope finding** sends back to framing: the ticket returns to
  `to-refine`, like any scope change.

## Rules of conduct

- **A single subject.** An idea that is not in the criteria becomes a ticket,
  not one more commit.
- **One scenario, one `it`.** Each main scenario of the brief yields a single
  `it`, named in English as `should…`, body in Given / When / Then without
  comments, with several assertions; one test per acceptance criterion is
  excluded. Shape variants and edge cases with no observable effect are not
  written as tests; an observed defect keeps its regression test.
- **No mixing of form and substance** in the same commit: a reformat is done
  separately, or not at all.
- **Scope changed?** Back to framing: update the brief, have it revalidated,
  then resume. A silent widening is a mission defect.
- **A missing choice is decided.** A choice that the framing brief does not
  settle — a dependency, a scope arbitration inside the plan — does not stop on
  a question to the requester: the session keeps the least risky interpretation
  given the brief, records the choice and its consequences in the journal and in
  a ticket comment, then continues. Asking the requester remains the rule at
  framing; execution decides and records.

## On the tracker

| Step | Jira | GitHub |
|---|---|---|
| Move to in progress | In Progress status | native status `In progress` |
| Record a choice or a finding | dated comment on the ticket | dated comment on the ticket |
| Open the review | In Review status, link to the PR | PR opened with `Closes #<number>`, internal review validated or residual finding recorded |
