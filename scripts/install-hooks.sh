#!/bin/sh
# Install local Git hooks for this repository.
# Usage: bash scripts/install-hooks.sh
set -eu
root=$(git rev-parse --show-toplevel)
cd "$root"
hook_dir=$(git rev-parse --git-path hooks)
mkdir -p "$hook_dir"

cat > "$hook_dir/pre-commit" <<'HOOK'
#!/bin/sh
# Repository pre-commit gate: forbidden references and whitespace.
set -u
root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "pre-commit: not inside a git worktree" >&2; exit 1; }
cd "$root" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "pre-commit: node not found; commit blocked" >&2
  exit 1
fi
status=0
node scripts/forbidden-refs.cjs || status=1
git diff --check || status=1
git diff --cached --check || status=1
exit $status
HOOK

cat > "$hook_dir/commit-msg" <<'HOOK'
#!/bin/sh
# Repository commit-msg gate: forbidden references in the commit message.
set -u
root=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "commit-msg: not inside a git worktree" >&2; exit 1; }
cd "$root" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "commit-msg: node not found; commit blocked" >&2
  exit 1
fi
exec node scripts/forbidden-refs.cjs --message-file "$1"
HOOK

chmod +x "$hook_dir/pre-commit" "$hook_dir/commit-msg"
echo "Installed pre-commit and commit-msg hooks in $hook_dir"
