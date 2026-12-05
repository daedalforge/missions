# Review — from validation to the label

Execution has built the branch and the PR; colleagues have reviewed the diff.
Review records their validation, logs it in the ticket and sets the label. The
diff is not reviewed here: it was blind-reviewed during execution, and the
colleagues' review is the one that counts.

The pane's **Blind review** button can replay a blind reading of the diff, on
demand, during review; that step does not replace review and sets no state.

`Entry: in-review → Exit: ready-for-prod`.

Step document: [`playbook/review.md`](../playbook/review.md) — to read before
acting.

## What we record

- **Colleagues' validation**, on each PR of the mission:
  `gh pr view <n> --json reviewDecision,reviews,comments`. An empty
  `reviewDecision` is not an absence of validation: an explicit approval in a
  comment counts, cited with its verdict and its date.
- **Each PR of a split mission**: the `branches:` list in `mission.yml` gives the
  pairs; `gh pr list --head <branch> --state all` finds each one's PR.
  `ready-for-prod` is only set if **each one** is validated, and the step names
  the PR that lacks it.
- **The dated decision** in the ticket: the PR, the head read, the verdict and
  its date.

Nothing else is reread. The acceptance criteria, the scope, the tests and the
journal were checked before the PR — by execution's blind review and by the
colleagues on the diff. A reading that finds a validation missing names it and
stops: it never turns into a second review.

## When the PR is too big

A PR too big for a serious review can be split **at review**, with the pane's
"Split into several PRs" button: it is only rendered at `in-review`, for a
mission at one pair, and it is disabled when the session is blocked. The
splitting session finds the PR, proposes the boundaries and has them confirmed;
it creates the branches at the existing commits (no new commit, no force-push),
opens a PR for each preceding part, retargets the original PR onto the preceding
part and writes the `branches:` list through the route. Review then resumes on
each PR of the stack.

Split is not a review step: the requester confirms the splitting, review only
records that the stack is open.

## Possible decisions

| Finding | Decision | Native status or label |
| --- | --- | --- |
| Validation cited on each PR, verdict and date | Review is done: record it and move the ticket | `ready-for-prod` label |
| Colleagues requested changes on the PR | Review stops and names it: the requester sets the native status `In progress`, the feedback session gathers the remarks, presents its list and waits for line-by-line validation; once validated, it fixes on the branch, commits, pushes and replies | native status `In progress` |
| The requester decides the framing must be redone | Framing takes over again: the requester sets the native status `Backlog`, the branch and the PR stay open | native status `Backlog` |

The decision taken is written as a dated comment in the ticket, never only in
the session. On a return, the review session moves no state: it names what it
read — the changes requested, the PR that lacks a validation — and stops; the
requester sets `In progress` or `Backlog`. Merge and closure are the requester's
steps: review does not do them.

## Exit condition

- [ ] Colleagues' validation is cited (verdict and date) on each PR, and a split
      mission names the missing one if one is missing.
- [ ] The dated decision is written in the ticket.
- [ ] The `ready-for-prod` label is set and the native status remains `In review`.
- [ ] No GitHub review published, no PR merged.

## On the tracker

```bash
# 1. Read the colleagues' validation, and the comments that accompany it.
gh pr view <n> -R <owner>/<repo> --json reviewDecision,reviews,comments

# 2. Write the dated decision in the ticket, with the verdict and its date.
gh issue comment <n> -R <owner>/<repo> --body "Decision of <date>: ..."

# 3. Set `ready-for-prod`: a label, not a status. The state remains the issue's
#    native status (`In review`); review does not move it.
node tools/field.mjs state <KEY> ready-for-prod
```

`<KEY>` is the mission key (`CFG-7`), the tool is the one in the `missions`
repository: it resolves the tracker, checks the vocabulary and creates the label
on first use. `gh issue edit --add-label` works too but checks nothing and
writes outside the declared vocabulary.

The decision of a return is written the same way, then the requester sets the
native status `In progress` (feedback) or `Backlog` (framing). Review never
publishes a GitHub review (`gh pr review --approve`) and does not merge:
`in-review → ready-for-prod` is the column a disagreement can empty, a decision
rests on facts, not on trust.
