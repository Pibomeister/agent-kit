#!/bin/sh
# Refuses a built bundle whose content differs from origin/published without a version bump,
# a package.json version that disagrees with the catalog version the bundle carries, and any
# failure to read origin/published. Only an absent published branch counts as a first publish.
# On success refs/remotes/origin/published is current, or deleted when there is no branch.
# With --require-release-tag (the publication path, not pull-request CI) it also refuses, when
# the bundle would be published (a first publish or changed content), a release tag v<version>
# that is missing or points at a commit other than HEAD, the merged commit being published; the
# tag is read locally first, then on origin. An unchanged bundle publishes nothing and needs no tag.
# With --create-release-tag (the run after a push to main) it applies the same checks, except that a missing
# tag is created at HEAD and pushed to origin, once HEAD is confirmed on origin/main. A tag that
# already exists at another commit still refuses, and a failed tag push refuses.
# Usage, from the repository root:
#   tools/publish/version-gate.sh <built-dist> [--require-release-tag | --create-release-tag]
set -eu
current="$1"
require_release_tag=0
create_release_tag=0
if [ "${2:-}" = "--require-release-tag" ]; then
  require_release_tag=1
elif [ "${2:-}" = "--create-release-tag" ]; then
  require_release_tag=1
  create_release_tag=1
elif [ -n "${2:-}" ]; then
  echo "refused: unknown argument $2; expected --require-release-tag or --create-release-tag" >&2
  exit 1
fi
manifest=claude-code/.claude-plugin/plugin.json
version() { node -p "JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')).version" "$1"; }
version_greater() {
  node - "$1" "$2" <<'JS'
const pattern = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const current = pattern.exec(process.argv[2]);
const previous = pattern.exec(process.argv[3]);
if (!current || !previous) process.exit(1);
for (let i = 1; i <= 3; i++) {
  const a = BigInt(current[i]);
  const b = BigInt(previous[i]);
  if (a !== b) process.exit(a > b ? 0 : 1);
}
const a = current[4]?.split(".");
const b = previous[4]?.split(".");
if (!a && b) process.exit(0);
if (a && !b) process.exit(1);
if (!a || !b) process.exit(1);
for (let i = 0; i < Math.max(a.length, b.length); i++) {
  if (a[i] === undefined || b[i] === undefined) process.exit(a.length > b.length ? 0 : 1);
  if (a[i] === b[i]) continue;
  const an = /^(0|[1-9]\d*)$/.test(a[i]);
  const bn = /^(0|[1-9]\d*)$/.test(b[i]);
  if (an && bn) process.exit(BigInt(a[i]) > BigInt(b[i]) ? 0 : 1);
  if (an !== bn) process.exit(an ? 1 : 0);
  process.exit(a[i] > b[i] ? 0 : 1);
}
process.exit(1);
JS
}
current_version="$(node - "$current/$manifest" package.json <<'JS'
const fs = require("fs");
const { inspect } = require("util");
const read = path => JSON.parse(fs.readFileSync(path, "utf8")).version;
const printed = value => typeof value === "string" ? value : inspect(value);
const current = read(process.argv[2]);
const packaged = read(process.argv[3]);
const currentVersion = printed(current);
const packagedVersion = printed(packaged);
if (currentVersion !== packagedVersion) {
  console.error(`catalog.yaml version ${currentVersion} and package.json version ${packagedVersion} differ`);
  process.exit(1);
}
console.log(currentVersion);
JS
)"
create_release_tag_at_head() {
  if ! git fetch -q origin +refs/heads/main:refs/remotes/origin/main; then
    echo "refused: cannot read origin/main, so release tag $release_tag is not created" >&2
    exit 1
  fi
  if ! git merge-base --is-ancestor "$merged_commit" refs/remotes/origin/main; then
    echo "refused: the merged commit $merged_commit is not on main, so release tag $release_tag is not created" >&2
    exit 1
  fi
  if ! git tag "$release_tag" "$merged_commit"; then
    echo "refused: cannot create release tag $release_tag at the merged commit $merged_commit" >&2
    exit 1
  fi
  if ! git push -q origin "refs/tags/$release_tag:refs/tags/$release_tag"; then
    git tag -d "$release_tag" >/dev/null 2>&1 || true
    echo "refused: cannot push release tag $release_tag to origin" >&2
    exit 1
  fi
  echo "Created release tag $release_tag at the merged commit $merged_commit"
}
require_release_tag_at_head() {
  [ "$require_release_tag" -eq 1 ] || return 0
  release_tag="v$current_version"
  merged_commit="$(git rev-parse HEAD 2>/dev/null || true)"
  if [ -z "$merged_commit" ]; then
    echo "refused: cannot read HEAD, so the merged commit the release tag must match is unknown" >&2
    exit 1
  fi
  tagged_commit="$(git rev-parse -q --verify "refs/tags/$release_tag^{commit}" 2>/dev/null || true)"
  if [ -z "$tagged_commit" ]; then
    remote_tags="$(git ls-remote origin "refs/tags/$release_tag" "refs/tags/$release_tag^{}" 2>/dev/null || true)"
    tagged_commit="$(printf '%s\n' "$remote_tags" | awk '$2 ~ /\^\{\}$/ { print $1; exit }')"
    if [ -z "$tagged_commit" ]; then
      tagged_commit="$(printf '%s\n' "$remote_tags" | awk 'NF { print $1; exit }')"
    fi
  fi
  if [ -z "$tagged_commit" ] && [ "$create_release_tag" -eq 1 ]; then
    create_release_tag_at_head
    return 0
  fi
  if [ -z "$tagged_commit" ]; then
    echo "refused: release tag $release_tag is missing; create it at the merged commit $merged_commit before publishing" >&2
    exit 1
  fi
  if [ "$tagged_commit" != "$merged_commit" ]; then
    echo "refused: release tag $release_tag points at $tagged_commit, not the merged commit $merged_commit" >&2
    exit 1
  fi
}
found=0
git ls-remote --exit-code --heads origin published >/dev/null || found=$?
if [ "$found" -eq 2 ]; then
  git update-ref -d refs/remotes/origin/published
  require_release_tag_at_head
  echo "No published branch yet: first publish"
  exit 0
fi
if [ "$found" -ne 0 ] || ! git fetch -q origin +refs/heads/published:refs/remotes/origin/published; then
  echo "refused: cannot read origin/published" >&2
  exit 1
fi
previous="$(mktemp -d)"
trap 'rm -rf "$previous"' EXIT
git archive -o "$previous/published.tar" refs/remotes/origin/published dist
tar -x -f "$previous/published.tar" -C "$previous"
previous_version="$(version "$previous/dist/$manifest")" || {
  echo "refused: published plugin manifest is unreadable" >&2
  exit 1
}
diff_rc=0
diff -r -q "$previous/dist" "$current" >/dev/null || diff_rc=$?
if [ "$diff_rc" -gt 1 ]; then
  echo "refused: cannot compare the published bundle" >&2
  exit 1
fi
if [ "$diff_rc" -eq 1 ] && ! version_greater "$current_version" "$previous_version"; then
  echo "Bundle changed without a catalog.yaml and package.json version bump" >&2
  exit 1
fi
if [ "$diff_rc" -eq 1 ]; then
  require_release_tag_at_head
fi
