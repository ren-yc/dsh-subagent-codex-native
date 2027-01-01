# Install local Git hooks for this repository.
# Usage: powershell -ExecutionPolicy Bypass -File scripts/install-hooks.ps1
$ErrorActionPreference = "Stop"

$root = git rev-parse --show-toplevel
if (-not $root) {
    Write-Error "not inside a git repository"
    exit 1
}
$hookDir = git rev-parse --git-path hooks
if (-not [System.IO.Path]::IsPathRooted($hookDir)) {
    $hookDir = Join-Path $root $hookDir
}
New-Item -ItemType Directory -Force -Path $hookDir | Out-Null

$preCommit = @'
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
'@

$commitMsg = @'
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
'@

function Write-Hook([string]$name, [string]$body) {
    $path = Join-Path $hookDir $name
    $body = $body -replace "`r`n", "`n"
    [System.IO.File]::WriteAllText($path, $body, (New-Object System.Text.UTF8Encoding $false))
    Write-Host "Installed $name hook: $path"
}

Write-Hook "pre-commit" $preCommit
Write-Hook "commit-msg" $commitMsg
