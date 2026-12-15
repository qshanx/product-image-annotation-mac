#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
pr=${1:?PR number}
sha=${2:?verified head SHA}
[[ $pr =~ ^[0-9]+$ && $sha =~ ^[0-9a-f]{40}$ ]]
repo=qshanx/product-image-annotation-mac
base=$(gh api repos/$repo/commits/candidate --jq .sha)
test "$(gh pr view "$pr" --repo "$repo" --json baseRefName,headRefOid,state --jq '[.baseRefName,.headRefOid,.state]|join(" ")')" = "candidate $sha OPEN"
gh api --paginate "repos/$repo/issues/$pr/comments" --jq '.[] | select(.author_association=="OWNER" or .author_association=="MEMBER" or .author_association=="COLLABORATOR") | .body | split("\n")[0]' |
 grep -E "^(PASS|PASS[+]NOTES|FAIL) $base $sha$" | tail -1 | grep -E '^PASS([+]NOTES)? '
gh api -X POST "repos/$repo/statuses/$sha" -f state=success -f context=shipping/verified -f description="Independent acceptance for PR #$pr" -f target_url="https://github.com/$repo/pull/$pr" >/dev/null
gh pr merge "$pr" --repo "$repo" --squash --match-head-commit "$sha"
merged=$(gh pr view "$pr" --repo "$repo" --json state,mergeCommit --jq 'select(.state=="MERGED")|.mergeCommit.oid')
test -n "$merged"
for i in {1..30}; do
 run=$(gh run list --repo "$repo" --commit "$merged" --branch candidate --json databaseId --jq '.[0].databaseId // empty')
 if [ -n "$run" ]; then
  gh run watch "$run" --repo "$repo" --exit-status
  git fetch origin --tags
  test "$(git rev-parse origin/main)" = "$merged"
  tag=$(git tag --points-at "$merged" -l 'v*')
  test -n "$tag"
  gh release view "$tag" --repo "$repo" --json url,isDraft,isPrerelease --jq 'select(.isDraft==false and .isPrerelease==false)|.url' | grep '^https://'
  exit 0
 fi
 sleep 3
done
exit 1
