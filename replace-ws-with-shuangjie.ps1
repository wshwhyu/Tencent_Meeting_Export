$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ExportsDir = Join-Path $Root "exports"
$BackupDir = Join-Path $Root ("backup-before-ws-replace-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
$SearchText = "ws"
$ReplacementText = -join ([int[]]@(0x723D, 0x59D0) | ForEach-Object { [char]$_ })

if (-not (Test-Path -LiteralPath $ExportsDir)) {
  throw "Exports directory was not found: $ExportsDir"
}

Add-Type -AssemblyName System.IO.Compression.FileSystem

function Get-DocumentXml {
  param([string]$FilePath)

  $zip = [System.IO.Compression.ZipFile]::OpenRead($FilePath)
  try {
    $entry = $zip.GetEntry("word/document.xml")
    if ($null -eq $entry) { return $null }
    $stream = $entry.Open()
    try {
      $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
      try {
        return $reader.ReadToEnd()
      } finally {
        $reader.Dispose()
      }
    } finally {
      $stream.Dispose()
    }
  } finally {
    $zip.Dispose()
  }
}

function Count-TextNodeHits {
  param([string]$XmlText)

  $count = 0
  foreach ($match in [regex]::Matches($XmlText, "(?s)<w:t([^>]*)>(.*?)</w:t>")) {
    $count += [regex]::Matches($match.Groups[2].Value, [regex]::Escape($SearchText)).Count
  }
  return $count
}

function Replace-TextNodeHits {
  param([string]$XmlText)

  return [regex]::Replace($XmlText, "(?s)<w:t([^>]*)>(.*?)</w:t>", {
    param($match)
    $attrs = $match.Groups[1].Value
    $text = $match.Groups[2].Value
    $newText = $text.Replace($SearchText, $ReplacementText)
    return "<w:t$attrs>$newText</w:t>"
  })
}

function Update-DocumentXml {
  param(
    [string]$FilePath,
    [string]$XmlText
  )

  $zip = [System.IO.Compression.ZipFile]::Open($FilePath, [System.IO.Compression.ZipArchiveMode]::Update)
  try {
    $entry = $zip.GetEntry("word/document.xml")
    if ($null -eq $entry) { throw "word/document.xml was not found" }
    $entry.Delete()
    $newEntry = $zip.CreateEntry("word/document.xml", [System.IO.Compression.CompressionLevel]::Optimal)
    $stream = $newEntry.Open()
    try {
      $writer = New-Object System.IO.StreamWriter($stream, (New-Object System.Text.UTF8Encoding($false)))
      try {
        $writer.Write($XmlText)
      } finally {
        $writer.Dispose()
      }
    } finally {
      $stream.Dispose()
    }
  } finally {
    $zip.Dispose()
  }
}

$files = Get-ChildItem -LiteralPath $ExportsDir -Filter "*.docx" -File | Sort-Object Name
if (-not $files.Count) {
  throw "No .docx files were found in: $ExportsDir"
}

$planned = @()
$totalHits = 0
foreach ($file in $files) {
  $xml = Get-DocumentXml $file.FullName
  if ($null -eq $xml) { continue }
  $hits = Count-TextNodeHits $xml
  if ($hits -gt 0) {
    $planned += [pscustomobject]@{
      File = $file
      Hits = $hits
    }
    $totalHits += $hits
  }
}

Write-Host ("Files scanned: {0}" -f $files.Count)
Write-Host ("Files with hits: {0}" -f $planned.Count)
Write-Host ("Total text-node hits: {0}" -f $totalHits)

if (-not $planned.Count) {
  Write-Host "Nothing to replace."
  exit 0
}

New-Item -ItemType Directory -Path $BackupDir -Force | Out-Null

$changedFiles = 0
foreach ($item in $planned) {
  $source = $item.File.FullName
  $backup = Join-Path $BackupDir $item.File.Name
  Copy-Item -LiteralPath $source -Destination $backup -Force

  $xml = Get-DocumentXml $source
  $newXml = Replace-TextNodeHits $xml
  Update-DocumentXml $source $newXml
  $changedFiles += 1
  Write-Host ("Updated: {0} ({1} hits)" -f $item.File.Name, $item.Hits)
}

Write-Host ""
Write-Host ("Done. Changed files: {0}" -f $changedFiles)
Write-Host ("Backup directory: {0}" -f $BackupDir)
