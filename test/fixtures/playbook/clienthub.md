# clienthub

Repository page: the gates, the rules and the traps of clienthub.

## Before acting
- Read the repository sheet and the dated source playbook.

## The steps, in order
1. `fvm use`
2. `fvm flutter pub get`
3. `fvm flutter analyze --fatal-warnings`
4. `fvm flutter test`

## Observed traps
- A build without `--flavor standard|flexo` fails (2026-11-23).

## Exit proof
- The `lint-n-test` CI is green.

## The rules
- C03: no nested `if`.
- T01: watch the test fail without the fix.

## The repository sheet
- Repository: `clienthub`.
