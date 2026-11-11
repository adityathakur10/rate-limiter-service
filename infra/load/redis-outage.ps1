# Test 4 driver: runs redis-outage.js and breaks Redis at the right moments.
#
#   powershell -File infra/load/redis-outage.ps1
#
# Needs: Docker running, the app running on :8080, and the Redis container up (default name below).
# k6 only generates load; this script is the one that stops and starts Redis, because a k6 container
# cannot control Docker. The timeline must match the -e values given to k6 (defaults below match).
param(
    [string]$RedisContainer = 'ratelimiter-redis',
    [int]$WarmupS = 10,
    [int]$BeforeS = 20,
    [int]$DuringS = 20,
    [int]$AfterS = 30,
    [string]$Algorithm = 'fixed_window',
    [int]$Vus = 50
)

# Not 'Stop': docker and k6 write normal output to stderr, which PowerShell 5.1 would treat as an error.
$ErrorActionPreference = 'Continue'
$repo = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$name = 'k6-outage'

if (docker ps -aq --filter "name=^$name$") { docker rm -f $name | Out-Null }

# detached, so this script can watch the clock while k6 runs
docker run -d --name $name -v "$($repo.Path)/infra/load:/scripts" grafana/k6 run `
    -e "ALGORITHM=$Algorithm" -e "VUS=$Vus" `
    -e "WARMUP_S=$WarmupS" -e "BEFORE_S=$BeforeS" -e "DURING_S=$DuringS" -e "AFTER_S=$AfterS" `
    /scripts/redis-outage.js | Out-Null

# wait for k6 to finish creating tenants; its clock starts at that line
Write-Host 'waiting for k6 setup...'
while (-not ((docker logs $name 2>&1) -match 'setup done')) { Start-Sleep -Milliseconds 300 }
$t0 = Get-Date
function Elapsed { '{0,5:N1}s' -f ((Get-Date) - $t0).TotalSeconds }
Write-Host "$(Elapsed) setup done, load running (warmup, then the normal phase)"

Start-Sleep -Seconds ($WarmupS + $BeforeS)
docker stop $RedisContainer | Out-Null
Write-Host "$(Elapsed) REDIS STOPPED"

Start-Sleep -Seconds $DuringS
docker start $RedisContainer | Out-Null
Write-Host "$(Elapsed) REDIS STARTED"

docker wait $name | Out-Null
Write-Host "$(Elapsed) k6 finished"
docker logs $name 2>&1 | Select-String -NotMatch 'setup done'
docker rm $name | Out-Null
