param(
  [Parameter(Mandatory = $true)][string]$Token,
  [string]$Owner = 'AoJiuchuan',
  [string]$Repo = 'clip-notes-ios',
  [string]$SourceDir = 'C:\Users\aojun\Documents\deepseek-harness\default-workspace\clip-notes-ios',
  [string]$Branch = 'main',
  [string]$Message = 'clip-notes-ios: initial commit'
)

$ErrorActionPreference = 'Stop'
$api = 'https://api.github.com'
$headers = @{
  Authorization           = "Bearer $Token"
  Accept                  = 'application/vnd.github+json'
  'X-GitHub-Api-Version'  = '2022-11-28'
  'User-Agent'            = 'clip-notes-build'
}

function PostJson([string]$url, $obj) {
  $json = $obj | ConvertTo-Json -Depth 8 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  Invoke-RestMethod -Method Post -Uri $url -Headers $headers -Body $bytes -ContentType 'application/json; charset=utf-8'
}

# 1) 建仓库（已存在就跳过）
try {
  PostJson "$api/user/repos" @{ name = $Repo; private = $false; description = '拾笺 ClipNotes iOS - Capacitor 套壳' } | Out-Null
  Write-Output "repo created: $Owner/$Repo"
} catch {
  $code = $_.Exception.Response.StatusCode.value__
  if ($code -eq 422) { Write-Output "repo already exists: $Owner/$Repo" }
  else { throw }
}

# 2) 逐文件上传 blob
Push-Location $SourceDir
try {
  $files = & git ls-files
  Write-Output "files: $($files.Count)"

  $tree = New-Object System.Collections.ArrayList
  $index = 0
  foreach ($f in $files) {
    $index++
    $full = Join-Path $SourceDir ($f -replace '/', '\')
    $b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($full))
    $blob = PostJson "$api/repos/$Owner/$Repo/git/blobs" @{ content = $b64; encoding = 'base64' }
    [void]$tree.Add(@{
        path = ($f -replace '\\', '/')
        mode = '100644'
        type = 'blob'
        sha  = $blob.sha
      })
    if ($index % 10 -eq 0) { Write-Output "  uploaded $index/$($files.Count)" }
  }

  # 3) tree -> commit -> ref
  $newTree = PostJson "$api/repos/$Owner/$Repo/git/trees" @{ tree = $tree.ToArray() }
  $commit = PostJson "$api/repos/$Owner/$Repo/git/commits" @{ message = $Message; tree = $newTree.sha; parents = @() }
  PostJson "$api/repos/$Owner/$Repo/git/refs" @{ ref = "refs/heads/$Branch"; sha = $commit.sha } | Out-Null

  Write-Output "commit: $($commit.sha)"
  Write-Output "branch: $Branch"
} finally {
  Pop-Location
}
