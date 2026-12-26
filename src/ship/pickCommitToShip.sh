#!/usr/bin/env bash
# Decides what a run of ship.yml ships: the commit main had when the run was
# started, or nothing. See "Shipping" in AGENTS.md.
set -euo pipefail

# Planned runs are 6 hours apart. The slack is for one that started late.
min_hours_between_planned_ships=5

say() { printf '%s\n' "$*" | tee -a "$GITHUB_STEP_SUMMARY"; }
die() {
  say "**Nothing shipped:** $*"
  exit 1
}

commit="$GITHUB_SHA"

[ "$GITHUB_REF" = refs/heads/main ] || die "ships go only from main, not from $GITHUB_REF."
if [ -z "$SHIP_REASON" ]; then
  say "Planned run."
elif [[ "$SHIP_REASON" =~ [^[:space:]] ]]; then
  say "**Urgent:** $SHIP_REASON"
else
  die "the reason is blank."
fi
say ""

live="$(git rev-parse --verify --quiet refs/remotes/origin/live)" || die "there is no live branch."
git merge-base --is-ancestor "$live" refs/remotes/origin/main || die "live is at a commit that is not on main."
if git merge-base --is-ancestor "$commit" "$live"; then
  say "Nothing to ship: live already has $(git log -1 --format='%h %s' "$commit")"
  exit 0
fi

if [ -z "$SHIP_REASON" ]; then
  # "planned 2026-12-27T03:33:00Z", as ship.yml records it on the commit. Empty
  # when live was last moved by hand.
  last_ship="$(gh api "repos/$GITHUB_REPOSITORY/commits/$live/statuses" \
    --jq '[.[] | select(.context == "ship")][0] // empty | "\(.description) \(.created_at)"')"
  case "$last_ship" in
    "" | "urgent "*) ;;
    "planned "*)
      shipped_at="$(date -d "${last_ship#planned }" +%s)"
      if [ $(($(date +%s) - shipped_at)) -lt $((min_hours_between_planned_ships * 3600)) ]; then
        say "Nothing shipped: the last planned ship was at ${last_ship#planned }, less than $min_hours_between_planned_ships hours ago. This goes with the next one."
        exit 0
      fi
      ;;
    *) die "can't read the last ship's record: $last_ship" ;;
  esac
fi

say "Shipping $(git rev-list --count "$live..$commit") commits:"
say ""
git log --format='- %h %s' "$live..$commit" | tee -a "$GITHUB_STEP_SUMMARY"

migrations="$(git diff --name-only --diff-filter=A "$live" "$commit" -- 'src/database/migrations/*.sql')"
if [ -n "$migrations" ]; then
  say ""
  say "**Migrations.** They run on production while the old Worker still serves, so none may drop or rename what live still uses:"
  say ""
  while read -r migration; do say "- $migration"; done <<<"$migrations"
fi

echo "commit=$commit" >>"$GITHUB_OUTPUT"
