# tgbp-devkit

`@bcptechnologies/tgbp-kit`: the TypeScript kit and MCP server, plus the Python package in `python/` and the developer site in `site/`. The repo and the npm package are public: no secrets, private hostnames or customer data in code, tests or commits.

## Commands (pnpm)

- `pnpm lint` (biome), `pnpm format` (biome, writes), `pnpm typecheck`, `pnpm test` (vitest), `pnpm build` (tsc). CI runs lint, typecheck, test and build.
- In a worktree lane, prove a change with `lane-gate` (Bash `timeout: 600000`). It runs lint, secrets, whole-project types, the build when a build input changed, and the tests the change touches. For a quick types check mid-edit, `lane-gate --types` runs only the types step. A hand-run `pnpm typecheck`, `pnpm build` or `tsc --noEmit` is denied in a lane. Run a single test file as `build-slot -- pnpm exec vitest run <file>`. The bare commands above are for a main checkout, wrapped as `build-slot -- pnpm <script>`.
- `pnpm check:disclosure` sweeps published files for provider names (needs the private spec checkout). `pnpm check:python-parity` checks the Python client matches the TypeScript one.
- `pnpm build:fixtures` rebuilds the test contract fixture (needs forge).

## Generated files: never hand-edit, regenerate

- `pnpm generate:api` writes `src/api/*.generated.ts`, `python/spec/*.json` and `api-spec.lock` from the private API spec checkout (`TGBP_API_SPEC_DIR`).
- `pnpm generate:skills` writes `src/mcp/skills.generated.ts` and `agent-skills.lock` from the agent-skills checkout (`TGBP_AGENT_SKILLS_DIR`).
- `pnpm generate:registry` writes `src/registry/tokens.generated.ts` from the contracts checkout (`TGBP_SOURCE_DIR`).
- `pnpm generate:site-md` writes the `site/public/*.md` copies: edit the `.html` page, then regenerate.
- `python python/scripts/generate_models.py` writes `python/src/tgbp_kit/models.py` and `swap_models.py` from `python/spec/`.
- `test/fixtures/mock-tgbp.ts` comes from `pnpm build:fixtures`.
- Drift fails CI: `generate:api`, `generate:registry` and `generate_models.py` take `--check`, tests cover the skills and site copies, and CI checks out the commit in each `.lock` file.

## Publishing

A GitHub release tagged `v<version>` publishes the package to npm (`.github/workflows/publish.yml`); a `python-v<version>` release publishes the Python package (`publish-python.yml`). `prepublishOnly` runs `pnpm build`. The committed version stays `0.0.0-tagged`; the workflow stamps the real one.
