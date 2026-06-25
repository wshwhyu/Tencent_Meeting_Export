param(
  [string]$InputDir = "exports",
  [string]$OutputFile = ""
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function New-StringFromCodePoints {
  param([int[]]$CodePoints)
  return -join ($CodePoints | ForEach-Object { [char]$_ })
}

$DefaultOutputFile = New-StringFromCodePoints @(0x53C2,0x4E0E,0x4EBA,0x5458,0x002D,0x53BB,0x91CD,0x7248,0x002E,0x0074,0x0078,0x0074)
$FailedOutputFile = New-StringFromCodePoints @(0x53C2,0x4E0E,0x4EBA,0x5458,0x002D,0x63D0,0x53D6,0x5931,0x8D25,0x8BB0,0x5F55,0x002E,0x0074,0x0078,0x0074)

if ([string]::IsNullOrWhiteSpace($OutputFile)) {
  $OutputFile = $DefaultOutputFile
}

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$ResolvedInputDir = if ([System.IO.Path]::IsPathRooted($InputDir)) {
  $InputDir
} else {
  Join-Path $Root $InputDir
}
$ResolvedOutputFile = if ([System.IO.Path]::IsPathRooted($OutputFile)) {
  $OutputFile
} else {
  Join-Path $Root $OutputFile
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
  $patterns = @(
    "(?m)^\s*([^\r\n]{1,60}?)\s*[\uFF08(]\d{1,2}:\d{2}(?::\d{2})?[\uFF09)]\s*[:\uFF1A]"
  )

  foreach ($pattern in $patterns) {
    foreach ($match in [regex]::Matches($Text, $pattern)) {
      $name = Clean-SpeakerName $match.Groups[1].Value
      if (Test-LikelySpeakerName $name) {
        $names.Add($name)
      }
    }
  }

  return $names
}

$files = Get-ChildItem -LiteralPath $ResolvedInputDir -File |
  Where-Object { $_.Extension -in @(".docx", ".txt") } |
  Sort-Object Name

if (-not $files.Count) {
  throw "No .docx or .txt files were found in: $ResolvedInputDir"
}

$seen = @{}
$uniqueNames = New-Object System.Collections.Generic.List[string]
$failedFiles = New-Object System.Collections.Generic.List[string]
$processed = 0

foreach ($file in $files) {
  $processed += 1
  Write-Host ("[{0}/{1}] Reading: {2}" -f $processed, $files.Count, $file.Name)

  try {
    $text = Read-TranscriptText $file.FullName
    $names = Extract-SpeakerNames $text
    foreach ($name in $names) {
      $key = Normalize-NameKey $name
      if (-not $seen.ContainsKey($key)) {
        $seen[$key] = $true
        $uniqueNames.Add($name)
      }
    }
  } catch {
    $failedFiles.Add(("{0}: {1}" -f $file.Name, $_.Exception.Message))
  }
}

[System.IO.File]::WriteAllLines($ResolvedOutputFile, $uniqueNames, [System.Text.Encoding]::UTF8)

Write-Host ""
Write-Host "Done."
Write-Host ("Scanned files: {0}" -f $files.Count)
Write-Host ("Unique participants: {0}" -f $uniqueNames.Count)
Write-Host ("Output file: {0}" -f $ResolvedOutputFile)

if ($failedFiles.Count -gt 0) {
  $failedPath = Join-Path $Root $FailedOutputFile
  [System.IO.File]::WriteAllLines($failedPath, $failedFiles, [System.Text.Encoding]::UTF8)
  Write-Host ("Failed files: {0}. Details: {1}" -f $failedFiles.Count, $failedPath)
}
