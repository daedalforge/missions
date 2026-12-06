# The mission

A mission is work tracked by **a tracker ticket**. Its brief, its state and its
history live in the tracker; the workspace keeps only what the tracker cannot
carry: the mission branch and its base.

## Identity

| Tracker | Form | Example |
|---|---|---|
| Jira | `<REFERENCE>-<number>` | `EX-1541`, `EX-1207` |
| GitHub | `<REFERENCE>-<number>` | `MIS-52` |

The key is the work identifier, everywhere and without exception: branch name,
commit prefix, PR message, links between tickets. Local numbering is not
reinvented. The reference is declared by the **tracker** in
[`projects.example.yml`](projects.example.yml), copied locally as
`projects.yml` (ignored by git); on GitHub, it prefixes the issue number, whose
URL remains `…/issues/52`. Two projects working the same board therefore share
the same reference: it is what sorts a key.

## Two declarations: the tracker and the project

A **tracker** is what is read: a Jira board or a GitHub repository. A
**project** is what is worked on: a clone on the machine. The local
`projects.yml` file carries both sections, in that order.

```yaml
trackers:
  - id: soc
    name: Connect board
    reference: SOC
    tracker: jira
    jira: { site: …, email: …, story_points_field: … }
    map: { … }

projects:
  - id: clienthub
    repo: ~/projects/clienthub
  - id: backend
    repo: ~/projects/backend
```

- The tracker carries the `reference`, the `jira` or `github` block, and the
  `map` that translates the canonical vocabulary. It is read **only once**, even
  if several projects share it.
- The project carries the `repo` (mandatory) and, for Tolgee, its `translations`.
  It does **not** carry a board: the mission key designates the board, the
  `project` of its `mission.yml` designates the repository.
- A `reference` is unique **across trackers**, never between projects: two
  projects can share it. The panel refuses two trackers that claim it.
- A mission's identity is the pair **(repository, key)**. `SOC-1493` declared by
  `clienthub` and by `backend` are two distinct missions, with two folders, two
  branches and two worktrees. The same key twice in the same repository is an
  error, which names the two folders.
- A `mission.yml` folder without `project` remains **without repository**: no
  project is chosen in its place, even when the board declares only one. The
  pane shows "No repository" and does not open a session before the choice.

`blocked`, `priority` and `points` only need the key: the board suffices and the
repository is not read. The routes that touch the checkout (`tolgee`,
`local-close`, `archive`) receive the `project` with the key and refuse without
it with `400 project is required` — never by choosing a repository.

### Migrating an old `projects.yml`

The old schema kept `reference`, `tracker` (the type), `github`/`jira` and
`map` on each project. The new one moves them into `trackers:`:

1. copy the local file (it is ignored by git);
2. create a tracker per board, with its `reference`, its type, its accesses and
   its `map`;
3. keep on each project only `id`, `name`, `repo` and, where applicable,
   `translations`;
4. declare each mission's repository in its `mission.yml` (`project:`), when it
   is not already there.

A file left on the old schema is refused with a message that names the missing
`trackers:` section, never by an empty panel. A project that keeps `reference`,
`map` or `tracker` is refused in the same way, with the repository and the field
at fault: the board comes from the mission key, never from the repository.

## States

Six states, in this order: **To refine**, **Ready**, **In progress**, **In review**,
**Ready for prod**, **Done**. They are described in
[`../workflows/README.md`](../workflows/README.md), which also carries their
Jira and GitHub mapping.

A ticket does not skip a state: each transition has an exit condition written in
the corresponding step page.

In the panel, the groups are sorted by attention — **In progress**, **In
review**, **Ready**, **To refine**, **Ready for prod** — and not in workflow
order; the status filter, for its part, keeps workflow order.

## What lives where

| Item | Location | Versioned here |
|---|---|---|
| Mission brief (title, description, criteria) | Tracker | No |
| State, assignment, comments | Tracker | No |
| Branch and base (declared) | `missions/<folder>/mission.yml` | No — local, ignored by git |
| Mission journal (session narrative) | `missions/<folder>/journal.md` | No — local, ignored by git |
| Mission checklist (actions to verify) | `missions/<folder>/checklist.md` | No — local, ignored by git |
| Archived folder | `missions/archives/<folder>/` | No — local, ignored by git |
| Branch and commits | Project repository | Depending on the project |
| Closure evidence | Ticket comment | No |
| Method (this document, workflows) | This repository | Yes |

