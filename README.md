# Missions workspace

The backbone of the workspace fits in two versioned folders — what a mission is
(`missions/`) and how it advances (`workflows/`) — plus a local folder,
`playbook/`, that says how to play it. The plugin's code and tools hook into
them; configuration and the playbook stay on the machine.

## Installation

The plugin is not published on npm: it is installed from this repository into a
DSH profile.

```sh
dsh plugin --profile desktop add github:daedalforge/missions
```

Replace `desktop` with the profile in use (`web`, `tui`, ...). On first start,
the panel has no project yet. The declaration lives outside the package, in
`$DSH_HOME/missions/projects.yml` (`~/.dsh` by default):

```sh
mkdir -p "${DSH_HOME:-$HOME/.dsh}/missions"
curl -fsSL https://raw.githubusercontent.com/daedalforge/missions/main/missions/projects.example.yml \
  -o "${DSH_HOME:-$HOME/.dsh}/missions/projects.yml"
```

Then adapt the file to the machine's repositories and trackers. The local
playbook goes in `$DSH_HOME/playbook/`; neither is needed to start the panel.

## A mission lives in its tracker

A mission is work identifiable by a ticket, and that ticket lives in the
project's tracker: **GitHub** or **Jira**, never in a local file. The workspace
does not store mission state; the tracker is the only source of truth. This
repository carries the **method**, not the briefs.

Consequence: no "local" mission and no method mission. Work that has no ticket
is not a mission; it goes into an existing mission or it creates its ticket.

## One mission type, one workflow

Only one mission type remains. The path is the same for all of them:
**framing → execution → review → closure**. What varies from one project to
another is not the workflow but the **tracker**: a mission of a Jira project
opens on Jira, a mission of a GitHub project opens on GitHub. The project, its
repository and its tracker are declared on each machine in
`$DSH_HOME/missions/projects.yml` (or `missions/projects.yml` in a clone), a
local copy ignored by git of
[`missions/projects.example.yml`](missions/projects.example.yml).

## The three pillars

- [`missions/`](missions/README.md) — the mission: its identity, its states,
  where it lives, the template that describes it, and the project table.
- [`workflows/`](workflows/README.md) — the path: one page per step, plus the
  mapping table between workflow states and tracker statuses.
- `playbook/` (local to the machine, ignored by git) — the how-to per step: the
  recipe, the rules (code, review, prohibitions) and the repository brief. Its
  reading contract says which page each step reads; the session prompt names
  that page, and the session follows it instead of re-deriving the recipe. Its
  pages are specific to a team or a company, so they are not versioned.

`workflows/` says **what** to do and keeps the states; `playbook/` says **how**,
**under which rules** and **in which repository**. A playbook page does not copy
`workflows/`, it cites it.

## What stays on the machine (outside the repository)

The repository only versions code and the generic method. Four things live only
on the machine, because they name projects, a team, an identity or personal
tasks:

- `$DSH_HOME/missions/projects.yml` — the declaration of the machine's
  repositories and trackers. Copy `missions/projects.example.yml` to this
  location, then adapt it. The file is ignored by git; the panel reads it at
  startup.
- `$DSH_HOME/missions/pins.yml` — the pinned missions of this machine, written
  by the pane's pin. The file is ignored by git: a pin sorts the list for
  oneself, it is not shared. The panel creates it on the first action; when
  absent, the file means "nothing pinned".
- `$DSH_HOME/missions/tasks.yml` — the personal tasks of the **Tasks** tab:
  work that has no ticket, written by the tab's form. The file is ignored by
  git, is never sent to the tracker and is not shared. When absent, it means an
  empty list; when broken, it is reported and is never rewritten.
- `$DSH_HOME/playbook/` — the method pages specific to a team or a company. The
  panel reads them on the machine; they do not travel with the clone.
- `config/` — the Emacs, Ghostty and git dotfiles, `config/links-home.yml` and
  the GPG fingerprint used to encrypt `.gpg` files. None of this is needed by
  the plugin.

