# Contributing

## Workflow

`main` is protected. Nobody pushes to it directly — every change goes through a pull request, including the repo owner's.

1. Branch off `main`: `git checkout -b feat/short-name`
2. Commit and push the branch.
3. Open a pull request against `main`.
4. Answer every review comment. CodeRabbit and Devin Review both review each PR automatically.
5. Once CI is green and the owner has approved, the PR is merged. (The owner's
   own PRs cannot be approved — see [Owner-authored pull requests](#owner-authored-pull-requests).)

## Before you open the PR

```bash
npx prisma generate
npm run typecheck
npm test
```

Prisma 7 generates the client into `src/generated` rather than `node_modules`,
and nothing runs it for you — not `npm ci`, not `migrate deploy`. Until it has
run, anything importing `src/generated/prisma/client` fails to resolve. The
directory is gitignored because it is build output.

`npm test` needs two variables, or `src/config/env.ts` exits at import before a single test runs:

- `DATABASE_URL` — a reachable PostgreSQL database
- `JWT_SECRET` — at least 32 characters

Put both in the `.env` file that `src/config/env.ts` loads. CI runs the same suite against a Postgres service container (`.github/workflows/ci.yml`), so a local run is a shortcut, not a substitute — the PR check is the authority.

Both commands must pass. If a test fails for a reason you believe is unrelated, say so in the PR body instead of skipping it.

## Setting up a database

A fresh database needs three things, and only the first one is a migration:

```bash
npm run db:setup
```

That runs `prisma migrate deploy`, then both RAG seeders. The seeders are not
migrations because they need `GEMINI_API_KEY` and one embedding call per row —
48 for the disease knowledge base, 81 for the crop-advice corpus.

Both are idempotent, but only `seed:crop-advice` reuses embeddings: a chunk
whose embedded text is unchanged keeps its vector, so a second run makes no
embedding calls at all. `seed:knowledge` re-embeds all 48 disease rows on every
run, so repeating `db:setup` costs 48 calls even when nothing changed. That is
worth knowing before running it against a project with a small Gemini quota.

Skip this and the app starts fine, but two features answer `503`:
`POST /api/crops/recommend` (crop advice) and diagnosis, which needs the disease
knowledge base. The server warns at boot when either corpus is empty, naming the
command — if you see that warning in the logs, this is the section it points at.

## Review comments

Every comment gets one of two replies:

- what you changed to address it, or
- why it does not apply here.

Then resolve the thread. A PR with open threads is not ready to merge.

### Which reviewer owns what

Four checks gate a pull request to `main`. Which of them runs on a given PR —
and on which branches — is set by `.github/workflows/ci.yml`, the repository's
code scanning settings, and `.coderabbit.yaml`; read those rather than assuming
from this table. What the table records is the division of labour, so they
overlap as little
as possible — when two of them raise the same thing, answer it once and link the
other thread to the answer.

| Check | Owns | Deliberately ignores |
|---|---|---|
| `CI` | typecheck and the test suite against Postgres | anything a test cannot express |
| `CodeQL` | injection, authorization, SSRF, path handling, workflow permissions | style, naming, design taste |
| `CodeRabbit` | error paths, API contract, missing tests, migrations | formatting the linter owns, lockfile diffs |
| Devin | security reasoning and architecture — why a control is in the wrong place | line-level nits |

`CodeQL` has finished `neutral` on every Dependabot pull request in this
repository — the check reports `3 configurations not found` and no analysis
runs. Treat that as expected for a Dependabot branch and review the dependency
diff by hand. Do not assume it is universal: a `neutral` on a human's pull
request means the analysis did not run, and that is worth investigating rather
than waving through.

### Owner-authored pull requests

GitHub does not allow approving your own pull request, and the ruleset requires
an approval plus a code-owner review. The owner's own PRs therefore merge with
the owner bypass, **after** CI, CodeQL and both review bots are green and every
thread is resolved. The bypass skips the approval step, not the checks.

## Secrets

Never commit `.env`, API keys, tokens or service-account files. If you need a new variable, name it in the PR — never paste its value there, because everyone who can read the PR can read the value. The owner provisions the real value in the deployment environment.