On GitHub, no GitHub Projects board: the list of issues suffices. A mission has
no sub-ticket; what would have been a sub-task is an acceptance criterion or a
mission in its own right.

## Branch and base

Two properties of a mission exist neither on GitHub nor on Jira: the **work
branch** and its **base branch**, the one it starts from and where its PR
returns (this is what makes it possible to follow the gitmachete tree and target
the right branch). They are **declared**, never inferred: the panel reads them
in the repository and queries neither git nor gitmachete. As long as no branch is
declared, it pre-fills the field with the conventional name — `<type>/<key>` in
lowercase, `fix/` for a bug, `epic/` for an epic, `feat/` otherwise — but does
not save it: only the value declared after Save is authoritative.

Each executable mission has **a folder** under `missions/`, with a
`mission.yml`:

```yaml
key: MIS-41
project: missions
branch: feat/mis-41
base: main
```

A mission split at review declares an **ordered list of pairs**, `branches:`, in
place of `branch`/`base` — the two forms do not mix:

```yaml
key: MIS-90
project: missions
branches:
  - branch: fix/mis-90-p1
    base: main
  - branch: fix/mis-90-p2
    base: fix/mis-90-p1
  - branch: fix/mis-90
    base: fix/mis-90-p2
```

The first pair gives the **mission base** (`main` above): it is the one closure
reads as reference base, and each part stacks on the previous one. The original
branch remains the last part; `mission.branch` and `mission.base` are the first
pair for code that does not need the list.

- **`key` is authoritative**: it is what links the file to the tracker mission
  (`MIS-52` or Jira key). The folder name is free; when it is missing, the panel
  creates it from the key by replacing non-alphanumeric characters with dashes
  (`MIS-41`, `daedalforge-missions-41`). The match is exact: after the switch to
  `MIS-n`, a declaration left on the old key `daedalforge/missions#n` no longer
  matches the mission; rename `key` in the file (the folder can keep its name).
- **`project` names the repository**: it is the id of a project in
  `projects.yml`. It is optional, but without it the mission remains "without
  repository": no project is retained in its place. Two folders can declare the
  same key in two repositories; the same key twice in the same repository is an
  error, which names the two folders.
- **No session without both**: a missing folder, or a missing field, leaves
  `branch`/`base` empty; the detail pane then leaves the fields empty and
  disables "Start a session" rather than assuming a branch.
- **Only one form at a time**: mixing `branch`/`base` and `branches`, emptying
  the list, repeating a branch, omitting `branch` or `base` in a pair, or
  writing an unknown field is refused by naming the field. Saving a single pair
  on a file that declares several is refused without writing: the list is
  written through the `POST missions/api/branches` route, never by hand.
- **The pane follows the list**: with several pairs, it shows the branches and
  their bases (the first marked "mission base") and hides the two fields; with
  one pair, the editor remains exactly the one from before, and a save that
  does not carry `branches` removes the list.
- **An error is visible**: unknown field, duplicated key between two folders,
  invalid YAML or empty value are reported in the panel, not swallowed. The
  pane can repair an empty or badly typed value by saving it; an unknown field,
  for its part, remains reported and refuses the rewrite.
- **A declaration without a displayed mission is not an error**: a closed mission
  or one assigned to someone else keeps its folder without appearing in the
  panel.
- **The folder is created at framing**, when the brief is validated; the branch
  itself only opens at execution, from `base`.

**The mission worktree**: the branch never opens in the clone. Each execution
works in `~/projects/<clone>-<KEY>` — a direct child of `~/projects`, derived
from the clone and the key — and the clone stays on its base, reserved for
manual tests before validation. The panel names this path in the execution
prompt, in the PR feedback prompt, in the free session prompt, in the validation
prompt and in the splitting prompt; `missions/<folder>/` and `playbook/` remain
in the clone, which the panel reads. A split mission keeps the same worktree:
it stays on the original branch, which is the last part of the stack.

### Splitting a PR into several (review)

A PR too big for review can be split into several stacked PRs, but **only at the
review step**: the pane's "Split into several PRs" button, disabled by the same
blocker as the session, opens a dedicated session on
`splitSessionPrompt(mission)`. It only appears for a mission with one pair and
disappears once the list is declared.

