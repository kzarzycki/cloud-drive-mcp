# cloud-drive-mcp

Before any change, read `CLAUDE.local.md` and `AGENTS.local.md` if they exist; unless `workflow.enabled: false` is set in `.agents/loop.local.yml`, load the `engineering-loop` skill.

Scoped, version-checked Streamable HTTP MCP server for Google Drive, OneDrive, and SharePoint.

## Conventions

- **Commits:** Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `chore:`). Optional scope: `feat(api):`.
- **Branches:** `feat/<kebab-case>`, `fix/<kebab-case>`.
- **Before committing:** show the diff and the message. The hooks in `.pre-commit-config.yaml` lint the staged files on commit; `mise run check` runs the lints and the unit tests, `mise run check:all` every check CI runs, and `mise tasks` lists the rest.
- **Secrets:** never commit `.env`. CI fails if `.env` is tracked. Add false positives to `.gitleaks.toml`.
- **Decisions:** record architecture decisions as ADRs in `docs/adr/` (start from `docs/adr/0001-record-architecture-decisions.md`).

## Tooling (Node / TypeScript)

- `npm install` — install deps · `npm install <pkg>` — add a dep
- `npm test` — tests (vitest) · `npm run check` — biome lint + format · `npm run typecheck` — tsc
- CI gates **changed-file coverage**: every changed source line must be covered, via `@vitest/coverage-v8` + `scripts/check-coverage.mjs`.
- Layout: `src/`, tests in `tests/`. Node >= 24, ESM (`"type": "module"`).

## MCP server

- Server entrypoint: `src/server.ts`. It registers tools and speaks MCP over stdio.
- `scripts/smoke-server.mjs` boots the server and asserts it constructs — CI runs the same on top of the node test gate.
