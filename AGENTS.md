# Repository Instructions

This repository is Sam's forked operational copy of `pi-subagents`.

## Remotes and pushing

- Push Sam's changes only to `github.com/sambauwens/pi-subagents`.
- Do not push to `github.com/nicobailon/pi-subagents`.
- Do not open or prepare upstream PRs unless Sam explicitly asks for one.
- If both remotes exist locally, use `origin` for Sam's fork and `upstream` for read-only upstream fetches.

## Pi package usage

Sam's Pi setup should consume this fork as a git package, not the upstream npm package, when fork-only fixes are needed.

Preferred package source:

```text
git:github.com/sambauwens/pi-subagents
```

## Validation

Before committing, run:

```bash
npm test
```
