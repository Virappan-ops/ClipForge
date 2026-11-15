param(
    [switch]$ProbeOnly,
    [string]$HealthUrl = 'http://127.0.0.1:4000/health'
)

$ErrorActionPreference = 'Stop'
$serviceName = 'MongoDB'
$healthUrl = $HealthUrl

function Get-Health {
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $response = $null
    $reader = $null
    try {
        $request = [System.Net.WebRequest]::Create($healthUrl)
        $request.Method = 'GET'
        $request.Proxy = $null
        $request.Timeout = 5000
        $request.ReadWriteTimeout = 5000
        try {
            $response = $request.GetResponse()
        } catch [System.Net.WebException] {
            $response = $_.Exception.Response
            if ($null -eq $response) {
                throw
            }
        }
        $statusCode = [int]$response.StatusCode
        $stream = $response.GetResponseStream()
        if ($null -eq $stream) {
            throw 'Health response had no body stream.'
        }
        $reader = New-Object System.IO.StreamReader($stream)
        $content = $reader.ReadToEnd()
    } finally {
        if ($null -ne $reader) {
            $reader.Dispose()
        }
        if ($null -ne $response) {
            $response.Close()
        }
        $watch.Stop()
    }
    $body = $null
    if (-not [string]::IsNullOrWhiteSpace($content)) {
        try {
            $body = $content | ConvertFrom-Json -ErrorAction Stop
        } catch {
            $body = $null
        }
    }
    return [pscustomobject]@{
        StatusCode = $statusCode
        Seconds = $watch.Elapsed.TotalSeconds
        Body = $body
        Json = $content
    }
}

if ($ProbeOnly) {
    $probe = Get-Health
    Write-Output "Probe HTTP $($probe.StatusCode) in $([math]::Round($probe.Seconds, 3)) s"
    Write-Output "Probe raw JSON: $($probe.Json)"
    Write-Output "Probe parsed status: $($probe.Body.status)"
    Write-Output "Probe parsed db: $($probe.Body.services.db)"
    return
}

$listener = Get-NetTCPConnection -LocalPort 4000 -State Listen -ErrorAction Stop
$backendPid = $listener[0].OwningProcess
$baseline = Get-Health
if ($baseline.StatusCode -ne 200 -or $baseline.Body.status -ne 'up') {
    throw 'Backend health must be up before stopping MongoDB.'
}
Write-Output "Baseline backend PID: $backendPid"
Write-Output "Baseline: HTTP $($baseline.StatusCode) $($baseline.Json)"

try {
    Stop-Service -Name $serviceName -ErrorAction Stop
    $down = Get-Health
    Write-Output "MongoDB stopped: HTTP $($down.StatusCode) in $([math]::Round($down.Seconds, 3)) s $($down.Json)"
    Write-Output "down.Json: $($down.Json)"
    Write-Output "down.Body.status: $($down.Body.status)"
    Write-Output "down.Body.services.db: $($down.Body.services.db)"
    Write-Output "down.StatusCode: $($down.StatusCode)"
    Write-Output "down.Seconds: $($down.Seconds)"
    if ($down.Seconds -ge 5 -or $down.StatusCode -ne 503 -or
        $down.Body.status -ne 'degraded' -or $down.Body.services.db -ne 'down') {
        throw 'MongoDB-down health check failed.'
    }
} finally {
    $service = Get-Service -Name $serviceName -ErrorAction Stop
    if ($service.Status -ne 'Running') {
        Start-Service -Name $serviceName -ErrorAction Stop
    }
    $service = Get-Service -Name $serviceName -ErrorAction Stop
    $service.WaitForStatus('Running', [System.TimeSpan]::FromSeconds(15))
    $service.Refresh()
    if ($service.Status -ne 'Running') {
        throw 'MongoDB service did not return to Running.'
    }
    Write-Output 'MongoDB service confirmed running.'
}

$watch = [System.Diagnostics.Stopwatch]::StartNew()
do {
    $up = Get-Health
    if ($up.StatusCode -eq 200 -and $up.Body.status -eq 'up' -and $up.Body.services.db -eq 'up') {
        break
    }
    Start-Sleep -Milliseconds 500
} while ($watch.Elapsed.TotalSeconds -lt 15)
$watch.Stop()
Write-Output "MongoDB recovered: HTTP $($up.StatusCode) after $([math]::Round($watch.Elapsed.TotalSeconds, 3)) s $($up.Json)"
$afterListener = Get-NetTCPConnection -LocalPort 4000 -State Listen -ErrorAction Stop
Write-Output "Backend PID after test: $($afterListener[0].OwningProcess)"
if ($up.StatusCode -ne 200 -or $up.Body.status -ne 'up' -or
    $up.Body.services.db -ne 'up' -or $afterListener[0].OwningProcess -ne $backendPid) {
    throw 'MongoDB recovery or backend continuity check failed.'
}
