param(
  [string]$Participant = "",
  [string]$InputDir = "exports",
  [switch]$Contains
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function New-StringFromCodePoints {
  param([int[]]$CodePoints)
  return -join ($CodePoints | ForEach-Object { [char]$_ })
}

$DefaultParticipant = New-StringFromCodePoints @(0x723D,0x59D0)
$OutputPrefix = New-StringFromCodePoints @(0x7B5B,0x9009,0x6307,0x5B9A,0x53C2,0x4F1A,0x4EBA,0x002D)
$OutputSuffix = New-StringFromCodePoints @(0x7684,0x6240,0x6709,0x4F1A,0x8BAE,0x8BB0,0x5F55)
$ReportFileName = New-StringFromCodePoints @(0x7B5B,0x9009,0x7ED3,0x679C,0x62A5,0x544A,0x002E,0x0074,0x0078,0x0074)

if ([string]::IsNullOrWhiteSpace($Participant)) {
  $inputText = Read-Host "Participant name, press Enter for default"
  if ([string]::IsNullOrWhiteSpace($inputText)) {
    $Participant = $DefaultParticipant
  } else {
    $Participant = $inputText.Trim()
  }
}

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ResolvedInputDir = if ([System.IO.Path]::IsPathRooted($InputDir)) {
  $InputDir
} else {
  Join-Path $Root $InputDir
}

if (-not (Test-Path -LiteralPath $ResolvedInputDir)) {
  throw "Input directory was not found: $ResolvedInputDir"
}

Add-Type -AssemblyName System.IO.Compression.FileSystem

function Decode-XmlText {
  param([string]$Text)
  return [System.Net.WebUtility]::HtmlDecode($Text)
}

function Read-DocxText {
  param([string]$FilePath)

  $zip = [System.IO.Compression.ZipFile]::OpenRead($FilePath)
  try {
    $entry = $zip.GetEntry("word/document.xml")
    if ($null -eq $entry) {
      return ""
    }

    $stream = $entry.Open()
    try {
      $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
      try {
        $xml = $reader.ReadToEnd()
      } finally {
        $reader.Dispose()
      }
    } finally {
      $stream.Dispose()
    }

    $paragraphs = New-Object System.Collections.Generic.List[string]
    foreach ($paragraphMatch in [regex]::Matches($xml, "(?s)<w:p\b.*?</w:p>")) {
      $parts = New-Object System.Collections.Generic.List[string]
      foreach ($textMatch in [regex]::Matches($paragraphMatch.Value, "(?s)<w:t[^>]*>(.*?)</w:t>")) {
        $parts.Add((Decode-XmlText $textMatch.Groups[1].Value))
      }

      $line = ($parts -join "")
      if (-not [string]::IsNullOrWhiteSpace($line)) {
        $paragraphs.Add($line.Trim())
      }
    }

    return ($paragraphs -join "`n")
  } finally {
    $zip.Dispose()
  }
}

function Read-TranscriptText {
  param([string]$FilePath)

  $extension = [System.IO.Path]::GetExtension($FilePath).ToLowerInvariant()
  if ($extension -eq ".docx") {
    return Read-DocxText $FilePath
  }
  if ($extension -eq ".txt") {
    return [System.IO.File]::ReadAllText($FilePath, [System.Text.Encoding]::UTF8)
  }
  return ""
}

function Normalize-NameKey {
  param([string]$Name)
  return ($Name -replace "\s+", "").Trim().ToLowerInvariant()
}

function Clean-SpeakerName {
  param([string]$Name)
  $clean = ($Name -replace "[\uFEFF\u200B\u200C\u200D]", "")
  $clean = ($clean -replace "\s+", " ").Trim()
  $clean = ($clean -replace "\s*\u5171\u4EAB\u97F3\u9891$", "")
  $clean = ($clean -replace "\s*\u5C4F\u5E55\u5171\u4EAB$", "")
  $clean = ($clean -replace "^[\s:\uFF1A,\uFF0C\.\u3002\u3001\-_]+", "")
  $clean = ($clean -replace "[\s:\uFF1A,\uFF0C\.\u3002\u3001\-_]+$", "")
  return $clean
}

function Test-LikelySpeakerName {
  param([string]$Name)
  if ([string]::IsNullOrWhiteSpace($Name)) { return $false }
  if ($Name.Length -gt 60) { return $false }
  if ($Name -match "\d{3}\s*\d{3}\s*\d{3}") { return $false }
  if ($Name -match "^[0-9+\-\s\(\)\uFF08\uFF09]{5,}$") { return $false }
  if ($Name -match "^\u5C0F\u7A0B\u5E8F\u7AEF$") { return $false }
  if ($Name -match "^\u4F1A\u8BAE\u7528\u6237\d+$") { return $false }
  if ($Name -match "^\d+$") { return $false }
  return $true
}

function Extract-SpeakerNames {
  param([string]$Text)

  $names = New-Object System.Collections.Generic.List[string]
  $seen = @{}
  $pattern = "(?m)^\s*([^\r\n]{1,60}?)\s*[\uFF08(]\d{1,2}:\d{2}(?::\d{2})?[\uFF09)]\s*[:\uFF1A]"

  foreach ($match in [regex]::Matches($Text, $pattern)) {
    $name = Clean-SpeakerName $match.Groups[1].Value
    if (Test-LikelySpeakerName $name) {
      $key = Normalize-NameKey $name
      if (-not $seen.ContainsKey($key)) {
        $seen[$key] = $true
        $names.Add($name)
      }
    }
  }

  return $names
}

function Sanitize-PathPart {
  param([string]$Text)
  $clean = ($Text -replace '[\\/:*?"<>|]', "_")
  $clean = ($clean -replace "\s+", " ").Trim()
  if ([string]::IsNullOrWhiteSpace($clean)) {
    return "unknown"
  }
  return $clean
}

function Test-ParticipantMatch {
  param(
    [System.Collections.Generic.List[string]]$Names,
    [string]$Target,
    [bool]$UseContains
  )

  $targetKey = Normalize-NameKey $Target
  foreach ($name in $Names) {
    $nameKey = Normalize-NameKey $name
    if ($nameKey -eq $targetKey) {
      return $true
    }
    if ($UseContains -and $nameKey.Contains($targetKey)) {
      return $true
    }
  }
  return $false
}

$safeParticipant = Sanitize-PathPart $Participant
$OutputDir = Join-Path $Root ($OutputPrefix + $safeParticipant + $OutputSuffix)
New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null

Get-ChildItem -LiteralPath $OutputDir -File | Remove-Item -Force

$files = Get-ChildItem -LiteralPath $ResolvedInputDir -File |
  Where-Object { $_.Extension -in @(".docx", ".txt") } |
  Sort-Object Name

if (-not $files.Count) {
  throw "No .docx or .txt files were found in: $ResolvedInputDir"
}

$matched = New-Object System.Collections.Generic.List[string]
$failed = New-Object System.Collections.Generic.List[string]
$processed = 0

Write-Host ("Target participant: {0}" -f $Participant)
Write-Host ("Input directory: {0}" -f $ResolvedInputDir)
Write-Host ("Output directory: {0}" -f $OutputDir)
Write-Host ""

foreach ($file in $files) {
  $processed += 1
  try {
    $text = Read-TranscriptText $file.FullName
    $names = Extract-SpeakerNames $text
    if (Test-ParticipantMatch $names $Participant ([bool]$Contains)) {
      Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $OutputDir $file.Name) -Force
      $matched.Add($file.Name)
      Write-Host ("[{0}/{1}] MATCH: {2}" -f $processed, $files.Count, $file.Name)
    } else {
      Write-Host ("[{0}/{1}] skip : {2}" -f $processed, $files.Count, $file.Name)
    }
  } catch {
    $failed.Add(("{0}: {1}" -f $file.Name, $_.Exception.Message))
    Write-Host ("[{0}/{1}] FAIL : {2}" -f $processed, $files.Count, $file.Name)
  }
}

