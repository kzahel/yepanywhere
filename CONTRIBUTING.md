# Contributing to Yep Anywhere

Thanks for helping improve Yep Anywhere. Focused pull requests are welcome:

- bug fixes, ideally with a regression test or clear reproduction steps;
- documentation corrections and missing user guides;
- tests that cover a real regression risk or tricky interaction;
- small, scoped improvements to existing features.

Bug reports and feature ideas are equally valuable. An
[issue](https://github.com/kzahel/yepanywhere/issues/new) with steps to
reproduce, logs, and expected versus actual behavior often helps as much as a
patch.

## Discuss large changes first

Open an issue or discussion before starting work that:

- changes architecture, transport, authentication, or session ownership;
- adds a new runtime dependency;
- adds a provider, a settings surface, or default-on user-visible behavior;
- moves or splits large modules.

Yep Anywhere keeps its running code lean and hand-built. Read the
[minimalist runtime ethos](DEVELOPMENT.md#contribution-ethos-minimalist-runtime)
before proposing a dependency, and the
[vanilla defaults](topics/vanilla-defaults.md) contract before proposing new
default behavior. Agreeing on direction first saves you from reworking a patch
that collides with in-flight work.

## Set up and check your change

[DEVELOPMENT.md](DEVELOPMENT.md) is the shared contributor guide. It covers
setup, the required-reading triggers for each kind of change, and the
architecture rules your change must follow. Before opening a pull request, run
the checks that apply to what you changed:

```bash
pnpm lint             # Lint diagnostics, warning-free
pnpm format:check     # Formatter verification
pnpm typecheck        # TypeScript checking
pnpm test             # Workspace unit tests
pnpm site:build       # Required when you change site/
```

Format only the files you edited
(`node scripts/biome.cjs format --write path/to/file.ts`); do not reformat the
whole repository. Fill in the
[pull request template](.github/pull_request_template.md), including the
client/server compatibility section when a client change consumes server
behavior.

## Commit messages and agent attribution

Follow the [commit conventions](docs/development/commits.md). If a coding agent
helped with a commit, record it with one trailer per contributing model and
nothing else:

```text
Contributing-model: <short-model-name>
```

Do not add a `Co-Authored-By` trailer naming a model, a "Generated with"
banner, a robot-emoji line, or a commit authored from a bot no-reply address.
The trailer states which model helped; this project does not credit an agent
as an author. `scripts/check-no-agent-attribution.mjs` enforces the rule, and
the `.husky/pre-push` hook runs it on unpublished commits:

```bash
node scripts/check-no-agent-attribution.mjs --range origin/main..HEAD
```