The session finds the branch's PR, reads the commits since the base, proposes
the boundaries and **waits for an explicit confirmation** before acting. It
creates each part at the cut commit (`git branch <part> <commit>`), with no new
commit and no force-push: part 1 starts from the mission base, part k from part
k-1, and the original branch becomes the last part. It pushes the branches,
opens a PR for each previous part (the 1st to the mission base, the kth to the
k-1), then retargets the original PR onto the previous part — it remains the
last part's PR; it writes the `branches:` list **through the route**
(`POST missions/api/branches`) and records the split in the journal. It does not
merge, does not close anything, sets no label, does not approve and does not
write on `main`: merge and closure remain the requester's actions.

Review then reads **each PR**; `ready-for-prod` is set only if each one is
validated, and a refusal names the one missing. Review feedback gathers the
remarks, corrects the branch concerned without publishing anything, submits its
list to the requester and writes — commit, push, answers — only after their
validation; it does not merge and does not resolve any thread.

### Validating a mission (from ready to review)

The pane carries a **Validate the mission** button on a **framed** mission, from
`ready` to `in-review` (`ready`, `in-progress` or `in-review`), from a GitHub or
Jira board: the click opens a dedicated session on
`validationSessionPrompt(mission)`, which plays no step and does not move the
ticket. The button only appears at that window: neither before (`to-refine`) nor
after review (`ready-for-prod`, `done`).

The session rereads **the ticket alone** — title, metadata, description and
comments — through the CLI on GitHub, through the host route on Jira, the token
staying with the host. Nothing else is read: no local file (`mission.yml`,
journal, checklist), no repository, no branch, no PR; no technical verification,
no code. It tests the need (is the problem real, observed, for whom, bounded,
not already covered?), judges its coherence with itself (verifiable criteria,
named decisions, state, labels, milestone and agreement comments consistent with
the body) and presents the list. A ticket written otherwise but complete is not
a finding, a ticket that contradicts itself is one; no finding concerns form
alone.

The session presents a numbered list — one finding per line, with its nature,
its severity, its evidence (quote from the ticket, metadata, comment), the
proposed correction and the expected action — or "no finding", with reading
evidence in support, and **stops**. No line is applied before the requester's
explicit validation, line by line: a refused line stays out, the list presents
itself again with what remains. Only after the agreement, and for the validated
lines alone, does it correct the ticket body through the tracker's action
(`gh issue edit --body-file` on GitHub, `/missions/api/ticket/body` on Jira), the
rest preserved — on Jira, one targeted correction per validated line, in the ADF
—, and post a dated comment that records the validation. It touches neither the
code, nor a commit, nor a push, nor a PR; it moves neither the status, nor the
labels, nor the priority, points, milestone or assignee; it writes neither
journal nor checklist. Merge and closure remain the requester's actions.

On Jira, the session reads the ticket through `/missions/api/ticket` and writes
through `/missions/api/ticket/body` and `/missions/api/ticket/comment`: the
token stays with the host, the session never sees it. A correction requires the
`updated` read just before (409 if the ticket has changed) and an exact passage
found only once (422 otherwise) — never a full rewrite.

### Blind review (in review)

The pane carries a **Blind review** button on a **mission in review**
(`in-review`), the state where it has a PR to reread: the click opens a dedicated
session on `blindReviewPrompt(mission)`, which plays no step and does not move
the ticket. The button is absent before (`to-refine`, `ready`, `in-progress`),
after review (`ready-for-prod`, `done`) and on an unknown state; it remains
rendered but disarmed when the session lock refuses (repository, branch or base
missing, state conflict), with the same message in the tooltip,
`aria-describedby="missions-session-blocked"` and the note `Session blocked:`
under the pane.

The session reads **the ticket through the CLI**, finds the branch's PR
(`gh pr list --head <branch> --state all`), reads the PR and its diff
(`gh pr view`, `gh pr diff`), the commits since the base
(`git log --oneline <base>..<branch>`) and the mission worktree, then the pages
that carry the rules and standards: `playbook/workspace.md` (the fourteen
prohibitions and the global standard — PR titles and commit messages in
English), `playbook/execution.md` (code, test and commit rules, repository
brief) and `playbook/<project>.md` when it exists. The reading is **blind**: no
journal, no checklist, no session history before the verdict — a prompt
contract, not a technical isolation. Each finding cites the violated rule with
its page and section, its severity (`blocking` / `major` / `minor`), its
evidence and the proposed correction; a finding without a cited rule is not a
finding, and "no finding" remains a valid answer, with reading evidence in
support.

