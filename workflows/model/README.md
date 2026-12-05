# Workflow models

One file per workflow, in `workflows/model/`. Workflows kept outside the
repository live in `workflows/local/model/`: same format, another folder (see
"Local workflows"). The method's four steps are called `framing.yml`,
`execution.yml`, `review.yml` and `closure.yml`; the statuses path is called
`statuses.yml`. Any other `.yml` file in the folder is one more workflow; the
panel's list is the folder. The `actions/` subfolder does not contain workflows
but the **action flows** (see below): `loadWorkflows` only reads the folder's
`*.yml`, so it ignores them.

The `workflows/<workflow>.md` document remains the reference: it says what the
step requires. The model is its editable view — the points and the edges — and
the panel (**Workflows** tab) edits and creates it. The model is never the
source: when the two diverge, the concordance reports it, it does not repair it.

## Two kinds

`kind` is `step` or `statuses`. When absent, it is `step`: the four step models
did not have to be rewritten.

- A **step** workflow has **steps**: each node cites the section of the document
  where the step is described, and a writer.
- A **statuses** workflow has **states**: each node is a canonical state of
  `missions/projects.yml`, with its readable label, its description and the
  tracker projection. It has neither section nor writer — a state is not a step.
  Its six nodes are read once each, in the vocabulary order, and its edges are
  the **events** that move from one state to another.

## What a step file contains

```yaml
workflow: framing            # the step name, equal to the file name
title: Framing               # what the panel displays
description: Read the ticket # optional: 280 characters at most
document: workflows/framing.md
entry: to-refine             # the state the step starts from
exit:
  - ready                    # the states the step can stop at
nodes:
  - id: read-ticket          # unique slug, never the name of a state
    label: Read the ticket and its context
    section: What we do      # a title of the document
    writer: session          # who does the step
    condition: …             # optional: when the step applies
    artifact: …              # optional: what it leaves behind
    gate: …                  # optional: what it must satisfy
edges:
  - from: to-refine          # a state or a step
    to: read-ticket          # a step or a state
    when: …                  # optional: the condition of the transition
```

`description` is optional and purely documentary: 280 characters at most,
written only when it is filled in. A line break is allowed there; the YAML then
writes it as a block (`|-`) and the panel edits it in a three-line `textarea`. It
is what the list card displays, on two lines at most; without it, the card shows
`summary`, the document's first paragraph.

`writer` is `requester`, `session` or `tool`.

## What a statuses file contains

```yaml
workflow: statuses
kind: statuses
title: Mission statuses
document: workflows/statuses.md
entry: to-refine
exit:
  - done
nodes:                       # the six canonical states, once each
  - id: to-refine
    label: To refine
    description: The ticket is open; nothing is decided yet.
    tracker: native status Backlog
edges:                       # the events, from one state to the next
  - from: to-refine
    to: ready
    when: framing validated
    writer: session
    artifact: native status Todo
    gate: nine framing boxes ticked and requester agreement
```

A statuses edge carries, in addition to `from`, `to` and `when`, the three
optional fields `writer`, `artifact` and `gate`. The panel edits them; a step
model that carries them remains valid, and the panel displays them there too.

## Action flows

A **workflow** is the life cycle: it owns the states. An **action** is a node of
a workflow: it does not own a state. An **action flow** is the procedure of an
action — its entry conditions, its ordered steps, its gate, its prohibitions and
its exit proof. It does not live on its own: it cites the node it documents.

An action flow is not a kind of workflow: it is a separate model type,
`kind: action-flow`, filed in the `actions/` twins of the two model folders.

| Filing | Model | Link |
| --- | --- | --- |
| versioned | `workflows/model/actions/<key>.yml` | a node of `workflows/model/<workflow>.yml` |
| local | `workflows/local/model/actions/<key>.yml` | a local or versioned node |

The first flow is `workflows/model/actions/splitting.yml`, the procedure of
review's `split` node (`section: When the PR is too big`, `writer: session`). Its
procedure is also written in prose in `workflows/review.md` and in the splitting
prompt (`SPLIT_BRIEF`): the YAML is its structured, editable transcription, the
prompt remains the source executed for this batch.

## What an action flow file contains

```yaml
kind: action-flow              # the type, always written
flow: splitting                # the key, equal to the file name
title: Split an oversized PR
description: …                 # optional: 280 characters at most
workflow: review               # a workflow that exists
action: split                  # a node of that workflow
section: When the PR is too big   # the node's section, exact text
writer: session                # the node's writer, exact text
entry:                         # the entry conditions, at least one
  - the PR is too big for a serious review
steps:                         # the steps, in order, without duplicates
  - Find the branch's PR with `gh pr list --head <branch> --state all`
gate: the requester has confirmed the splitting
forbidden:                     # the steps the session does not do
  - merge a PR
  - write to `main`
proof: the `branches:` list written through the route, one PR open per part
```

The thirteen keys are `kind`, `flow`, `title`, `description`, `workflow`,
`action`, `section`, `writer`, `entry`, `steps`, `gate`, `forbidden` and `proof`.
`description` is the only optional field; `entry`, `steps`, `gate`, `forbidden`
and `proof` are mandatory and non-empty. A flow has neither `document` nor
`local`: it cites the section of its workflow's document, and it is the folder
that says its filing.

## Editing an action flow

In the **Workflows** tab, an action flow is an entry in the same list as a
workflow, with the **Action flow** badge and the `review › split` link. Its
detail card has two tabs:

- **Information**: the title, the description, and the link (`flow`, `workflow`,
  `action`, `section`, `writer`) in read-only mode — it comes from the node;
- **Procedure**: the entry conditions, the steps (add, delete, order), the gate,
  the prohibitions and the exit proof.

**Save** posts the flow to `POST /missions/api/action-flows/model`; the server
validates and writes nothing on refusal. **Cancel** returns to the last read
state. Creation and moving from the panel do not exist: a flow is added by a
commit, then edited in place.

## Rules

The file is validated on every write, and by `node tools/check-workflows.mjs`.

- **Strict keys**: an unknown key is refused — a typo shows up instead of being
  lost. A statuses node that carries `section` is an unknown key.
- **Ids**: for a step, a slug (`a-z`, `0-9`, dashes), unique, distinct from a
  state name. For statuses, the id is a canonical state, unique.
- **States**: `entry` and `exit` come from the canonical vocabulary of
  `missions/projects.yml`. An unknown state is refused.
- **Six states**: the statuses workflow cites them all, once each, in the
  vocabulary order.
- **Sections**: a step's `section` must be a title of the step's document, exact
  text. A title without a step is an **orphan section** — a warning, not an
  error. Statuses have no section.
- **Edges**: `from` and `to` designate a known point; no self-loop, no double
  edge. Every point must be reachable from `entry`, and every `exit` reachable.
  A graph with no edges at all is a valid draft: that is what workflow creation
  writes.
- **No coordinates**: the panel computes the drawing. The file only states the
  graph.
- **Action flows**: `flow` is unique across the two folders and equal to the
  file name; the `(workflow, action)` pair is unique; `workflow` exists and
  `action` is a node of that workflow; `section` and `writer` are the node's,
  exact text; the steps do not repeat; an unknown key is refused. An orphan flow
  (unknown workflow or action, diverging section or writer, empty gate) is
  refused with its file and its field.

## Creating a workflow

The panel does it with the **New workflow** button, in the right panel's
**Information** tab: **three fields only**, the title, the description and the
kind (`Steps` or `Statuses`). Everything else is derived from the title or set
by default, and is never re-entered.

- **The key** is the title folded into a slug: accents removed, lowercase,
  anything that is not a letter or a digit becomes a dash, 80 characters at
  most. `Deploy v2 !` gives `deploy-v2`; a title with no letter or digit is refused
  (`invalid-key`).
- **The document** is `workflows/<key>.md`, or `workflows/local/<key>.md` when
  the workflow is local.
- **The filing** is chosen with the **Versioned** switch, checked by default.
  Unchecked, the model and its document go under `workflows/local/`, which git
  ignores; the same switch, in the **Information** tab, moves them later. The
  key and the document are unique across the two folders.
- **The entry** is `to-refine`, **the exits** are `[done]`. Validation remains
  strict: an unknown state is refused as before.
- **The document** is born with a skeleton: `# <title>\n\n## What we do\n` for a
  steps path — the section the first step will cite — and `# <title>\n` for a
  statuses vocabulary.
- **A collision** is refused, never suffixed: if `workflows/model/<key>.yml` or
  `workflows/<key>.md` already exists, creation returns 400 (`duplicate-key` or
  `duplicate-document`) and writes nothing.

The creation form sends only `{ title, description, kind }`. The route still
accepts `workflow`, `document`, `entry` and `exit` when a direct call provides
them — that is test compatibility, not the panel's path.

## Editing a workflow

Clicking a workflow opens the panel on the **Information** tab: the title, the
**description**, the entry and the exits are edited; the **key**, the **kind**
and the **document** are read only — the key names the files, the kind changes
the nature of the model. **Save** posts the complete model to
`missions/api/workflows/model`; **Cancel** returns to the last read state.

When the title changes, the first level-1 title of the document is rewritten as
`# <title>` and the rest of the file is not touched. Without a title change, the
document is not rewritten. An absent document is never created by a save.

The **Graph** tab carries the editing of the selected point and edge, the
**Graph** card and the edge form; clicking a node on the canvas switches to it.

## Checking by hand

```sh
node tools/check-workflows.mjs
```

The command reads `missions/projects.yml` for the vocabulary, loads the models
and action flows from both folders, and displays for each its kind, its counters,
its errors and its orphan sections. It also checks each flow's link to its
workflow and its node, and exits with an error (code 1) as soon as a model or a
flow is invalid, naming the faulty file.

## Local workflows

A workflow can stay on the machine, outside git. Two folders are enough:

| Filing | Model | Document |
| --- | --- | --- |
| versioned | `workflows/model/<key>.yml` | `workflows/<key>.md` |
| local | `workflows/local/model/<key>.yml` | `workflows/local/<key>.md` |

`workflows/local/` is in `.gitignore`: a fresh clone does not carry it, and
`check-workflows` does not complain about it. The **folder** says the filing,
never the YAML: no `local` field exists in the model, otherwise a versioned file
could designate an ignored file.

Filing rules:

- a local model's `document` stays under `workflows/local/`; a versioned model's
  stays under `workflows/` — outside its folder, it is refused
  (`document-outside-folder`);
- a key exists in only one folder at a time: creation and moving refuse a key or
  a document already taken by the other folder;
- moving is a single step: the server validates, writes the target, then deletes
  the source, and rewrites `document` to the target folder's convention. A
  workflow without a document moves without creating one.