To get these settings back on another machine, copy the ones you need from the
original machine (or from a private dotfiles repository), then:

1. `cp missions/projects.example.yml "${DSH_HOME:-$HOME/.dsh}/missions/projects.yml"`
   and adapt the projects;
2. copy `playbook/` to `${DSH_HOME:-$HOME/.dsh}/playbook/`;
3. copy `config/`, then `node tools/link-config.mjs --check` to see the links to
   create and `--apply` to create them. In `config/tools/emacs/init-crypto.el`,
   replace the fingerprint with your own: `epa-file-encrypt-to` contains only a
   **public** key, never the private key, which stays in `~/.gnupg`.

The machine's git configuration follows the same path:
`config/tools/git/config` takes up the current global configuration and adds
`pull.rebase = true`, so that `git pull` replays local commits without passing
`--rebase`. A link puts it in place of `~/.config/git/config`; it therefore also
carries `gpg.format = ssh`, `commit.gpgsign = true` and
`machete.traverse.push = false`, since the repository file replaces the global
one. The machine's identity stays outside the repository, in
`~/.config/git/local`, which the file includes; `~/.config/git/attributes` and
`~/.config/git/ignore` also stay outside the link. If the clone disappears or
changes branch, the link breaks and the global configuration loses gpg, signing
and gitmachete — the identity survives, it is in `local`; the link must then be
put back from `config/tools/git/config`. The setting only applies to this
machine: `--no-rebase` remains possible case by case, and a repository without
divergence is not rebased.

`node tools/link-config.mjs` reads `config/links-home.yml` by default; the
`--manifest <file>` option lets you test another one.

## The plugin

The panel lives in `lib/`: host half (`index.js`, `trackers/`) and client
bundle. `lib/client.js` is **generated** — edit `src/client.template.js` and
`lib/view.js`, then run `node tools/build.mjs`. The helpers in `lib/view.js`
(filter, groups, relative age) are pure and tested without a DOM.

The panel has two reading scopes. **Missions** only reads **open** missions: a
`done` mission — issue closed on GitHub, status done on Jira — never enters it,
even if an old Status filter named it. The **Done** tab, between Missions and
Repositories, is the only door to closed missions: it reads the `done` ones
whose folder is declared on the machine (`missions/<key>/mission.yml`), with its
own filter bar and its own cache. Without a declared folder, no closed mission
is even read; the tab shows "No done mission declared on this machine." Its
**badge** shows the number of these declared closed missions: that count is read
at mount, on its own route, without opening the tab or carrying the rows — the
closed read it pays for is Done's, shared when the tab opens, and the rows
remain requested at open. Before this first response, the badge carries the
theme's animated refresh icon, not a zero.

A declaration that resolves no issue — number absent from the repository, or a
pull request number, which shares the numbering — is ignored silently: Done
returns the missions that resolve, and only a tracker failure keeps its banner.

From this tab, a closed mission can be **archived**: its folder moves under
`missions/archives/<folder>/`, nothing is deleted and the tracker is not
modified — the mission leaves Done and stays on disk. The same key can be
archived several times: if `missions/archives/<folder>/` already exists (a
mission re-declared after a first archive), the old folder takes in the new
files without overwriting them — an identical file is not duplicated — and a
file with the same name and different content refuses the action by naming it.

Done shows these closed missions with the mission tree: the same search field
(`aria-label` "Done outline"), the same Type, Epic, Project, Priority, Clear and
Missing filters, the same checklist anchors, the same pane and the same
keyboard. Only the status is frozen — no state bar, no select — and the list
footer counts the closed rows (`N done`).