The verdict is written **to the journal and checklist only** — section
`Blind review — <date>`, evidence block (verdict, PR and head read, pages read,
findings, checks run) —: the session writes neither code, nor commit, nor push,
nor review or PR comment, nor ticket body or comment, nor label, status or
field, it does not merge and does not write on `main`. Without a PR, it says so
and stops without writing; on a split mission, it reads each PR in the stack; if
the mission worktree is missing or not on the branch, it says so and stops
without writing. The button replays a reading: it replaces neither the
`in-review` review, which records the colleagues' validation and sets
`ready-for-prod`, nor execution, and sets no state.

### Check the tests (in progress, in review)

Le volet porte un bouton **Check the tests** sur une **mission en cours**
(`in-progress`) ou **en revue** (`in-review`), les deux états où les tests d'une
branche s'écrivent et se relisent : le clic ouvre une session dédiée sur
`testsSessionPrompt(mission)`, qui ne joue aucune étape et ne déplace pas le
ticket. Le bouton est absent de `to-refine`, `ready`, `ready-for-prod`, `done`
et d'un état inconnu ; il reste rendu mais désarmé quand le verrou de session
refuse (dépôt, branche ou base manquante, conflit d'états), avec le même message
dans l'infobulle, `aria-describedby="missions-session-blocked"` et la note
`Session blocked:` sous le volet.

La session lit **le ticket par le CLI** pour ses scénarios principaux, le
worktree de la mission, sa branche et sa base, les tests ajoutés ou modifiés
depuis la base (`git diff --name-status <base>...HEAD`, filtré sur les chemins
de test) et les pages qui portent les règles de test : `playbook/workspace.md`
(les quatorze interdictions et le standard global), `playbook/execution.md`
(règles de code, de test et de commit, fiche du dépôt) et `playbook/<project>.md`
quand elle existe — lues dans le clone `missions`. Elle lance la **suite
bornée** de la fiche (`npm test` pour `missions`) et cite son résultat — verts,
rouges, noms des tests en échec ; là où la fiche garde la suite en CI (`manager` :
`yarn test` reste en CI), elle lit `gh pr checks` et dit que la suite n'a pas été
lancée dans la session ; une suite rouge est un constat. Elle contrôle les règles
de test du playbook : un `it` par scénario principal du ticket, aucun par critère
d'acceptation, des noms anglais commençant par `should`, des corps en Given /
When / Then, aucun test pour une variante de forme ou un cas limite sans effet
observable, et le test de régression qu'un défaut observé conserve. Elle présente
une **liste numérotée**, chaque constat avec son `file:line`, la règle citée avec
sa page et sa section, sa gravité (`blocking` / `major` / `minor`), sa preuve et
la correction proposée ; un constat sans règle citée n'est pas un constat, un
scénario sans `it` en est un, et « aucun constat » est une réponse valable avec
ses preuves de lecture. Elle s'arrête ensuite et attend la **validation
explicite du demandeur, ligne par ligne** : avant cet accord, aucun fichier de
test, aucun commit et aucun push ; une ligne refusée reste dehors. Une branche
conforme répond « aucun constat » avec ses preuves : le verdict rejoint le
journal et la checklist, et rien n'est commité ni poussé.

Après cet accord seulement, et pour les seules lignes validées, elle corrige ces
tests dans le worktree de la mission — un commit par sujet
(`<KEY>: <impératif en anglais>`), fichiers de test seulement, aucun code de
production —, relance la suite bornée, pousse la **branche de la mission seule**
(un push en `in-review` déplace la tête de PR sous la revue des collègues, et la
session le dit) et consigne le verdict, les lignes validées, le résultat de la
suite et les corrections au journal et à la checklist. Elle n'écrit ni corps ni
commentaire de ticket, ni label, ni statut, ni champ, ni revue ni commentaire de
PR ; elle ne fusionne pas et n'écrit pas sur `main`. Sans worktree ou hors de la
branche, ou quand le diff n'ajoute ni ne modifie aucun test, elle le dit et
s'arrête sans écrire ; sans PR, elle ne lit pas `gh pr checks`. Ce geste rejoue
une lecture : il ne remplace ni la revue `in-review` ni l'exécution, et ne pose
aucun état.

**From the panel**: the detail pane reads in three tabs — **Details**
(properties and fields below), **Journal** and **Checklist** — and the actions
remain in the pane footer, under the tabs. They fit in a single row of icons —
open the ticket, validate the mission, check a PR's feedback, reread the diff
blind, split the PR into several, start a free session, close the local
checkout, archive a done mission, start the step's session — and each button
carries its name in a tooltip (`title`) as in its accessible label
(`aria-label`): the icon is recognizable on hover and to the screen reader, and
the row fits on one line. No action is an exception, destructive ones included:
**"Close the local checkout"** is the icon that opens the row, far from the
primary session, and its first click arms it — the drawing becomes a check, the
button fills with the danger color and its name becomes "Confirm — close the
local checkout"; the second click closes, and the note under the pane says what
the action deletes. Journal and Checklist take the remaining height, from the
tabs' rule to the session note or the blocking warning when they are there, to
the actions otherwise: it is their content that scrolls, not the pane. Details
keeps the pane's scrolling. The Details tab carries two fields, "Branch" and
"Base", and a "Save" button. Saving reuses the folder that already declares the
key, or creates it (`missions/<name derived from the key>/`), and writes only
that `mission.yml`. The panel edits neither the key nor the folder name; for a
key migration, edit `key` in the file. An emptied field disappears from the
file.

The **Priority** row is edited in place: it is a native `<select>` of the
workflow's four words. Choosing a value sends it immediately to the host route
(`POST missions/api/priority`), which translates the canonical word with the
project's table; the panel has no token and never knows the tracker's value. The
display only moves once the tracker agrees: a refusal leaves the old priority in
place and shows the error under the row. A mission without priority shows an
empty, non-selectable option, never a false level.

The **Points** row is chosen from the panel's scale — `0.5, 1, 2, 3, 5, 8,
13` — like the priority: the pane sends `POST missions/api/points` with the key
and the size, the host translates the size with the project's table, and the
panel has neither token nor tracker value. The row only moves once the tracker
agrees; a refusal leaves the old size and shows the error under the row. A
mission without an estimate shows an empty "No points" option, non-selectable; a
size outside the scale (`4`, inherited from the tracker) remains offered at the
end of the list, selected. Choosing the size already displayed writes nothing.
An unknown key, a size outside the scale or a project whose `map` does not
declare a native form are refused before the tracker, with their message.
Setting the points replaces: the `Story point` field carries a number, writing it
overwrites the old value without leaving a trace.

**Never versioned**: `missions/*/` is ignored by git. A declaration remains
local to the machine — it is neither committed, nor pushed, nor shared. A fresh
clone therefore starts without declarations: they are set again from the panel
at the first framing. The panel writes only that file, versioning is not its
business.

### Closing the local checkout

When the mission is `ready-for-prod` and its PR is merged, the pane offers
**"Close the local checkout"**. It is the only panel action that deletes a
branch; it replaces neither the merge nor the ticket closure, which remain the
requester's.

- **It checks before acting.** The host rereads the issue (still
  `ready-for-prod`, without state conflict) and the branch's PRs: there must be
  a PR merged to the declared base, and a merge commit (or the head) ancestor of
  `origin/<base>`. When the project squash-merges, the local branch is never an
  ancestor of the base: the evidence starts from the PR's `head.sha`, and
  `git rev-list --first-parent <head.sha>..<branch>` must be empty or contain
  only synchronization merges (other parents on `origin/<base>`). A `git fetch`
  precedes the second verification. Without evidence, nothing is deleted.

  For a split mission, the evidence is done **pair by pair**: each PR must be
  merged to its pair's base, and its merge commit an ancestor of
  `origin/<mission base>` (the base of the first pair). A refusal names the pair
  (`MIS-90 (fix/mis-90-p2 on fix/mis-90-p1): …`) and deletes nothing.
- **Two steps.** A first click announces what will disappear, a second sends
  the key. The panel sends only `{ key }`: paths, names and actions are decided
  by the host.
- **What it does.** `git worktree remove` (never `--force`, a dirty worktree
  refuses); the clone switches to the base through `checkout` then
  `merge --ff-only origin/<base>`; `git branch -D` on each branch in the list;
  the lines are removed from `.git/machete` by hand, in a single rewrite
  (children lifted, annotations kept, no `git machete` process); a section
  `## <date> — Closure` is added to the journal, with a `- PR:` line and a
  `- Branch:` line per pair.
- **What it does not do.** No tracker write, no remote branch, no `main`
  touched. Each refusal (no clone, state, PR, base, commit, dirty worktree,
  undelivered local commit) is a 409 and a message, without partial deletion.

### Archiving a mission

A `done` mission can be filed from the pane, **Done** tab: the **"Archive"**
icon, at the head of the footer row, moves its folder under
`missions/archives/<folder>/`. Like the local closure, it is confirmed in two
clicks: the first arms it — check, solid background, name "Confirm — archive the
mission" — the second sends. Under the footer, the note of a `done` mission
names this action ("This mission is done: no session. Archive moves the folder
to missions/archives.") instead of the session blocking sentence: on a closed
mission, archive is the only possible action, and the note must say which. The
confirming click is counted (`mission.archive` in the usage report).

**Archive in batch.** The Done list bar carries the same action on all displayed
rows: "Archive N missions", N being `filtered` — search and filters included,
never a mission that a filter excludes. The first click arms and says the
destination (`missions/archives/`), the second sends a single `POST archive-batch`
request with the returned keys. The arming carries the signature of these keys: a
changed filter, a cleared search or a silent reread between the two clicks turn
the next click into a new arming, never a blind confirmation. The host rereads
the `done` evidence once per project, then moves the folders one by one; a
refusal does not undo the others and is reported ("Archived 2 of 3; 1 refused:
MIS-…"), refused rows stay in place, a route failure removes nothing. The batch
is counted on the confirmed click (`mission.archive.batch`, detail = number of
keys). Like the simple archive, it touches neither the tracker nor `main`.

- **What it moves.** The whole folder, with its name, its `mission.yml`, its
  journal and its checklist. Nothing is deleted, nothing is rewritten.
- **What it checks.** The host rereads the closed issue in the tracker and
  refuses (409) any missing folder, any whose mission is no longer `done`, or
  any whose same-named archive contains a different file. The panel sends only
  `{ key }`; the second click confirms.
- **A re-declared key.** An archived key can be re-declared later (same ticket,
  new folder): the new folder is filed into the existing archive instead of
  being refused. A file the archive already holds, byte for byte, is the same
  file — it is not duplicated —; a file that differs refuses the action with its
  name (`missions/archives/<folder> already exists: journal.md differs`) and
  nothing has moved. An archive folder that is not a folder is refused in the
  same way.
- **What it does not do.** No tracker write, no branch, no commit, no `main`
  touched. The action replaces neither the merge nor the closure.
- **After.** The folder no longer being under `missions/`, the mission leaves
  the Done tab. To bring it back out, `mv missions/archives/<folder> missions/`.

## Mission journal

Each mission keeps its narrative in `missions/<folder>/journal.md`, next to
`mission.yml`: what the session read, decided and proved — not what it intends
to do.

- **It does not replace the brief.** The state, the binding decisions and the
  closure evidence remain in the ticket. The journal is the local logbook; a
  fresh clone does not carry it.
- **Form.** A title `# Journal — <key>`, then one section per step:
  `## <date> — Framing`, `— Execution`, `— Review`, `— Closure`. One adds, one
  does not rewrite.
- **When.** Opened at framing (verbatim request, readings, observed state,
  hypotheses, open points, plan), then completed at each step: changes and
  evidence at execution, the cited validation and the decision at review, merge and
  follow-ups at closure.
- **Who.** The session agent writes; the panel reads. The pane shows it in the
  **Journal** tab, as text, with its date, on the pane's remaining height, and
  does not modify it.
- **Never versioned.** `missions/*/` remains ignored by git, like
  `mission.yml`: the journal is not committed and not shared.

## Mission checklist

Each mission keeps its verification sheet in
`missions/<folder>/checklist.md`, next to `mission.yml`: the concrete actions to
run and their evidence, checked as execution proceeds. It does not replace the
acceptance criteria, which remain in the ticket; it says how they are verified.

- **Form.** Markdown: a title `# Checklist — <key>`, then one section per step
  or per theme (`## Framing`, `## Execution`…), and one action per checkbox:
  `- [ ]` to do, `- [x]` done, the evidence on the same line
  (`— *test*: npm test`, `— *reading*: …`). The `- [~]` marker of the old system
  remains read as "not exercised". Checklists taken over from the old system
  keep their original title (`# Manual checklist — SLV-114`): the form above is
  that of the checklists written by the agent at framing.
- **When.** Opened at framing with the plan's actions, checked at execution as
  you go, review with the cited validation, settled at closure: a checkbox left
  open is a named follow-up, not an oversight.
- **Who.** The agent writes, the panel reads: the pane shows it in the
  **Checklist** tab — counter `checked/total`, sections and checkboxes, on the
  pane's remaining height — without ever modifying the file.
- **It is not evidence.** Binding evidence lives in the ticket and the PR; the
  checklist is the session's local verification logbook.
- **Never versioned.** `missions/*/` remains ignored by git, like `mission.yml`
  and the journal: the checklist is not committed and not shared.

## The board comes from the key, the repository from the mission

`projects.yml` declares two separate things: the **trackers** (the boards:
reference, access, `map`) and the **projects** (the machine's repositories:
`repo`, `translations`). The versioned template is
[`projects.example.yml`](projects.example.yml).

A mission's board comes from its key: it is the tracker reference that prefixes
it, the longest first. No repository carries a board, and a repository can work
missions from several boards.

A mission's repository is declared in its `mission.yml` (`project:`, the id of a
project). It is what decides everything that touches the work: the clone the
worktree `~/projects/<clone>-<KEY>` starts from, the session prompt, the PR, the
Tolgee verification. Changing a mission's `project` therefore changes
repository, not board. At creation, the panel asks for both: the board (Project)
that receives the issue, and the repository (Repository) that will work it; the
folder's `mission.yml` is written right after. As long as no repository is
declared, "No repository" is shown and "Start a session" remains closed.

