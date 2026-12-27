#!/bin/bash
# Runs the tests that haven't passed on this commit yet, and records how they
# end: `pnpm test:recorded` in a workspace, and `tests` on a pull request.
# main and ships never come here; they run `ci:test`, which is every test.
#
# Commit first. With uncommitted files, or without a login for Déjà vu, every
# test runs and nothing is recorded.
set -euo pipefail

suite=(node --no-warnings --test "src/**/*.test.ts") # The same as in dejavu.json.

if [ -n "${GITHUB_ACTIONS:-}" ] && [ "${GITHUB_EVENT_NAME:-}" != pull_request ]; then
  echo "testsThroughDejavu: on GitHub this is only for pull requests. Everything else runs every test, with ci:test." >&2
  exit 1
fi

# The logins stay out of the environment, so installing, migrating and seeding
# never see them. scripts/dejavu keeps them from the tests.
logins=()
for name in DEJAVU_TOKEN ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN; do
  if [ -n "${!name:-}" ]; then
    logins+=("$name")
    export -n "${name?}"
  fi
done
ask_dejavu() (
  for name in "${logins[@]}"; do export "${name?}"; done
  exec scripts/dejavu "$@"
)

# Exits here, before anything is installed, if a test already failed on this commit.
answer=$(ask_dejavu check --suites tests) || { echo "Déjà vu: a test already failed on this commit." >&2; exit 1; }
if [ "$answer" = passed ]; then
  echo "Déjà vu: every test already passed on this commit."
  exit 0
fi

# In a workspace, always a new database. The shared dev database may not have this
# commit's migrations, so a pass against it would say little about this commit.
if [ -z "${GITHUB_ACTIONS:-}" ]; then
  postgres=(docker compose -p "emails-tests-$$" -f src/dejavu/throwawayPostgres.compose.yml)
  trap '"${postgres[@]}" down --volumes' EXIT
  "${postgres[@]}" up --detach --wait
  published=$("${postgres[@]}" port throwaway-postgres 5432)
  export MIGRATIONS_DATABASE_URL="postgresql://postgres:made-up@${TESTCONTAINERS_HOST_OVERRIDE:-localhost}:${published##*:}/postgres"
  export SEED_ALLOW_UNKNOWN_HOST=1
fi

corepack pnpm install --frozen-lockfile
corepack pnpm db:migrate
corepack pnpm db:seed
ask_dejavu run --suite tests -- "${suite[@]}"
