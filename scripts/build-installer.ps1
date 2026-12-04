param([string] $SourceVenv = "")

$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Split-Path -Parent $PSScriptRoot)).Path
$Desktop = Join-Path $Root "apps\desktop"
$IconScript = Join-Path $Root "scripts\create-app-icon.ps1"

if (-not (Test-Path (Join-Path $Desktop "resources\icon.ico"))) {
    & $IconScript
}

Write-Host "Preparing self-contained runtime and backend scripts..."
if (-not $SourceVenv) {
    $SourceVenv = if (Test-Path -LiteralPath (Join-Path $Root '.venv-release/Scripts/python.exe')) { '.venv-release' } else { '.venv' }
}
& (Join-Path $Root "scripts\bundle-python-runtime.ps1") -SourceVenv $SourceVenv
$BuildPython = Join-Path (Join-Path $Root $SourceVenv) 'Scripts/python.exe'
$LtxRuntime = Join-Path $Desktop 'resources/ltx-runtime'
if (Test-Path -LiteralPath $LtxRuntime) {
    Remove-Item -LiteralPath $LtxRuntime -Recurse -Force
}
if ($env:FERN_PACKAGE_LTX_RUNTIME -eq '1') {
    & $BuildPython (Join-Path $Root 'scripts/build-ltx-runtime.py') $LtxRuntime
    if ($LASTEXITCODE -ne 0) { throw 'LTX audio runtime build failed.' }
}
& $BuildPython (Join-Path $Root 'scripts/audit-release-resources.py') --stage
if ($LASTEXITCODE -ne 0) { throw 'Release backend payload verification failed.' }
$RuntimeZip = Join-Path $Desktop "resources\runtime-release.zip"
& $BuildPython (Join-Path $Root 'scripts/create-runtime-archive.py') (Join-Path $Desktop 'resources/runtime-release') $RuntimeZip
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $RuntimeZip)) {
    throw "Failed to create the bundled runtime ZIP."
}

Write-Host "Building one-click installer..."
Write-Host "  Python and OpenVINO are bundled. Models download from their workspace or Library; the NVIDIA plugin is bundled when installed in the build environment."

Push-Location $Desktop
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Remove-Item Env:CI -ErrorAction SilentlyContinue
$NpmCommand = if (Get-Command npm.cmd -ErrorAction SilentlyContinue) { "npm.cmd" } else { "npm" }
& $NpmCommand run package
if ($LASTEXITCODE -ne 0) {
    throw "Installer packaging failed (npm exit $LASTEXITCODE)."
}
Pop-Location

if ($env:FERN_PACKAGE_LTX_RUNTIME -eq '1') {
    $PackagedRuntime = Join-Path $Desktop 'release/win-unpacked/resources/ltx-runtime'
    $Files = Get-Content -LiteralPath (Join-Path $LtxRuntime 'files.json') -Raw | ConvertFrom-Json
    foreach ($File in ($Files.PSObject.Properties.Name + @('files.json'))) {
        $Expected = (Get-FileHash -LiteralPath (Join-Path $LtxRuntime $File)).Hash
        $Packaged = (Get-FileHash -LiteralPath (Join-Path $PackagedRuntime $File)).Hash
        if ($Expected -ne $Packaged) { throw "Packaged LTX runtime file differs from the build: $File" }
    }
}

$Installer = Get-ChildItem -Path (Join-Path $Desktop "release") -Filter "*Setup*.exe" |
    Sort-Object LastWriteTime -Descending |
    Select-Object -First 1

if (-not $Installer) {
    throw "Installer was not produced. Check apps\desktop\release"
}

$sizeMb = [math]::Round($Installer.Length / 1MB, 1)
Write-Host ""
Write-Host "Installer ready (${sizeMb} MB):"
Write-Host "  $($Installer.FullName)"
Write-Host ""
Write-Host "Double-click to install. No Python, Git, terminal, or project checkout is required."