## Template

A mission's brief is created in the tracker from
[`mission-template.md`](mission-template.md). The sections are the same for Jira
and GitHub; only the tool's native fields (status, assignee, sprint) differ and
are not duplicated in the description. The `## Estimation` section does not copy
the calculation: it states the retained size, the one the tracker already
carries.

## Epics

An epic groups missions around the same objective. It is not a mission: it does
not follow the framing → review path, it carries neither branch nor PR, and it
does not occupy a ticket.

| Tracker | Epic form |
|---|---|
| GitHub | **milestone**; the mission is attached to it by the `milestone` field |
| Jira | native epic; the mission is attached to it by the epic link |

A mission belongs to **one single** epic. An epic is described by a title and a
short description, closes when all its missions are done, and is born with at
least one mission. The milestone's due date remains empty as long as there is no
date commitment: an epic is thematic, not calendar-based.

## GitHub fields

An issue carries **one type** native, **one state** carried by its native
status, and **one label** for the sixth state. The type says the nature of the
work — `Bug` or `Feature` on GitHub, `Bug`, `Story` or `Task` on Jira —, the
state says where the mission stands. The two are independent: a story can be in
review, a bug can be ready.

| Status or label | Role |
|---|---|
| status `Backlog` | framing not done or to redo |
| status `Todo` | framing validated, ready to execute |
| status `In progress` | branch open, execution in progress |
| status `In review` | PR open, awaiting review |
| label `ready-for-prod` | review done, awaiting delivery |
| status `Done` (or issue closed) | done |
| `Priority` = `Urgent` · `High` · `Medium` · `Low` | priority, one per issue |
| `Story point` = `0.5` · `1` · `2` · `3` · `5` · `8` · `13` | story points, one value per issue |
| label `blocked` | blocked mission: the reason is in an issue comment |

