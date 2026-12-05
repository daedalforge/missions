# Review

Entry: in-review → Exit: ready-for-prod

Document: workflows/review.md

## Before acting
- Check the ticket and the branch.

## The steps, in order
- First step.
- Second step.

## Observed traps
- Known trap.

## Exit proof
- [ ] A dated comment carries the decision — the PR, the verdict and its
  date — or names the PR that lacks one.
- [x] The journal and the checklist carry the decision and the proofs.

## The rules
- **The validation is a fact of the repository**: it reads on the PR, not in a
  memory or a message.

### Findings and decisions
| Finding | Decision | Who sets the state |
| --- | --- | --- |
| Validation cited on each PR, verdict and date | The review is done: ticket ready to ship | The session, `ready-for-prod` |
| The colleagues requested changes on the PR | Back to execution: the feedback session fixes on the branch | The requester, `in-progress` |
| The requester decides the framing must be redone | Back to framing, branch and PR open | The requester, `to-refine` |

## The repository sheet
- Repository: `example`.