The **Missions** tab is a flat list: open missions, one per row, to the left of
its right pane. The epic is no longer a tree level but a column: each row shows
its epic's short key (`MIS-2`), or an empty cell when it has none. The epic
title is no longer searchable — a query by epic name no longer unfolds anything
— but the key remains readable at the head of the row. Each row names its
priority: the three-bar marker, read by the screen reader ("Priority: High",
"No priority" without a level), keeps its shape. It also carries its story
points as text ("5 pts", "1 pt", "0.5 pt", nothing when the tracker gives none),
between the priority marker and the mission key. Half a point is part of the
scale: an estimate of `0.5` is written "0.5 pt", a total of `2.5` takes the
plural, and `0` stays singular ("0 pt"). The list order is fixed: decreasing
priority, then increasing story points, then mission key. A blocked mission
closes the list: it comes after all actionable missions, whatever its priority
and points. It is blocked by the `blocked` label — whose reason remains a
comment on the ticket — or by a Jira dependency: an incoming `Blocks` link to a
mission that has not yet reached review. Among blocked missions, one whose
reason names another's key, or which carries that key as a dependency, waits for
that one to pass first; the constraint propagates, and a cycle keeps the base
order. A mission's pin makes it pass ahead of all others, without changing this
order: pinning does not reorder the pinned missions among themselves, and a
query keeps its pinned ones at the top. One exception goes against the pin: a
blocked mission never passes ahead of its visible blocker, even when pinned.
While the list scrolls, the pinned ones hold the top: they remain visible above
the rows passing underneath, detached from the rest by a rule and a little air.
At rest, the list and the empty pane share the width: the pane announces what
opening a mission will show, like Done's. This pane is mounted in both tabs that list
missions — Missions and Done; **Tasks**, **Repositories** and **Settings** take
the width it occupied. The list itself keeps its single-column grid.

The search field **is** the list bar — `⌘K` opens it, `↑` `↓` move the
highlight, `Enter` opens the brief, `Escape` closes the pane then clears the
query, without leaving the list. The filters (Type, Epic, Project, Priority,
Clear, Missing) live in that column, under the field and above the state bar;
Type, Epic and Project open on a list of checkboxes — checking several values
joins them as OR within the dimension, the dimensions remaining combined as AND
— and the bar above keeps only the Outline and Refresh label. A single matcher
answers on the key (`206` finds `MIS-206`), the title and the checklist line — a
mission found by its checklist shows at most two anchors then `+N`, with its
count `checklist 3 / 5`. The field's count names **one** family (`1 of 12`,
`2 actions`): it is never added to a batch count. The state bar replaces the
Status select and follows the filters and the query: it counts the missions the
list shows, and each status keeps its segment, at zero if it is excluded. A
click on a row, or `Enter` on the highlighted row, opens the brief **in the
tab's right pane**: Done's pane, the same width, the same brief — the list keeps
the space it occupies and the pane takes its own. The close cross or `Escape`
close the brief; the pane stays in place, empty, at its width, and the list does
not take back the space. `Escape` clears the query only once the pane is closed.
Moving the highlight does not change the open brief, and the selection survives
a tab change: returning to Missions reopens the brief, a closed pane stays
closed. The brief **reads and writes** in the same place — its tabs, its branch
declaration, its priority, its blocking and its pin remain its only actions;
highlighting a declaration action leaves it as is, and `Save branch` is the only
button that writes it. The pane footer is a **named action bar**, set by the
state: a **primary** text button (`Start a session — <step>`, `PR validated` in
review, `Start a session — ship` in `ready-for-prod`, `Archive` in `done`), a
secondary text button `Check feedback` in review, the `Pin` / `Unpin` pin in all
states, and a **More** menu that names and describes the rare actions:
`Validate the mission`, `Tolgee import`, `Split into several PRs`, `Open on the
tracker`, `Start a free session`, and the danger `Close the local checkout` in
`ready-for-prod`. No rare action takes the primary's place; the pin depends
neither on the state nor on the mission declaration, and its own refusal (a
broken `pins.yml`) leaves the display in place while saying so. Archive is the
primary action of `done`: its click opens the panel modal, which names
`missions/<folder>/` and `missions/archives/<folder>/`, and `Confirm archive` is
the second click; the local close, a **More** danger, opens the same modal,
which names the branch (all the pairs of a split mission), the mission worktree
and any other checkout of these branches. `window.confirm` is never used.
Shortcuts follow the bar: `S` plays the primary action (and obeys the same
lock), `P` the pin, `A` the archive of a `done` mission, `M` opens **More**, and
`Escape` closes **More**, then the modal, then the pane.