The native status is the issue's: GitHub advances it itself — assignment →
`Todo`, linked PR → `In review`, closure → `Done` —, and the panel does not
fight it. The five path states are declared there by the tracker's `statuses`
block in `projects.yml`. GitHub has no "ready for prod" status: this sixth state
remains the `ready-for-prod` label, which takes precedence over the status when
reading and is removed on any other transition. Priority and estimate are
organization fields specific to the organization, shared by its repositories;
the `fields` block names them and the `map` names their options. The panel writes
them through its routes; a session writes them through `node tools/field.mjs`
(`state`, `priority`, `points`). An issue carries **one single** native status
and **one single** type: the single choice makes two simultaneous states
impossible — the old label conflict no longer exists. Closing the issue is the
done state, like the `Done` status; `Not planned` and `Duplicate` also close the
mission. A blockage is stated by the `blocked` label **and** its reason in a
comment: the label says one is blocked, the comment says why and by what.
`blocked` is not a state — it never replaces the current state, and a blocked
mission keeps its state — it does not prevent starting a session either: it
informs. Removing it means unblocking, and posts nothing else. The epic is not a
label: it is a milestone.


## Reading

The panel reads **one board per tracker**, not one board per project. Two
projects that point to the same tracker therefore share a single read: the list
does not duplicate any key, and each row is then assigned to the project its
folder declares.

