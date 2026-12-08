#!/usr/bin/env bash
# Publishes build/web, page and image, to the gh-pages branch. Run it after
# scripts/build-web.sh when the emulator or the system image has changed; a
# change to web/ alone is published by .github/workflows/pages.yml.
#
# gh-pages keeps a single commit, so that old images do not pile up.
set -euo pipefail
cd "$(dirname "$0")/.."
repo=$PWD
remote=$(git remote get-url origin)
[[ -f build/web/image/qemu-system-aarch64.wasm ]] || { echo "Run scripts/build-web.sh first." >&2; exit 1; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R build/web/. "$work/"
# The page comes from the checkout, as in the workflow.
cp -R web/. "$work/"
cp LICENSE "$work/LICENSE.txt"
touch "$work/.nojekyll"
find "$work/image" -type f ! -name 'effectos.data' ! -name 'load.js' ! -name 'out.js' ! -name 'qemu-system-aarch64.*' -delete

cd "$work"
git init -q -b gh-pages
git add -A
git commit -q -m "deploy: EffectOS web demo from $(git -C "$repo" rev-parse --short HEAD)"
git push --force "$remote" gh-pages
