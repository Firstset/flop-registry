#!/usr/bin/env bash
# Commit changes under miners/ to a bot branch and open (or refresh) one PR for it.
# Usage: open-pr.sh <branch> <title> <body-file>
# Env: GH_TOKEN (the GitHub App token from daily.yml), BOT_SLUG (the App's slug, for the commit author).
set -euo pipefail
branch=$1 title=$2 body=$3
if git diff --quiet -- miners/ && [ -z "$(git ls-files --others --exclude-standard miners/)" ]; then
  echo "no changes for $branch"; exit 0
fi
bot="${BOT_SLUG:?BOT_SLUG is required}[bot]"
git config user.name "$bot"
git config user.email "$(gh api "users/$bot" -q .id)+$bot@users.noreply.github.com"
# Push with the App token (checkout keeps no credentials), so the push and the PR start check-pr.
git remote set-url origin "https://x-access-token:${GH_TOKEN}@github.com/${GITHUB_REPOSITORY}.git"
# Build on the latest main: a branch that differs from main in workflow files is treated as a
# workflow edit, which the App (no Workflows permission) may not push. Changes under miners/ carry over.
git fetch -q origin main
git checkout -q -B "$branch" origin/main
git add -A miners/
git commit -q -m "$title"
git push -q -f origin "$branch"
if gh pr view "$branch" --json state -q .state 2>/dev/null | grep -qx OPEN; then
  gh pr edit "$branch" --title "$title" --body-file "$body"
else
  gh pr create --head "$branch" --title "$title" --body-file "$body"
fi