The **More** menu also carries **Validate the mission** on a **framed** mission,
from `ready` to `in-review` (`ready`, `in-progress` or `in-review`), from a
GitHub or Jira board: it opens a session that rereads **the ticket alone** —
title, metadata, description and comments —, through the CLI on GitHub, through
the host route on Jira, the token staying with the host. It tests the need (is
it real, observed, for whom, bounded, not already covered?), judges its
coherence with itself and presents a numbered list of findings, each with its
severity, its evidence and the proposed correction. Nothing else is read: no
local file, no journal, no checklist, no repository, no branch, no PR; no
technical verification. The button only appears at that window: neither before
(`to-refine`) nor after review (`ready-for-prod`, `done`). The session stops
after the list: no line is applied before the requester's explicit agreement,
line by line. Only after the agreement, and for the validated lines alone, does
it correct the ticket body (the rest preserved) and post a dated comment; on
Jira, each correction is targeted in the ADF, the rest of the body keeping its
words and formatting. It touches neither the code, nor a commit, nor a push, nor
a PR, nor the state, labels or fields, nor the journal or checklist. No finding
concerns form alone: a ticket written otherwise but complete is not a finding.

The pane footer also carries **Blind review** when the mission is **in review**
(`in-review`), the state where it has a PR to reread: the click opens a
dedicated session on `blindReviewPrompt(mission)`, which plays no step and does
not move the ticket. The button is absent before (`to-refine`, `ready`,
`in-progress`), after review (`ready-for-prod`, `done`) and on an unknown state;
it remains rendered but disarmed when the session lock refuses (repository,
branch or base missing, state conflict), with the same message in the tooltip,
`aria-describedby="missions-session-blocked"` and the note `Session blocked:`
under the pane. The session reads **the ticket through the CLI**, finds the
branch's PR (`gh pr list --head <branch> --state all`), reads the PR and its
diff (`gh pr view`, `gh pr diff`), the commits since the base
(`git log --oneline <base>..<branch>`), then the pages that carry the rules and
standards: `playbook/workspace.md` (the fourteen prohibitions and the global
standard — PR titles and commit messages in English),
`playbook/execution.md` (code, test and commit rules, repository brief) and
`playbook/<project>.md` when it exists. The reading is **blind**: no journal, no
checklist, no session history before the verdict — a prompt contract, not a
technical isolation. Each finding cites the violated rule with its page and
section, its severity (`blocking` / `major` / `minor`), its evidence and the
proposed correction; a finding without a cited rule is not a finding, and "no
finding" remains a valid answer, with reading evidence in support. The verdict
is written **to the journal and checklist only** — section
`Blind review — <date>`, evidence block (verdict, PR and head read, pages read,
findings, checks run) —: the session writes neither code, nor commit, nor push,
nor review or PR comment, nor ticket body or comment, nor label, status or
field, it does not merge and does not write on `main`. Without a PR, it says so
and stops without writing; on a split mission, it reads each PR in the stack; if
the mission worktree is missing or not on the branch, it says so and stops
without writing. This action replays a reading: it replaces neither the
`in-review` review (which records the colleagues' validation and sets
`ready-for-prod`) nor execution, and sets no state.

