# Install local Git hooks for this repository via the shared Node installer.
# Usage: powershell -ExecutionPolicy Bypass -File scripts/install-hooks.ps1 [--force] [repository-path]
$ErrorActionPreference = "Stop"

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
& node (Join-Path $scriptDir "install-hooks.cjs") @args
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}
