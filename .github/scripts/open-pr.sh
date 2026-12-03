#!/usr/bin/env bash
# Commit changes under miners/ to a bot branch and open (or refresh) one PR for it.
# Usage: open-pr.sh <branch> <title> <body-file>
set -euo pipefail
branch=$1 title=$2 body=$3
if git diff --quiet -- miners/ && [ -z "$(git ls-files --others --exclude-standard miners/)" ]; then
  echo "no changes for $branch"; exit 0
fi
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
# Build on the latest main: a branch that differs from main in workflow files is treated as a
# workflow edit, which GITHUB_TOKEN may not push. Changes under miners/ carry over.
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