- **Independence.** A missing token, an exhausted quota, a network failure or
  insufficient rights on one side do not suspend the reading of the other
  trackers; the error is shown for the tracker concerned, the others remain
  readable.
- **No shared assumption.** Two trackers share neither vocabulary, nor
  pagination, nor reading cadence. What holds for one is not assumed for the
  other.
- **Complete identity.** A displayed mission always carries its project and its
  key (`MIS-52`, `EX-1234`). Two identical keys in two projects remain two
  distinct missions; a key that no folder declares is shown **without project**
  and keeps its reading actions.
- **Read-only.** Reading a tracker modifies nothing: neither the tracker, nor
  the repository, nor a local file.
- **My missions only.** Each read is filtered on the account that queries: the
  current assignee on GitHub, `assignee = currentUser()` in JQL on the Jira side.
  The account *to query* is never written in `projects.yml`: it comes from the
  token that talks to the tracker. Only the address that authenticates this
  token appears there (`jira.email`), when the tracker requires it — the token
  itself stays outside the repository.

## Mapping to the tracker

The workspace has a **canonical vocabulary**, the same everywhere: states
`to-refine`, `ready`, `in-progress`, `in-review`, `ready-for-prod`, `done`,
types `bug`, `story`. Documents, branches and commits use it; a translation
takes place only at the tracker boundary.

