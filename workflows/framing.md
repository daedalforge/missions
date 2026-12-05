# Framing

Turning a vague ticket into an executable mission. It is the step that costs the
least and avoids the most wasted work.

## What we do

1. **Read the ticket** and its context: requester, project, deadline if any. The
   type (`bug` or `story`) is set with the ticket; if it is wrong, it is fixed
   here, not during execution.
2. **Survey the ground**: the code concerned, the data, the neighbouring
   tickets. Framing is done with the repository open, not from memory.
3. **Write the brief** in the tracker from
   [`../missions/mission-template.md`](../missions/mission-template.md): context,
   objective, scope (inside / outside), acceptance criteria, constraints. The
   brief names 2 to 4 main scenarios in Given/When/Then, and each acceptance
   criterion names the scenario that proves it: a criterion without a scenario
   blocks framing.
4. **Split** if the work exceeds one mission: several tickets, each with its own
   objective. An oversized ticket comes back to framing.
5. **Propose a plan**: the execution steps, in order, with what is verifiable at
   each one.
6. **Estimate the points** once the plan is set, before declaring the branch:
   the host route (`POST missions/api/points`) sets the size on the ticket with
   the project's native value, and removes the other sizes of the family. The
   scale is `1, 2, 3, 5, 8, 13`; any other value, an unknown key or a project
   without a native shape is refused before the tracker, with its message.
   Re-read the ticket: a single size, the one the pane will show. The scale and
   the native shape are in
   [`../missions/README.md`](../missions/README.md#mapping-to-the-tracker),
   the command and how to read a refusal in the framing playbook.
7. **Declare the branch and its base** — directly in the panel's detail pane
   ("Branch" and "Base" fields, "Save" button), or by hand in
   `missions/<folder>/mission.yml` (format in
   [`../missions/README.md`](../missions/README.md#branch-and-base)): this is
   what authorises the execution session. The panel creates the mission folder
   if it is missing; the file stays local (ignored by git), it is never
   committed.
8. **Open the mission journal** in `missions/<folder>/journal.md`: the request
   verbatim, the readings, the observed state, the assumptions and the open
   points (format in
   [`../missions/README.md`](../missions/README.md#mission-journal)).
9. **Open the mission checklist** in `missions/<folder>/checklist.md`: one
   verifiable step per point of the plan, with the expected proof (format in
   [`../missions/README.md`](../missions/README.md#mission-checklist)).

## Exit condition — the mission is "ready"

- [ ] The objective fits in one sentence in the infinitive.
- [ ] The scope explicitly says what is **outside**.
- [ ] Each acceptance criterion is verifiable by a command, a test or a precise
      observation, and names the scenario that proves it; the brief names 2 to 4
      main scenarios.
- [ ] No criterion depends on an undecided decision.
- [ ] The execution plan is written and fits in a few steps.
- [ ] The branch and its base are declared in `missions/<folder>/mission.yml`.
- [ ] The journal is open in the folder (request, readings, assumptions, plan).
- [ ] The checklist is open: one verifiable step per point, with its expected
      proof.
- [ ] The estimate is set on the ticket: a single size from `1, 2, 3, 5, 8, 13`,
      re-read on the brief.
- [ ] The requester has validated — explicitly, in the ticket.

## Stop signals

- The ticket describes a solution ("add a button") without stating the problem:
  go back to the context before writing criteria.
- Two independent objectives in the same ticket: split.
- An unverifiable criterion ("the interface must be pleasant"): turn it into a
  concrete observation or remove it.
- An unavailable external dependency: name it as a risk, do not assume it is
  resolved.

## On the tracker

| Step | Jira | GitHub |
|---|---|---|
| Create the brief | new issue, description = template | new issue, body = template |
| Set the points | project's `story_points_field` field | `Story point` field |
| Move to ready | To Do status + `ready` label | native status `Todo` |
| Validate | requester's validation comment | validation comment, or an explicit thumbs-up |
