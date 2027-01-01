#!/bin/sh
# Install local Git hooks for this repository via the shared Node installer.
# Usage: bash scripts/install-hooks.sh
set -eu
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec node "$script_dir/install-hooks.cjs" "$@"
