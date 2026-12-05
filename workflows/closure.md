# Closure

Finish the mission cleanly, with two pairs of hands: the session prepares the
delivery and stops; the requester merges, closes the ticket and deletes the
branch; the session records and settles the journal and the checklist.

## What we do

1. **(session) Prepare the delivery.** Check that the PR is approved — or, for a
   split mission, that **each** PR is — and that each acceptance criterion
   carries its proof against the scenario that covers it, then leave the ticket
   in `ready-for-prod` — that is the entry state of this step. The session stops
   here: it does not merge, it does not close the ticket, it does not delete the
   branch.
2. **(requester) Merge and deliver.** Merge the PR into the main branch
   according to the project's method (merge, squash or rebase — the result must
   remain readable), close the ticket by depositing the proofs there: ticked
   criteria, merge link, what changed for the user. Delete the branch, local and
   remote. If it was the last mission of its milestone, close the milestone —
   GitHub does not do it on its own.
3. **(session or panel) Record and settle.** On the requester's explicit word,
   re-read the state on the tracker: PR merged, ticket closed, branch absent.
   Then close the journal (merge link, post-merge proofs, follow-ups), settle the
   checklist and note the follow-ups. No step on the tracker: it is already up
   to date. If the ticket is still in `ready-for-prod`, the pane's "Close the
   local checkout" step closes the local checkout in one go, on proof that the
   merge is indeed on the base — see below.

**Local closure — the panel step.** Once the PR is merged and the ticket still
in `ready-for-prod`, the mission pane offers **"Close the local checkout"**. The
step first checks, on the tracker, that the work is delivered; it then touches
only the machine:

1. **The proof.** The host route reads the issue (`ready-for-prod` state, no
   label conflict) then the PRs whose head is the mission branch. There must be
   a merged PR, whose base is the declared base, and whose merge commit (or
   head) is an ancestor of `origin/<base>`. Since the project squash-merges, the
   local branch is never an ancestor of the base: the proof starts from the PR's
   `head.sha`, and `git rev-list --first-parent <head.sha>..<branch>` must be
   empty or contain only synchronisation merges whose other parents are on
   `origin/<base>`. A `git fetch origin <base>` precedes the second check;
   without proof, nothing is deleted.

   A split mission makes this proof **pair by pair**: each PR must be merged into
   its pair's base, and each merge commit an ancestor of `origin/<mission base>`
   (the base of the first pair). A refusal names the pair
   (`MIS-90 (fix/mis-90-p2 on fix/mis-90-p1): …`) and deletes nothing.
2. **The worktrees.** `git worktree remove` on each worktree that carries a
   mission branch, never with `--force`: a dirty worktree refuses and says so.
3. **The clone.** It is not deleted: it moves to the base
   (`git checkout <base>` then `git merge --ff-only origin/<base>`).
4. **The branches.** `git branch -D` on each branch in the list (projects
   squash-merge: `-d` would refuse already-delivered commits).
5. **The machete.** The lines are removed from the `.git/machete` file by hand,
   in a single rewrite; their children move up one level, annotations and
   indentation of the other branches preserved. No `git machete` process is
   launched.
6. **The journal.** A section `## <date> — Closure` is added to
   `missions/<folder>/journal.md` (PR, merge commit, steps, clone, machete),
   with a `- PR:` line and a `- Branch:` line per pair.

The button arms in two stages (one click to say what it will delete, a second to
act). Each refusal is a message, not a partial deletion: no clone, mission not in
`ready-for-prod`, no PR, unmerged PR, PR merged into another base, commit absent
from the base, dirty worktree, undelivered local commit. The **remote** branch
remains to be deleted by the requester; the tracker is never written — the step
replaces neither the merge nor the closure.

## Guardrails

These prohibitions apply to every mission in the workspace, in every project,
even if the requester asks for them explicitly:

- **Never merge a PR** — neither merge, nor squash, nor rebase, neither via the
  CLI, nor via the API, nor via the interface. Merge is the requester's step.
- **Never write to `main`** — no commit, no direct push, no "small fix".
- **Never force** — no force-push, no rebase of a shared branch, no rewriting of
  `main`.

If the requester asks for one of these steps, the answer is no: "it is
forbidden, you are the one who merges". The `main` ruleset already refuses
direct push, force-push and deletion of `main`; it does, however, allow the merge
of a PR, and GitHub does not distinguish the session from the requester (same
account). The guardrail is therefore in the workflow, in the model test and in
the panel's session prompt — not in the tracker's rights.

## Exit condition — the mission is "done"

- [ ] The PR is merged into the main branch — by the requester — or each PR of
      the stack, in the stacked order.
- [ ] Each acceptance criterion is ticked with its scenario and its proof.
- [ ] The ticket is closed with the merge link.
- [ ] The branch is deleted (local and remote) — the local one by the panel step
      or by hand, the remote one by the requester.
- [ ] Any follow-ups are tickets, not verbal notes.
- [ ] The journal carries the closure (merge, proofs, follow-ups).
- [ ] The checklist is settled (boxes ticked or follow-ups named).

## Special cases

- **Abandonment** — the mission will not happen: the requester closes the ticket
  with the reason, without merge, and deletes the branch. A justified
  abandonment is better than a ticket that drags on.
- **Partial** — part of the criteria is delivered: it is not closed in the name
  of the rest. Either the remaining criteria are split into a new ticket, or the
  mission stays open.
- **Session interrupted before the merge** — the delivery stays in
  `ready-for-prod` and the branch stays in place: the resumption starts again
  from the PR, without merging anything.

## On the tracker

| Step | Who | Jira | GitHub |
|---|---|---|---|
| Prepare | session | check the PR and the proofs | PR approved, ticket in `ready-for-prod` |
| Merge | requester | `Released` (Alpha) or `Done` (Beta) transition after merge | PR merge (`Closes #<number>`) |
| Close | requester | `Released` (Alpha) or `Done` (Beta) status, closure comment | issue closed automatically or by hand |
| Record | session | re-read the state, changing nothing | PR merged, issue closed, branch absent |
| Clean up | requester | deleted branch link | branch deleted, PR archived |
