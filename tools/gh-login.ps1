$ErrorActionPreference = 'Stop'
$clientId = '178c6fc778ccc68e1d6a'

$start = Invoke-RestMethod -Method Post -Uri 'https://github.com/login/device/code' `
  -Headers @{ Accept = 'application/json' } `
  -ContentType 'application/json' `
  -Body (@{ client_id = $clientId; scope = 'repo workflow' } | ConvertTo-Json)

Write-Output "CODE=$($start.user_code)"
Write-Output "URL=$($start.verification_uri)"
Write-Output "EXPIRES_IN=$($start.expires_in)"

$interval = [int]$start.interval
if ($interval -lt 5) { $interval = 5 }
$deadline = (Get-Date).AddSeconds($start.expires_in)

while ((Get-Date) -lt $deadline) {
  Start-Sleep -Seconds $interval
  $payload = @{
    client_id   = $clientId
    device_code = $start.device_code
    grant_type  = 'urn:ietf:params:oauth:grant-type:device_code'
  } | ConvertTo-Json

  try {
    $res = Invoke-RestMethod -Method Post -Uri 'https://github.com/login/oauth/access_token' `
      -Headers @{ Accept = 'application/json' } `
      -ContentType 'application/json' `
      -Body $payload
  } catch {
    continue
  }

  if ($res.access_token) {
    Set-Content -Path "$env:TEMP\pb-github-token" -Value $res.access_token -NoNewline
    Write-Output 'AUTHORIZED'
    exit 0
  }
  if ($res.error -eq 'authorization_pending') { continue }
  if ($res.error -eq 'slow_down') { $interval += 5; continue }

  Write-Output "ERROR $($res.error) $($res.error_description)"
  exit 1
}

Write-Output 'EXPIRED'
exit 1
