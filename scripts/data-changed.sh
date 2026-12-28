#!/usr/bin/env bash
# Did the freshly built data/ really change compared with HEAD? Prints true or false.
# CCP's build number and the bundle hash (folder name, `version`, `builtAt`) move even when every
# bundled file is byte-identical: that is not a dataset change and must not cut a release.
# Anything else in data/ (bundled files, license, a new file) counts. Stages data/ (git add).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
version() { node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version'; }
old="$(git show HEAD:data/manifest.json | version)"
new="$(version < data/manifest.json)"
git add -A data
# Same tree id = same file names and bytes, whatever the folder is called.
old_tree="$(git rev-parse "HEAD:data/v$old")"
new_tree="$(git write-tree --prefix="data/v$new/")"
rest="$(git diff --cached --name-only --no-renames HEAD -- data ":!data/v$old" ":!data/v$new" ':!data/.build' ':!data/manifest.json')"
if [ "$old_tree" = "$new_tree" ] && [ -z "$rest" ]; then echo false; else echo true; fi