$reportLines = New-Object System.Collections.Generic.List[string]
$reportLines.Add(("Target participant: {0}" -f $Participant))
$reportLines.Add(("Input directory: {0}" -f $ResolvedInputDir))
$reportLines.Add(("Output directory: {0}" -f $OutputDir))
$reportLines.Add(("Scanned files: {0}" -f $files.Count))
$reportLines.Add(("Matched files: {0}" -f $matched.Count))
$reportLines.Add(("Failed files: {0}" -f $failed.Count))
$reportLines.Add("")
$reportLines.Add("Matched files:")
foreach ($name in $matched) {
  $reportLines.Add($name)
}
if ($failed.Count -gt 0) {
  $reportLines.Add("")
  $reportLines.Add("Failed files:")
  foreach ($line in $failed) {
    $reportLines.Add($line)
  }
}

[System.IO.File]::WriteAllLines((Join-Path $OutputDir $ReportFileName), $reportLines, [System.Text.Encoding]::UTF8)

Write-Host ""
Write-Host "Done."
Write-Host ("Scanned files: {0}" -f $files.Count)
Write-Host ("Matched files: {0}" -f $matched.Count)
Write-Host ("Failed files: {0}" -f $failed.Count)
Write-Host ("Output directory: {0}" -f $OutputDir)
