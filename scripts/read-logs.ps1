param(
  [string]$Topic = 'mtlogs-7f3k9q2x4m',
  [string]$Since = '24h',
  [int]$Last = 3
)
# Reads diagnostic logs published by the extension to the ntfy topic.
$url = "https://ntfy.sh/$Topic/json?poll=1&since=$Since"
$wc = New-Object System.Net.WebClient
$wc.Encoding = [System.Text.Encoding]::UTF8
$text = $wc.DownloadString($url)
$messages = @()
foreach ($line in ($text -split "`n")) {
  if (-not $line.Trim()) { continue }
  try {
    $m = $line | ConvertFrom-Json
    if ($m.event -eq 'message') { $messages += $m }
  } catch { }
}
$messages = $messages | Sort-Object time | Select-Object -Last $Last
foreach ($m in $messages) {
  $when = [DateTimeOffset]::FromUnixTimeSeconds([int64]$m.time).ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss')
  Write-Output ("===== $when | $($m.title) | id=$($m.id) =====")
  Write-Output $m.message
  Write-Output ""
}
