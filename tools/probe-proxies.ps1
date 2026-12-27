# Probe CORS proxies availability (no Cyrillic output).
$u = [uri]::EscapeDataString('https://lenta.ru/rss/news')
$proxies = @(
  @{ n = 'allorigins'; u = "https://api.allorigins.win/raw?url=$u" },
  @{ n = 'corsproxy';  u = "https://corsproxy.io/?url=$u" },
  @{ n = 'codetabs';   u = "https://api.codetabs.com/v1/proxy?quest=$u" }
)
foreach ($p in $proxies) {
  try {
    $r = Invoke-WebRequest -Uri $p.u -UseBasicParsing -TimeoutSec 25
    $hasItem = $r.Content -like '*<item*'
    Write-Host ($p.n + ': HTTP ' + $r.StatusCode + ' len=' + $r.Content.Length + ' item=' + $hasItem)
  } catch {
    Write-Host ($p.n + ': FAIL ' + $_.Exception.Message)
  }
}
