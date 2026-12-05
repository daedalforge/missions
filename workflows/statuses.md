# Mission statuses

Every mission ticket goes through the workspace's six canonical states, and the
eight events below move it from one to another. The tracker carries the state;
the `workflows/model/statuses.yml` model is the editable view of this page. On
GitHub, the state is the issue's **native status**, which GitHub advances itself
(assignment, linked PR, closure); `ready-for-prod` remains a **label**, for lack
of a native status for that step.

## The six states

| State | Label | Tracker (missions project) |
| --- | --- | --- |
| `to-refine` | To refine | native status `Backlog` |
| `ready` | Ready | native status `Todo` |
| `in-progress` | In progress | native status `In progress` |
| `in-review` | In review | native status `In review` |
| `ready-for-prod` | Ready for prod | label `ready-for-prod` |
| `done` | Done | native status `Done` or issue closed |

`to-refine` is the initial state, `done` the terminal state. A ticket carries
only one state at a time.

## The eight events

| From | To | Event | Writer | Artefact | Gate |
| --- | --- | --- | --- | --- | --- |
| `to-refine` | `ready` | framing validated | session | native status `Todo` | nine framing boxes ticked and requester agreement |
| `ready` | `in-progress` | branch pushed | session | native status `In progress` | the branch is pushed to the base |
| `in-progress` | `in-review` | PR opened and complete | session | native status `In review` | PR assigned, typed, milestone set, `Closes #N`, internal blind review validated |
| `in-progress` | `to-refine` | wrong framing | requester | native status `Backlog` | the framing or the scope changes |
| `in-review` | `ready-for-prod` | colleagues' validation recorded | session | label `ready-for-prod` | the colleagues' verdict is cited on each PR |
| `in-review` | `in-progress` | changes requested | requester | native status `In progress` | the colleagues requested changes on the PR |
| `in-review` | `to-refine` | out-of-scope diff | requester | native status `Backlog` | the requester decides the framing must be redone |
| `ready-for-prod` | `done` | merge and ticket closed | requester | issue closed | PR merged and ticket closed |

The three returns (`in-progress` → `to-refine`, `in-review` → `in-progress`,
`in-review` → `to-refine`) are the only arcs that go back up the path; the panel
draws them dashed, from the right.

## What the panel edits

State labels and descriptions are edited in the Workflows tab; identifiers,
roles and the tracker mapping remain read-only. Events are edited the same way:
the `from`/`to` pair is fixed, the condition, the writer, the artefact and the
gate are editable. The state vocabulary comes from `missions/projects.yml`: an
unknown state, a duplicate or a loop are refused before writing.
