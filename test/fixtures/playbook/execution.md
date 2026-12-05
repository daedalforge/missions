# Execution

Entry: ready → Exit: in-review

Document: workflows/execution.md

## Before acting
- Check the ticket and the branch.

## The steps, in order
1. First step.
2. Second step, which cites [the document](../workflows/execution.md).


- Filler step 1.
- Filler step 2.
- Filler step 3.
- Filler step 4.
- Filler step 5.
- Filler step 6.
- Filler step 7.
- Filler step 8.
- Filler step 9.
- Filler step 10.
- Filler step 11.
- Filler step 12.
- Filler step 13.
- Filler step 14.
- Filler step 15.
- Filler step 16.
- Filler step 17.
- Filler step 18.
- Filler step 19.
- Filler step 20.
- Filler step 21.
- Filler step 22.
- Filler step 23.
- Filler step 24.
- Filler step 25.
- Filler step 26.
- Filler step 27.
- Filler step 28.
- Filler step 29.
- Filler step 30.
- Filler step 31.
- Filler step 32.
- Filler step 33.
- Filler step 34.
- Filler step 35.
- Filler step 36.
- Filler step 37.
- Filler step 38.
- Filler step 39.
- Filler step 40.
- Filler step 41.
- Filler step 42.
- Filler step 43.
- Filler step 44.
- Filler step 45.
- Filler step 46.
- Filler step 47.
- Filler step 48.
- Filler step 49.
- Filler step 50.
- Filler step 51.
- Filler step 52.
- Filler step 53.
- Filler step 54.
- Filler step 55.
- Filler step 56.
- Filler step 57.
- Filler step 58.
- Filler step 59.
- Filler step 60.
- Filler step 61.
- Filler step 62.
- Filler step 63.
- Filler step 64.
- Filler step 65.
- Filler step 66.
- Filler step 67.
- Filler step 68.
- Filler step 69.
- Filler step 70.
- Filler step 71.
- Filler step 72.
- Filler step 73.
- Filler step 74.
- Filler step 75.
- Filler step 76.
- Filler step 77.
- Filler step 78.
- Filler step 79.
- Filler step 80.
- Filler step 81.
- Filler step 82.
- Filler step 83.
- Filler step 84.
- Filler step 85.
- Filler step 86.
- Filler step 87.
- Filler step 88.
- Filler step 89.
- Filler step 90.

## Observed traps
- Known trap, **in bold** and in *italic*.

## Exit proof
- Expected proof, cited by [`workflows/execution.md`](../workflows/execution.md).

## The rules
- Step rule.

### Conventions `manager` (React / TypeScript)

- **A component never returns `undefined`**: the condition that leaves it out
  is computed at the parent. *Reason: a hole goes unnoticed.*

## The repository sheet
| Repository | Commands | Gates and traps |
| --- | --- | --- |
| `missions` | `npm test`, `node tools/build.mjs`, `node tools/check-workflows.mjs`, `node tools/check-playbook.mjs` | `lib/client.js` generated (empty diff after build); prompt pinned character by character; `node tools/check-playbook.mjs` when the playbook changes |
| `manager` | `yarn install`, `yarn typescript` (`tsc --noEmit`), `yarn lint` | `yarn test` (Cypress component) stays in CI; `.env` prepared from `.env.local.dist`; `yarn.lock` only moves with a dependency; texts through the `@tolgee/react` package, never the CLI |
| `connect` | `composer install`, `APP_ENV=testing composer test:parallel` | the bounded tests of the sheet, with `APP_ENV=testing`; existing tests carry no Given / When / Then, new code follows the rule |
| `clienthub` | `fvm flutter pub get`, `fvm flutter analyze --fatal-warnings`, `fvm flutter test` | `playbook/clienthub.md`: gates, dated traps, gaps; bounded tests; generated SDK; design system tokens; `tolgee` package |
| `backend` | `composer install`, `composer test:unit`, `composer test:functional`, `composer phpstan:analyse`, `composer phpcs:analyse`, `composer phpmd:analyse` | targeted tests and analysers; the full suite stays in CI |
| `core-service` | `symfony composer install`, `symfony composer test:db:setup`, `symfony php bin/phpunit`, `symfony composer test:db:drop` | dedicated test database; bounded tests of the sheet |
| `marketplace-service` | `composer install`, `composer test:db:setup`, `php bin/phpunit <path>` (env `test`), `composer test:db:drop` | `test:all` and `test:coverage` stay in CI; `_test` database; the `tests/Schema/*.json` snapshots are neither regenerated nor committed; a Casbin migration sets and removes each rule in isolation |
| `ticketing-service` | `symfony composer install`, `symfony composer test:db:setup`, `symfony php bin/phpunit`, `symfony composer test:db:drop` | dedicated test database; bounded tests of the sheet |