The pane footer also carries **Check the tests** when the mission is
**in progress** or **in review** (`in-progress`, `in-review`), the two states
where a branch's tests are written and reread: the click opens a dedicated
session on `testsSessionPrompt(mission)`, which plays no step and does not move
the ticket. The button is absent from `to-refine`, `ready`, `ready-for-prod`,
`done` and an unknown state; it remains rendered but disarmed when the session
lock refuses (repository, branch or base missing, state conflict), with the
same message in the tooltip, `aria-describedby="missions-session-blocked"` and
the note `Session blocked:` under the pane. The session reads **the ticket
through the CLI** for its main scenarios, the mission worktree and its branch
and base, the tests the mission added or modified since the base
(`git diff --name-status <base>...HEAD`, filtered on the repository's test
paths), and the pages that carry the test rules: `playbook/workspace.md` (the
fourteen prohibitions and the global standard), `playbook/execution.md` (code,
test and commit rules, repository brief) and `playbook/<project>.md` when it
exists — read in the `missions` clone. It runs the repository's **bounded
suite** as the sheet bounds it (`npm test` for `missions`) and cites its result
— pass and fail counts, failing test names —; where the sheet keeps the suite in
CI (`manager`: `yarn test` stays in CI), it reads `gh pr checks` and says that
the suite was not run in the session; a red suite is a finding. It checks the
playbook's test rules: one `it` per main scenario of the ticket, none per
acceptance criterion, English names starting `should`, bodies in Given / When /
Then, no test for a shape variant or an edge case with no observable effect, and
the regression test an observed defect keeps. It presents a **numbered list**,
each finding with its `file:line`, the cited rule with its page and section, its
severity (`blocking` / `major` / `minor`), its evidence and the proposed
correction; a finding without a cited rule is not a finding, a scenario without
its `it` is one, and "no finding" is a valid answer with its reading evidence.
It then stops and waits for the requester's **explicit validation, line by
line**: no test file, no commit and no push before that accord, a refused line
stays out. A branch that conforms answers "no finding" with its evidence: the
verdict reaches the journal and the checklist, and nothing is committed or
pushed. Only after it, and for the validated lines alone, does it correct
those tests in the mission worktree — one commit per subject (`<KEY>: <imperative
in English>`), test files only, no production code —, re-run the bounded suite,
push the **mission branch only** (a push in `in-review` moves the PR head under
the colleagues' review, and the session says so) and record the verdict, the
validated lines, the suite result and the corrections in the journal and the
checklist. It writes no ticket body or comment, no label, no status, no field
and no PR review or comment; it does not merge and does not write on `main`.
Without a worktree or off the branch, or when the diff adds or modifies no test,
it says so and stops without writing; without a PR it reads no `gh pr checks`.
This action replays a reading: it replaces neither the `in-review` review nor
execution, and sets no state.

A mission row is 38 px and a rule separates two neighboring missions, never
before the first nor after the last. Below 900 px, the pane keeps Done's width
(`max-width: 46 %`) and the list takes the rest: nothing overflows
horizontally. The checklist rows come from
`GET missions/api/checklist-index`, memoized thirty seconds (`?refresh=1` pays
for it again): one disk read per panel open, not one per keystroke. The actions
count `search.q` (length tier), `search.family`, `preview.kind` (`mission`
only), `mission.open` with its `from` (`row`) and `mission.pin` (`pin` or
`unpin`). **Done** mounts the same tree, with its own field and its own filters:
a single list path for both tabs.

**Repositories** reads the repository scan when the tab opens, on the
`missions/api/repositories` route; no intermediate cache comes between the scan
and the display. A failed scan names the failure and keeps the rows already
read, never a zero.

Done and Repositories keep their pane, as before: the closed mission's brief or
the chosen repository's, and the invitation when nothing is chosen.

A project can declare its **translations** in its local copy of
`missions/projects.yml` — `translations.locales`,
`translations.languageFile`, `translations.reference`. The pane of a mission of
that project then gains a **Tolgee import** button, as long as the mission is
`in-progress` or `in-review` — the action stops there: ready for production or
delivered, the mission no longer offers it, and a project without locales never
offers it. The button reads the branch content (`git show <branch>:<file>`) for
the files its diff changes, picks up the `t()` keys they use and writes
`missions/<folder>/import-tolgee.xliff` with those missing or empty in at least
one declared locale. Keys with no value in the reference locale are listed
separately, never in the file; Tolgee is never called, the file import remains a
manual action.

## Themes

The panel offers two themes, chosen in the **Theme** selector and retained in
the session (`missions.theme`): **Default** and **Naruto**. A theme has no copy
of the layout of its own: the illustrated theme carries the `data-skin="paper"`
skin and brings only its `--skin-*` tokens and its rare decor variants. Naruto
shows the village photo, the Konoha portrait, the kicker "Konoha · mission log"
and the 忍 mark, in light as in dark. The banner lives without JavaScript and
without leaving the compositor: only `transform` and `opacity` move, so the
animation runs at 60 fps even when the panel rereads GitHub. The camera drifts
±4 % over 14 s, a mist scrolls in 60 s, a light crosses the frame every 12 s and
nine dust particles rise endlessly; the portrait and the bubble, for their part,
no longer move. Each loop returns exactly to its starting state: the drift is an
`alternate` loop, the mist a tiled pattern that shifts by a whole period, and
the light as well as the grains fade to zero at both ends of the cycle — the
seam is therefore never visible. `prefers-reduced-motion: reduce` cuts the four
animations. The default theme keeps the host's sober panel; an unknown stored
value, such as the old `noel` identifier, falls back to Default.

## The bar and Settings

The bar carries five tabs — **Missions**, **Done**, **Tasks**,
**Repositories**, **Settings** — each with its icon in front: a geometric line in
the default theme, a manga pattern in the manga theme. The label remains the
accessible name; the icon is only a marker (16 px, `currentColor`). Four tabs
carry a count badge: **Missions**, **Done**, **Tasks** and **Repositories**. The
Tasks one counts the tasks still open: it is read at mount on the local route
`missions/api/tasks/count`, which no tracker reader serves — the machine's store
suffices —, and reset after each write on the list the response returns, without
a second round trip. As long as a count is not proven, the badge carries the
theme's refresh icon, animated, in place of the number; the figure replaces it at
the first complete response, without one more request.

**Tasks** manages personal tasks that have no ticket, with the missions layout:
a list column that carries its search bar, and a detail pane on the right of
380 px (at most 46 % of the width). A task carries a mandatory title, an
optional multiline description, a priority (**Urgent**, **High**, **Normal**,
**Low**; Normal by default) and an optional due date, chosen with the native
date picker whose read value is `YYYY-MM-DD`; there is no longer a Category
field.

The bar searches the reference, the title and the description, ignoring case and
accents: `#12` as well as `12` find task `#12`, never `#112`. `⌘K` (or `Ctrl+K`)
brings the focus into the field, `↑` and `↓` move the highlight, `Enter` opens
the highlighted task, and `Escape` closes the open pane before clearing the
query. Each row shows only its reference `#<id>` and its title: open tasks come
before done ones, each group in file order, and a done task keeps its row, title
struck through.

The pane shows the reference, the title, the description, the priority, the due
date and the done state. It carries the actions: **Done**/**Reopen** toggles the
state, **Edit** loads the four fields, **Save** saves them, **Cancel** returns to
the detail, **Delete** removes the task from the file and empties the pane. At
rest, the pane stays empty and invites you to select a task; **New task** fills
it with an empty form (title, description, priority, due date) with **Add** and
**Cancel**. A host refusal — 400 on invalid input, 404 on an unknown task, 409 on
an unreadable `tasks.yml` — is shown in the pane without losing the list. None of
this goes through the tracker: no mission, no label, no comment.

The pane also carries **New session**, including for a done task: the panel
opens a session in its workspace, named after the task, and its composer receives
the title, the description, the priority, the due date and the state, with the
mention that it is a personal task without ticket or mission. Nothing is sent
automatically, and `tasks.yml` is not touched: the task never notes that a
session opened it. As long as the panel's workspace is not resolved, the button
remains disarmed and the pane gives the reason.

Tasks live in `missions/tasks.yml`, next to `pins.yml`, ignored by git. The
description accepts several lines: it is written as a YAML block, otherwise the
line breaks would be folded into spaces, and the read returns them as they are;
empty, it means `null`. The `category` key is no longer read: a `tasks.yml` that
still carries one keeps its value until the first write, which removes it — no
migration is done by default. A field is refused by the host — empty title,
unknown priority, due date that is not a real date such as `2026-02-30` or
`10/12/2026`, description that is not text — with a message and without writing
the file; modifying or deleting a task with an unknown identifier returns 404,
and a write on an unreadable file or one carrying an invalid entry returns 409
without rewriting it. Missing file: the list is empty and the tab says so.
Broken file: the message is shown, the tab remains usable, valid tasks remain
visible and the file is never repaired by default. A task's identifier is a
stable integer, assigned beyond the largest identifier already served: a deleted
task does not give back its number.

The **Missions** badge behaves the same way: it waits for the first response of
the open list to publish its count. A zero is therefore published only if the
list answered — a first failure or a first partial response leaves the badge
waiting, and a later reread keeps the figure already proven instead of bringing
back the loader or going through zero again.

**Repositories** splits the workspace root into three numbered segments —
**All** (the repos), **Clones**, **Worktrees** — in place of the old
`Show worktrees` switch. The segment lives only in the view: returning to the tab
finds `All` again, and nothing is written to the session. The header keeps the
scan count and the root; an empty segment says so instead of falling back to the
other kind. A **Clean up** button there offers the **clean** worktrees and
**without commits ahead** of their upstream (the local reading of "merged"): it
opens a modal that lists each folder and its branch, then deletes the folders one
by one; a worktree that has moved in the meantime is refused by the host and
reported, the branch is never deleted (a worktree without upstream is not
offered: nothing proves it is merged).

Between the header and the list, when the displayed kind has rows, the
**Repositories** bar searches the name, the displayed branch and the last commit
subject — never the path — and its **State** filter keeps the rows that answer
one of the four states: **Clean**, **Dirty**, **Detached**, **Unreadable**. The
states overlap (a detached and dirty repository answers both), the search and
the states combine, and the whole applies to the kind the segment shows: the
header and the badges, for their part, remain the scan counts. When no row
answers, the list says so and a button clears the bar. The choice lives only in
the session — `missions.repositories.filters` in `sessionStorage` — and an empty
bar leaves no key there.

Each repository row opens one thing only: the repository drawer. A worktree
carries its three gestures there — `Push` and `Bring into main` in the actions
bar, `Remove worktree` in `More`, last and marked danger — and a clone carries
none: push sends its branch to its upstream (**push**), the switch brings its
branch back into the main checkout (**adopt**), removal deletes its folder and
keeps its branch (**remove**). The two destructive gestures open the panel
modal, which names the folder, the path and the kept branch; `window.confirm` is
no longer used. Push goes in one click, without confirmation. A branch without
an upstream goes to `origin` with `--set-upstream`; a branch that has an
upstream goes under **lease**: `git push --force-with-lease` on the remote and on
the ref the upstream names, so the remote ref is rewritten only if it is still
the one the machine read. `main` is never pushed: a worktree on `main` has its
button disarmed, and a branch whose upstream is `main` is refused before any
gesture. The lease does not fetch: if the upstream moved since the last fetch,
git refuses the push ("stale info"); if a fetch refreshed the tracking ref and
the branch diverged, the lease passes and overwrites what that fetch revealed. A
branch that is only behind does not push: the host reads its upstream but
launches no push, and the drawer names the lag. A dirty tree pushes: git only
sends the commits, the panel neither commits nor stashes. On a detached
worktree, the button is disarmed: there is no branch to send. `adopt` and
`remove`, for their part, ask for confirmation then a `POST`; when the folder
holds only ignored files, the host refuses a first time and the second agreement
takes them with it. The drawer says the result, the list rereads the scan and,
while it stays open, the drawer rereads its detail (upstream, ahead/behind). One
gesture at a time in the tab, `Clean up` included. A clone carries none of the
three gestures: it has no main checkout, no folder to give back, no worktree
branch to send.

**Settings** arranges the three views that read neither the tracker nor the open
missions list: **Usage**, then **Workflows**, then **Playbook**, in a vertical
navigation on the left. The open section is the only one mounted; Usage is the
default. The right pane is no longer mounted there: the three sections take the
width it occupied (380 px), and the four other tabs keep theirs, empty or
filled. The Settings panel is a container (`container-type: inline-size`): below
560 px wide, Workflows switches to one column; Playbook has its own threshold at
820 px, where its rail folds into badges and its header stacks, so that a narrow
panel in a wide window does not overflow. No new storage key: `missions.tab`
holds the section (`usage`, `workflows`, `playbook`) as long as Settings is
open, so a session left on one of these old tabs reopens Settings on that
section; an unknown value falls back to Missions.

The Playbook section opens the page retained by `missions.playbook-page` — the
first as long as nothing is stored — and never touches the index. It reads like a
path: a 208 px rail carries the four steps **Framing**, **Execution**,
**Review**, **Closure**, each with its entry → exit state and its line count,
then **Workspace** under **Cross-cutting**; the open page shows its step kicker,
its title, `playbook/<page>.md` and its line count, the reading contract (badges
`Entry · …` → `Exit · …`, cited step document) and the gate the host computes:
the six sections, the status line, the cited document and the 200-line budget —
amber at 200/200, red beyond. The body is the markdown **rendered** by the host
(`lib/playbook-markdown.js`), never the raw source: section headings numbered
`01` to `06`, lists, tables, checkboxes, inline code, bold, italics, links,
quotes and code blocks — the last two constructs are covered by the rendering
unit test, no current page carries them and they remain outside the scope of this
mission. `Read | Write` toggles between reading and a monospace area; the draft
asks for confirmation there before changing page or returning to reading,
`Cancel` returns it to the file, `Save` (or `⌘S`) sends it with its `mtimeMs`
version. The server refuses any write that `node tools/check-playbook.mjs` does
not validate, and a file changed under the editor returns 409 without writing
anything. Under Settings, no tracker banner, and the periodic refresh never
rereads the open missions list.

## The usage report

The panel keeps its own bookkeeping: each action — a tab, a filter, a drawer, a
session — increments a local counter. One action = one `POST
missions/api/usage`, never awaited and never blocking: if the usage report fails,
the click it counted happens anyway. Nothing leaves the machine: the file is
`$DSH_HOME/storages/dsh-missions/usage.json`, written in one go (folder,
temporary file, `rename`), with at most 32 distinct details of 64 characters per
action.

The **Usage** section of **Settings** reads this file through
`GET missions/api/usage` and reads it as a report: the actions used sorted by
section and by number, the total and the covered window, the actions never used,
and the identifiers removed from the registry — which keep their count instead
of being erased. The `USAGE_ELEMENTS` registry ([`lib/view.js`](lib/view.js)) is
the only source of identifiers, labels and sections; adding an action means
declaring it there and calling it through `track()`.

Each row carries a verdict, printed with the count that produced it. No verdict
before the **gate** is crossed — 7 days and 20 actions since `startedAt`: a
young usage report knows nothing, and saying so is better than inventing. Past
the gate, the verdict reads in this order: **Remove** (0 usage), **Improve**
(last usage more than 30 days ago, whatever its past, or 1 to 2 usages),
**Grow** (≥ 15 usages, or ≥ 10 % of the actions), **Keep** (the rest, that is,
3 to 14 recent and discreet usages). These thresholds are starting hypotheses,
not orders: a verdict reads numbers, the panel never deletes an action.

## Conventions

- **The code is in English**: identifiers, strings, comments, error messages,
  interface labels. It is the language of the tooling and of the APIs it calls.
- **The documentation is in English**: this README, `missions/`, `workflows/`
  and the mission briefs.
- A PR is filled in like its issue: assignment, type, state, link, milestone
  ([`workflows/execution.md`](workflows/execution.md)).

## Reading rules

- A workflow document describes **one action**, not a tool: the Jira and GitHub
  commands are given side by side when they differ.
- An acceptance criterion without evidence is not a criterion; without a
  scenario, it is not one either: the brief names 2 to 4 main scenarios in
  Given/When/Then, and each step says what must be verifiable at its exit.
- This repository contains neither product code, nor mission brief, nor session
  journal.