This translation is data, not a convention: each project declares it in
`projects.yml` (local copy). On GitHub, the five path states are carried by the
**native statuses** declared by the `statuses` block (`Backlog`, `Todo`,
`In progress`, `In review`, `Done`); the sixth, `ready-for-prod`, remains a
**label** declared in `map.states`, and `blocked` escapes the table: it is not
translated, it is set as is on the ticket. Priority and estimate follow the
`fields` block (`Priority`, `Story point`): the `map` then names the field
option, never a label. The host writes the state, the priority and the estimate
through its routes, because it has no token; the session writes them through
`node tools/field.mjs`. At creation, the adapter rewrites `Backlog` after the
assigned POST: GitHub has already moved the issue to `Todo`, the mission is born
"To refine".

`points` follows the same rule as `priority`, with one difference: the size is a
number, not a workflow word. It is the host that writes it — `Story point` field
on GitHub, the project's `story_points_field` on Jira — and it refuses to write
when the declaration does not give a native form. The panel never edits it: it
is set at framing.

| Canonical | GitHub (`missions`) | Jira (three-status example) |
|---|---|---|
| `to-refine` | native status `Backlog` | `To Do` |
| `ready` | native status `Todo` | `To Do` + `ready` label |
| `in-progress` | native status `In progress` | `In Progress` |
| `in-review` | native status `In review` | `In Review` |
| `ready-for-prod` | label `ready-for-prod` | `Ready for prod`, or the project's deployment statuses (`Local Testing`, `Staging Test`) |
| `done` | native status `Done` or issue closure | `Released` or `Done` (depending on the project) |
| `bug` | issue type `Bug` | type `Bug` |
| `story` | issue type `Feature` | type `Story`, `Task` |
| `urgent` / `high` / `normal` / `low` | `Priority` field = `Urgent` / `High` / `Medium` / `Low` | `Highest` / `High` / `Medium` / `Low` |
| story points | `Story point` field (number) | `story_points_field` field (default `customfield_10016`) |
| blocked | label `blocked` (the board's other label) | label `blocked` |

Jira names `Story` and `Task` as two distinct types: the workspace makes only
one of them, the `story` mission. `Epic` and `Sub-task` remain untranslated — an
epic is not a mission.

Two consequences:

- A project whose `map` is incomplete cannot receive a mission: one does not
  guess where to set a state.
- Two projects can name the same state differently — the `map` is authoritative,
  never the memory of whoever works.
