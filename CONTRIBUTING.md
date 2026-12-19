# Contributing

Thanks for helping improve chm-markdown-transpiler.

## Development setup

- Node.js **≥ 24**
- pnpm **10**

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

## Workflow

1. Fork and branch from `main`.
2. Make focused changes with tests for new behavior.
3. Run `pnpm typecheck` and `pnpm test` before opening a PR.
4. Add a Changeset when the change should trigger an npm release (`pnpm changeset`).

## CHM fixtures

Integration tests use `fixtures/PowerCollections.chm`. If missing locally, e2e tests download it on first run. CI expects the fixture to be present or downloadable.

## License

By contributing, you agree that your contributions are licensed under LGPL-2.1-only, consistent with this project.

### AI documentation release checks

Use Node 24 and pnpm 10.33.2. Run frozen install, build, typecheck, tests and
`pnpm run smoke:packed`. The last check installs the local tarballs in a
temporary consumer with internal registry fallback disabled. For a coordinated
major release inspect the Changesets version diff for all eight packages,
refresh the lockfile, then run `node scripts/check-release.mjs v1.0.0` on
the versioned checkout. Confirm npm scope ownership and trusted publishing
for each package against this repository and release.yml. Arrange the first
publication of new package names with the scope owner before tagging.
Verify provenance and changelogs after an authorized release. Pushing a
matching tag or dispatching Release on a tag publishes packages.
