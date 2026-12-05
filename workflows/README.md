# The workflow

A single path, the same for every mission: **framing → execution → review →
closure**. What changes from one project to the next is the tracker, not the
workflow.

A session plays a single step: it stops at its exit, and the next step is played
in a new session. The panel's prompt names the step of the current status, and
the button that opens it names it too.

```
  to refine ──▶ ready ──▶ in progress ──▶ in review ──▶ ready for prod ──▶ done
      │          │            │              │                │
      │          │            │              │                └─ delivered: merge, issue closed
      │          │            │              └─ PR approved
      │          │            └─ branch pushed, PR opened, tests green, internal review passed
      │          └─ framing validated: scope, criteria, plan
      └─ ticket created, nothing decided yet
```

## The six states

The exact projection, project by project, is declared in the local copy of
`missions/projects.yml` (template
[`../missions/projects.example.yml`](../missions/projects.example.yml)): the
`statuses` block for GitHub native statuses, `map` for the `ready-for-prod`
label and for Jira. The table below gives the current shape for both trackers.

| State | Jira | GitHub |
|---|---|---|
| **to refine** | Backlog or To Do | native status `Backlog` |
| **ready** | To Do | native status `Todo` |
| **in progress** | In Progress | native status `In progress`, branch pushed |
| **in review** | In Review | native status `In review`, PR opened |
| **ready for prod** | `Ready for prod` (Alpha: `Local Testing`, `Staging Test`) | label `ready-for-prod` |
| **done** | `Released` (Alpha), `Done` (Beta) | native status `Done`, PR merged, issue closed |

On GitHub, the five path states are carried by the issue's **native status**,
declared by the tracker's `statuses` block; GitHub advances it itself, and the
panel reads it. The sixth state, **ready for prod**, remains the
`ready-for-prod` label — GitHub has no matching status —, with precedence over
the status when read and removed on any other transition. Priority and estimate
are **organisation fields** (`Priority`, `Story point`) declared by the `fields`
block; `blocked` is the other label the board keeps.

The **ready for prod** state is set by review, not by execution: the PR is
approved, the mission is not delivered yet. On Jira, several statuses can lead
there depending on the project — Alpha files its three deployment stages there,
Beta its single `Ready for prod`; `Released` and `Done` remain "done".

The tracker carries the state. Nothing in the workspace duplicates it: no status
file, no local table, no progress log. The mission journal keeps the story of
the session — what was read, decided and proven — never the state, which remains
the ticket's (see
[`../missions/README.md`](../missions/README.md#mission-journal)). The mission
checklist keeps the steps to execute and their proofs (see
[`../missions/README.md`](../missions/README.md#mission-checklist)).

On GitHub, the tracker is limited to the issue list: **no GitHub Projects
board**. A mission is an issue, its sub-steps are acceptance criteria, and
nothing else carries progress. A mission can be attached to an epic, which is a
milestone (see [`../missions/README.md`](../missions/README.md)).

## The four steps

| Step | Entry | Exit | Page |
|---|---|---|---|
| Framing | ticket to refine | ticket **ready**: scope, criteria, plan | [framing.md](framing.md) |
| Execution | ticket ready | ticket **in review**: branch, commits, PR, internal review passed | [execution.md](execution.md) |
| Review | ticket in review | colleagues' validation recorded: ticket **ready for prod**, or back to execution / framing | [review.md](review.md) |
| Closure | ticket ready for prod | ticket **done** by the requester: merge, ticket closed, branch deleted; journal and checklist settled by the session | [closure.md](closure.md) |

A step can send back to the previous one — a wrong framing is redone, an
out-of-scope diff returns to framing — but a step is never skipped. Review is
the only one that can split an oversized PR into several stacked PRs: the "Split
into several PRs" step in the pane opens the session that writes the list of
pairs and opens one PR per part.

The choice of models — who executes, who reviews, who contradicts — is a local
"how": it lives in `playbook/models.md` (an unversioned page), cited by each
step page. The workflow does not duplicate it.

## Invariant rules

1. **One mission = one ticket; at execution, one branch and one PR.** No
   catch-all branch, no PR that settles two missions. At review, the PR can be
   split into several stacked PRs: each part has its branch and its PR, and the
   original branch becomes the last part.
2. **The ticket key names everything.** Branch: `<type>/<lowercase key>`
   (`feat/mis-12`, `fix/ex-1541`). Commit: `<KEY>: <imperative>`. PR: the key in
   the title.
3. **One commit, one subject.** A commit that mixes two subjects is split before
   review.
4. **Each acceptance criterion names the scenario that proves it.** At
   execution's exit and at closure, each criterion is ticked with the scenario
   that covers it — its test, a screenshot or a dated observation. One scenario
   gives a single `it`; review does not count tests.
5. **Scope does not widen along the way.** An out-of-scope idea becomes a
   ticket, not an extra commit.
6. **The requester validates the framing.** Without explicit validation, the
   mission stays in the "ready" or "to refine" state.
7. **One state per mission.** An issue carries exactly one native status —
   `Backlog`, `Todo`, `In progress`, `In review` or `Done` on GitHub —, or the
   `ready-for-prod` label for the sixth state; one status on Jira. The single
   choice of status makes two simultaneous states impossible; on Jira, several
   labels leave the state undetermined and block the move to the next step, so
   the old one is removed when setting the new one.

## The editable model

Each step has its model in `workflows/model/<step>.yml`: the steps of its
sections, the edges that chain them, the entry state and the exit states.
Workflows kept outside the repository live in `workflows/local/model/`, which
git ignores; the format and the filing rules are the same. The statuses path has
its own, `workflows/model/statuses.yml`: the six canonical states and the eight
events that connect them, with their label, their description and their tracker
projection. The panel lists every model in the folder, draws them, edits them
and creates new ones in its **Workflows** tab; the format, the two kinds and
their rules are described in `workflows/model/README.md`.

Beside the workflows, **action flows** document a node's procedure: entry
conditions, ordered steps, gate, prohibitions and exit proof. They live in
`workflows/model/actions/` (versioned) and `workflows/local/model/actions/`
(ignored), carry `kind: action-flow` and cite the node they describe. The panel
lists them at the same level as the workflows, with the **Action flow** badge;
the type, the schema (thirteen keys), the filing, the link, the editing and the
validation are described in
[`model/README.md`](model/README.md#action-flows).

The `.md` document remains the reference: the model is its editable view, and
`node tools/check-workflows.mjs` reports, step by step, a section of the document
left without a step (or a step that anchors no section). A divergence is never
fixed automatically — it is up to the writer to decide.
