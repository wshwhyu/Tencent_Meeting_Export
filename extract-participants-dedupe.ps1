$ErrorActionPreference = "Stop"

$scriptName = -join ([int[]]@(
  0x63D0, 0x53D6, 0x53C2, 0x4E0E, 0x4EBA, 0x5458,
  0x002D, 0x53BB, 0x91CD, 0x002E, 0x0070, 0x0073, 0x0031
) | ForEach-Object { [char]$_ })

$scriptPath = Join-Path $PSScriptRoot $scriptName
if (-not (Test-Path -LiteralPath $scriptPath)) {
  throw "Extractor script was not found: $scriptPath"
}

& $scriptPath @args
exit $LASTEXITCODE
