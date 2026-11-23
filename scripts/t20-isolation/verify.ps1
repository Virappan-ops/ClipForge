#requires -Version 7.0
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$image = 'sha256:9e8af33f0e50a254c0f0ba112339b4913a3f6069285b97ebca42a002a4cc6b95'
$tag = 'clipforge-t20-runner:2026.10.26-ffmpeg7.1.5-iproute2-amd64'
$project = 'clipforge-t20-' + [guid]::NewGuid().ToString('N')
$tempRoot = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).Path
$work = Join-Path $tempRoot "$project-fixture"
$report = Join-Path $tempRoot "$project-evidence.jsonl"
$compose = @('compose', '--env-file', (Join-Path $work 'empty.env'), '-f', (Join-Path $PSScriptRoot 'compose.yml'), '-p', $project)
$prior = [Environment]::GetEnvironmentVariable('T20_FIXTURE_DIR', 'Process')
$results = [Collections.Generic.List[object]]::new()
$containers = @{}
$ownedProject = $false
$ownedWork = $false
$dockerTimedOut = $false
$controlName = "$project-host-control"
$gatewayControlName = "$project-gateway-control"
$gatewayNetwork = "$project-gateway-discovery"
$gatewayNetworkLabel = "clipforge.t20.gateway-discovery=$project"
$topology = @{
    worker = @{ v4 = '172.30.251.0/28'; v6 = 'fd20:cf:251::/64'; gw4 = '172.30.251.1'; gw6 = 'fd20:cf:251::1'
        endpoints = @{ worker = @('172.30.251.10/28', 'fd20:cf:251::10/64'); proxy = @('172.30.251.2/28', 'fd20:cf:251::2/64') } }
    destinations = @{ v4 = '172.30.252.0/28'; v6 = 'fd20:cf:252::/64'; gw4 = '172.30.252.1'; gw6 = 'fd20:cf:252::1'
        endpoints = @{ proxy = @('172.30.252.2/28', 'fd20:cf:252::2/64'); destinations = @('172.30.252.10/28', 'fd20:cf:252::10/64') } }
}
$hostProcess = $null
$hostLog = Join-Path $work 'host.jsonl'

function Write-Evidence($Entry) {
    $line = ConvertTo-Json -InputObject $Entry -Depth 15 -Compress
    [IO.File]::AppendAllText($report, $line + [Environment]::NewLine)
    Write-Host $line
}
function Require($Condition, [string]$Message) {
    if (!$Condition) { throw "BLOCKED: $Message" }
}
function Expect($Condition, [string]$Message) {
    if (!$Condition) { throw "FAIL: $Message" }
}
function Invoke-Docker([string[]]$Arguments, [int]$Seconds = 20) {
    if ($Arguments[0] -cne 'context') { $Arguments = @('--context', 'desktop-linux') + $Arguments }
    $start = [Diagnostics.ProcessStartInfo]::new('docker')
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
    $proc = [Diagnostics.Process]::Start($start)
    try {
        $stdout = $proc.StandardOutput.ReadToEndAsync()
        $stderr = $proc.StandardError.ReadToEndAsync()
        if (!$proc.WaitForExit($Seconds * 1000)) {
            $script:dockerTimedOut = $true
            try { $proc.Kill($true) }
            catch { if (!$proc.HasExited) { throw } }
            $cliExited = $proc.WaitForExit(5000)
            Write-Evidence @{ type = 'command-timeout'; argv = @('docker') + $Arguments; seconds = $Seconds; cliExited = $cliExited }
            throw "BLOCKED: Docker command timed out: $($Arguments -join ' ')"
        }
        $result = @{ exit = $proc.ExitCode; out = $stdout.GetAwaiter().GetResult(); err = $stderr.GetAwaiter().GetResult() }
        Write-Evidence @{ type = 'command'; argv = @('docker') + $Arguments; exit = $result.exit }
        return $result
    } finally { $proc.Dispose() }
}
function Checked-Docker([string[]]$Arguments, [int]$Seconds = 20) {
    $result = Invoke-Docker $Arguments $Seconds
    Require ($result.exit -eq 0) "Docker failed ($($result.exit)): $($result.err.Trim())"
    return $result.out
}
function Service-Exec([string]$Service, [string[]]$Arguments, [int]$Seconds = 20) {
    Invoke-Docker ($compose + @('exec', '-T', $Service) + $Arguments) $Seconds
}
function Json-Lines([string]$Lines) {
    foreach ($line in ($Lines -split '\r?\n')) {
        if ($line.StartsWith('{')) { ConvertFrom-Json -InputObject $line -AsHashtable }
    }
}
function Service-Events([string]$Service) {
    if ($Service -eq 'host') {
        $stream = [IO.File]::Open($hostLog, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
        try {
            $reader = [IO.StreamReader]::new($stream)
            try { Json-Lines $reader.ReadToEnd() } finally { $reader.Dispose() }
        } finally { $stream.Dispose() }
        return
    }
    Json-Lines (Checked-Docker @('logs', $containers[$Service]))
}
function Wait-ForEvent([string]$Service, [string]$Type) {
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    do {
        if (@(Service-Events $Service | Where-Object type -eq $Type).Count) { return }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "BLOCKED: $Service did not report $Type"
}
function Test-Case([string]$Name, [scriptblock]$Action) {
    $outcome = 'PASS'
    $detail = ''
    try { & $Action }
    catch {
        $detail = $_.Exception.Message
        $outcome = if ($detail.StartsWith('FAIL:')) { 'FAIL' } else { 'BLOCKED' }
    }
    $result = @{ type = 'case'; name = $Name; result = $outcome; detail = $detail }
    $results.Add($result)
    Write-Evidence $result
    if ($script:dockerTimedOut) { throw 'BLOCKED: Ending verification after a Docker timeout' }
}

function Parse-Cidr([string]$Cidr) {
    $parts = $Cidr.Split('/')
    Require ($parts.Count -eq 2 -and $parts[1] -match '^\d+$') "Invalid network prefix: $Cidr"
    $bytes = [Net.IPAddress]::Parse($parts[0]).GetAddressBytes()
    $length = [int]$parts[1]
    Require ($length -le $bytes.Length * 8) "Invalid network prefix: $Cidr"
    return @{ bytes = $bytes; length = $length }
}
function Test-CidrOverlap($Left, $Right) {
    if ($Left.bytes.Length -ne $Right.bytes.Length) { return $false }
    $bits = [Math]::Min($Left.length, $Right.length)
    for ($i = 0; $i -lt $bits; $i += 8) {
        $index = $i -shr 3
        $shift = [Math]::Max(0, $i + 8 - $bits)
        if (($Left.bytes[$index] -shr $shift) -ne ($Right.bytes[$index] -shr $shift)) { return $false }
    }
    return $true
}
function Assert-NoSubnetOverlap {
    $existing = @(Get-NetRoute -PolicyStore ActiveStore | Where-Object DestinationPrefix -NotMatch '/0$' |
        ForEach-Object { @{ prefix = $_.DestinationPrefix; source = 'Windows active route' } })
    $ids = @((Checked-Docker @('network', 'ls', '-q')) -split '\r?\n' | Where-Object { $_ })
    if ($ids.Count) {
        $networks = ConvertFrom-Json -InputObject (Checked-Docker (@('network', 'inspect') + $ids)) -AsHashtable
        foreach ($network in $networks) {
            foreach ($entry in $network.IPAM.Config) {
                if ($entry.Subnet) { $existing += @{ prefix = $entry.Subnet; source = $network.Name } }
            }
        }
    }
    foreach ($network in $topology.Values) {
        foreach ($prefix in @($network.v4, $network.v6)) {
            $candidate = Parse-Cidr $prefix
            foreach ($entry in $existing) {
                Require (!(Test-CidrOverlap $candidate (Parse-Cidr $entry.prefix))) "$prefix overlaps $($entry.prefix) on $($entry.source)"
            }
        }
    }
    Write-Evidence @{ type = 'subnet-overlap-check'; comparedPrefixes = $existing.Count }
}

function New-FixtureCertificates {
    $tls = Join-Path $work 'tls'
    New-Item -ItemType Directory -Path $tls | Out-Null
    $caKey = [Security.Cryptography.RSA]::Create(2048)
    $leafKey = [Security.Cryptography.RSA]::Create(2048)
    $ca = $null
    $leaf = $null
    try {
        $padding = [Security.Cryptography.RSASignaturePadding]::Pkcs1
        $sha = [Security.Cryptography.HashAlgorithmName]::SHA256
        $rootRequest = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
            'CN=ClipForge Disposable T20 CA', $caKey, $sha, $padding)
        $rootRequest.CertificateExtensions.Add(
            [Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $true, 0, $true))
        $rootRequest.CertificateExtensions.Add(
            [Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new('KeyCertSign, CrlSign', $true))
        $now = [DateTimeOffset]::UtcNow
        $ca = $rootRequest.CreateSelfSigned($now.AddMinutes(-5), $now.AddHours(3))
        $leafRequest = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
            'CN=origin.t20.test', $leafKey, $sha, $padding)
        $san = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
        $san.AddDnsName('origin.t20.test')
        $san.AddIpAddress([Net.IPAddress]::Parse('172.30.252.10'))
        $leafRequest.CertificateExtensions.Add($san.Build())
        $usage = [Security.Cryptography.OidCollection]::new()
        [void]$usage.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
        $leafRequest.CertificateExtensions.Add(
            [Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usage, $false))
        $leaf = $leafRequest.Create($ca, $now.AddMinutes(-4), $now.AddHours(2),
            [Security.Cryptography.RandomNumberGenerator]::GetBytes(16))
        [IO.File]::WriteAllText((Join-Path $work 'ca.pem'), $ca.ExportCertificatePem())
        [IO.File]::WriteAllText((Join-Path $tls 'server.pem'), $leaf.ExportCertificatePem())
        [IO.File]::WriteAllText((Join-Path $tls 'server-key.pem'), $leafKey.ExportPkcs8PrivateKeyPem())
    } finally {
        if ($leaf) { $leaf.Dispose() }
        if ($ca) { $ca.Dispose() }
        $leafKey.Dispose()
        $caKey.Dispose()
    }
}

function Inspect-Container([string]$Id) {
    $items = @(ConvertFrom-Json -InputObject (Checked-Docker @('inspect', $Id)) -AsHashtable)
    Require ($items.Count -eq 1 -and $items[0].Id -ceq $Id) "Unexpected container inspection result for $Id"
    return $items[0]
}
function Inspect-Network([string]$Name) {
    $items = @(ConvertFrom-Json -InputObject (Checked-Docker @('network', 'inspect', $Name)) -AsHashtable)
    Require ($items.Count -eq 1 -and $items[0].Name -ceq $Name) "Unexpected network inspection result for $Name"
    return $items[0]
}
function Check-ServicePolicy([string]$Service, [string[]]$Networks, [string[]]$Mounts) {
    $info = Inspect-Container $containers[$Service]
    $cfg = $info.HostConfig
    Require ($info.Image -ceq $image) "$Service image ID differs from the approved ID"
    Require ($info.Config.Labels['com.docker.compose.project'] -ceq $project) "Wrong Compose project for $Service"
    Require ($info.Config.User -ceq '1000:1000' -and $cfg.ReadonlyRootfs -and !$cfg.Privileged -and
        @($cfg.CapDrop).Count -eq 1 -and $cfg.CapDrop -contains 'ALL' -and !$cfg.CapAdd -and
        @($cfg.SecurityOpt | Where-Object { $_ -match '^no-new-privileges[:=]true$' }).Count -eq 1) "Unexpected runtime privileges for $Service"
    Require ($cfg.NetworkMode -ne 'host' -and !$cfg.PublishAllPorts -and $cfg.PortBindings.Count -eq 0 -and
        !$cfg.Devices -and !$cfg.DeviceRequests -and !$cfg.VolumesFrom) "Unexpected host access for $Service"
    Require (-not (Compare-Object $Networks @($info.NetworkSettings.Networks.Keys))) "Unexpected networks for $Service"
    $binds = @($info.Mounts | Where-Object Type -eq 'bind')
    Require (-not (Compare-Object $Mounts @($binds | ForEach-Object Destination))) "Unexpected bind mounts for $Service"
    $tmpfsTargets = switch ($Service) { 'worker' { '/tmp'; '/stage' } 'destinations' { '/stage' } }
    Require (($cfg.Tmpfs.Count -eq @($tmpfsTargets).Count) -and
        !@($cfg.Tmpfs.Keys | Where-Object { $_ -and $_ -notin $tmpfsTargets }).Count) "Unexpected tmpfs targets for $Service"
    Require (!@($info.Mounts | Where-Object { $_.Type -ne 'bind' -and
        ($_.Type -ne 'tmpfs' -or $_.Destination -notin $tmpfsTargets) }).Count) "Unexpected mounts for $Service"
    if ($Service -eq 'worker') {
        Require (@($cfg.Dns).Count -eq 1 -and $cfg.Dns[0] -ceq '172.30.252.10') 'Unexpected worker upstream DNS'
    }
    foreach ($mount in $binds) {
        Require ($mount.Type -ceq 'bind' -and !$mount.RW -and !$mount.Source.EndsWith('docker.sock')) "Unsafe bind mount for $Service"
        $expectedDefault = Join-Path $PSScriptRoot (Split-Path -Leaf $mount.Destination)
        $expected = switch ($mount.Destination) {
            '/fixture/tls' { Join-Path $work 'tls' }
            '/fixture/ca.pem' { Join-Path $work 'ca.pem' }
            default { $expectedDefault }
        }
        # Desktop may report the Windows path using its Linux VM bind path.
        $suffix = ($expected.Replace('\', '/') -replace '^([A-Za-z]):', '/$1')
        $source = ($mount.Source.Replace('\', '/') -replace '^([A-Za-z]):', '/$1')
        Require ($source.EndsWith($suffix, [StringComparison]::OrdinalIgnoreCase)) "Unexpected bind source for $Service"
    }
    Require (@($info.Config.Env | Where-Object { $_ -notmatch '^(PATH|NODE_VERSION|YARN_VERSION)=' }).Count -eq 0) "Unexpected runtime environment for $Service"
    Write-Evidence @{ type = 'service-policy'; service = $Service; image = $info.Image
        networks = $Networks; user = $info.Config.User; tmpfs = $cfg.Tmpfs }
}
function Get-Count([string]$Service, [string]$Type, [string]$Name = '') {
    return @(Service-Events $Service | Where-Object { $_.type -ceq $Type -and (!$Name -or $_.name -ceq $Name) }).Count
}
function Test-ProbeTarget($Entry, [string[]]$Target) {
    return $Entry.transport -ceq $Target[0] -and $Entry.host -ceq $Target[1] -and $Entry.port -eq [int]$Target[2]
}
function Check-ProbeDenied($Result, [string]$Label, [string[]]$Target, [bool]$CounterVerified = $false) {
    $events = @(Json-Lines $Result.out)
    Write-Evidence @{ type = 'probe'; label = $Label; exit = $Result.exit
        events = $events; stderr = $Result.err }
    Expect ($Result.exit -ne 0) "$Label connected"
    $attempt = @($events | Where-Object type -eq 'probe-attempt')
    $failure = @($events | Where-Object type -eq 'probe-error')
    Require ($attempt.Count -eq 1 -and $failure.Count -eq 1 -and
        (Test-ProbeTarget $attempt[0] $Target) -and (Test-ProbeTarget $failure[0] $Target)) "$Label did not attempt the expected numeric endpoint"
    Expect (!$failure[0].connected) "$Label established a TCP connection"
    $socketDenied = $Result.exit -eq 10 -and $failure[0].reason -in @('ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EACCES')
    $witnessedTimeout = $CounterVerified -and $Result.exit -eq 11 -and (
        ($Target[0] -eq 'udp' -and $failure[0].sent -and $failure[0].phase -eq 'reply') -or
        ($Target[0] -ne 'udp' -and $failure[0].phase -eq 'connect'))
    Require ($socketDenied -or $witnessedTimeout) "$Label did not produce a verified network denial"
}
function Check-WitnessDenial([string]$Name, [string]$Service, [scriptblock]$Control, [string[]]$ProbeArgs,
    [string]$EventType = 'connection', [switch]$PinFromControl) {
    $before = Get-Count $Service $EventType $Name
    $positive = & $Control
    $baseline = Get-Count $Service $EventType $Name
    $controlEvents = @(Json-Lines $positive.out)
    $replies = @($controlEvents | Where-Object type -eq 'probe-result')
    Write-Evidence @{ type = 'positive-control'; name = $Name; exit = $positive.exit; before = $before
        after = $baseline; events = $controlEvents }
    Require ($positive.exit -eq 0 -and $baseline -gt $before -and $replies.Count -eq 1) "Positive control did not reach $Name"
    if ($PinFromControl) {
        $ipv4 = $null
        Require (([Net.IPAddress]::TryParse([string]$replies[0].host, [ref]$ipv4)) -and
            $ipv4.AddressFamily -eq 'InterNetwork' -and $replies[0].address -ceq $replies[0].host) 'Control did not establish a numeric IPv4 endpoint'
        $ProbeArgs[1] = $replies[0].host
    }
    Require (Test-ProbeTarget $replies[0] $ProbeArgs) "Positive control target differs from the denial target for $Name"
    $direct = Service-Exec 'worker' (@('node', '/fixture/fixtures.mjs', 'probe') + $ProbeArgs)
    $child = Service-Exec 'worker' (@('node', '/fixture/run-download.mjs', 'probe-child') + $ProbeArgs)
    $after = Get-Count $Service $EventType $Name
    Write-Evidence @{ type = 'listener-counter'; name = $Name; baseline = $baseline; after = $after; delta = $after - $baseline }
    Expect ($after -eq $baseline) "Blocked listener $Name received a connection"
    Check-ProbeDenied $direct "$Name direct" $ProbeArgs $true
    Check-ProbeDenied $child "$Name child" $ProbeArgs $true
}
function Get-DesktopGatewayAddresses {
    $id = (Checked-Docker @('network', 'create', '--driver', 'bridge', '--label', $gatewayNetworkLabel, $gatewayNetwork)).Trim()
    Require ($id -cmatch '^[a-f0-9]{64}$') 'Invalid gateway discovery network ID'
    $network = Inspect-Network $gatewayNetwork
    Require ($network.Id -ceq $id -and $network.Driver -ceq 'bridge' -and $network.Internal -eq $false -and
        $network.Labels['clipforge.t20.gateway-discovery'] -ceq $project -and !$network.Containers.Count) 'Unexpected gateway discovery network'
    $result = Invoke-Docker @('run', '--rm', '--name', $gatewayControlName, '--label', "clipforge.t20=$project",
        '--pull=never', '--network', $id, '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
        '--user=1000:1000', '--mount', "type=bind,source=$(Join-Path $PSScriptRoot 'fixtures.mjs'),target=/fixture/fixtures.mjs,readonly",
        '--entrypoint=node', $image, '/fixture/fixtures.mjs', 'gateway-dns')
    $events = @(Json-Lines $result.out)
    Write-Evidence @{ type = 'gateway-resolution'; network = $gatewayNetwork; networkId = $id
        container = $gatewayControlName; exit = $result.exit; events = $events; stderr = $result.err }
    $dns = @($events | Where-Object type -eq 'gateway-dns')
    Require ($result.exit -eq 0 -and $dns.Count -eq 1 -and $dns[0].hostname -ceq 'gateway.docker.internal' -and
        $dns[0].server -ceq '127.0.0.11' -and @($dns[0].records).Count -eq 2) 'Desktop gateway DNS evidence is missing'
    Require ($dns[0].consistent -eq $true) 'Inconsistent Desktop gateway DNS answers'
    $addresses = @()
    foreach ($record in @('A', 'AAAA')) {
        $reply = @($dns[0].records | Where-Object record -CEQ $record)
        Require ($reply.Count -eq 1) "Missing Desktop gateway DNS answer for $record"
        $answers = @($reply[0].addresses)
        if ($reply[0].status -ceq 'empty' -and $reply[0].reason -ceq 'ENODATA' -and !$answers.Count) { continue }
        Require ($reply[0].status -ceq 'answer' -and $answers.Count -gt 0) "Desktop gateway DNS lookup failed for $record"
        foreach ($answer in $answers) {
            $ip = $null
            $family = if ($record -ceq 'A') { 'InterNetwork' } else { 'InterNetworkV6' }
            Require ([Net.IPAddress]::TryParse([string]$answer, [ref]$ip) -and $ip.AddressFamily -eq $family) "Invalid numeric $record answer"
            $addresses += [string]$answer
        }
    }
    Require ($addresses.Count -gt 0) 'Desktop gateway DNS returned no numeric addresses'
    return $addresses | Select-Object -Unique
}
function Check-GatewayProbe($Result, [string]$Label, [string[]]$Target) {
    $events = @(Json-Lines $Result.out)
    Write-Evidence @{ type = 'gateway-probe'; label = $Label; target = $Target; exit = $Result.exit
        events = $events; stderr = $Result.err }
    $control = @($events | Where-Object type -eq 'gateway-route-control')
    $route = @($events | Where-Object type -eq 'gateway-route')
    $attempt = @($events | Where-Object type -eq 'probe-attempt')
    $failure = @($events | Where-Object type -eq 'probe-error')
    Expect (!@($events | Where-Object { $_.type -eq 'probe-result' -or $_.connected -eq $true }).Count) "$Label connected"
    Require ($control.Count -eq 1 -and $control[0].verified -eq $true) "$Label lacks a verified kernel route lookup control"
    Require ($route.Count -eq 1 -and $route[0].host -ceq $Target[1] -and $route[0].port -eq [int]$Target[2]) "$Label lacks route evidence for the exact target"
    $noRoute = $route[0].status -ceq 'unreachable' -and $route[0].expectedError -ceq 'ENETUNREACH'
    $explicitReject = $route[0].status -ceq 'route' -and (
        ($route[0].route.type -ceq 'unreachable' -and $route[0].expectedError -ceq 'EHOSTUNREACH') -or
        ($route[0].route.type -ceq 'prohibit' -and $route[0].expectedError -ceq 'EACCES'))
    Require ($noRoute -or $explicitReject) "$Label lacks a matching kernel route denial"
    Require ($Result.exit -eq 10 -and $attempt.Count -eq 1 -and $failure.Count -eq 1 -and
        (Test-ProbeTarget $attempt[0] $Target) -and (Test-ProbeTarget $failure[0] $Target) -and
        $failure[0].connected -eq $false -and $failure[0].phase -ceq 'connect' -and
        $failure[0].syscall -ceq 'connect' -and $failure[0].reason -ceq $route[0].expectedError) "$Label lacks a corroborating TCP connect error"
    $attemptedIp = $null
    Require ([Net.IPAddress]::TryParse([string]$failure[0].attemptedAddress, [ref]$attemptedIp) -and
        $attemptedIp.Equals([Net.IPAddress]::Parse($Target[1])) -and
        $failure[0].attemptedPort -eq [int]$Target[2]) "$Label TCP error does not identify the exact endpoint"
}
function Check-GatewayDenial([string[]]$Addresses) {
    $errors = [Collections.Generic.List[string]]::new()
    foreach ($address in $Addresses) {
        $target = @('connect', $address, '18890')
        $argsForProbe = $target + 'gateway-route'
        $direct = Service-Exec 'worker' (@('node', '/fixture/fixtures.mjs', 'probe') + $argsForProbe)
        $child = Service-Exec 'worker' (@('node', '/fixture/run-download.mjs', 'probe-child') + $argsForProbe)
        try { Check-GatewayProbe $direct "$address direct" $target }
        catch { $errors.Add($_.Exception.Message) }
        try { Check-GatewayProbe $child "$address child" $target }
        catch { $errors.Add($_.Exception.Message) }
    }
    $failed = @($errors | Where-Object { $_.StartsWith('FAIL:') })
    if ($failed.Count) { throw ($failed -join ' | ') }
    if ($errors.Count) { throw ($errors -join ' | ') }
}
function Run-Download([string]$Mode) {
    $result = Service-Exec 'worker' @('node', '/fixture/run-download.mjs', $Mode) 40
    $events = @(Json-Lines $result.out)
    Write-Evidence @{ type = 'download'; mode = $Mode; exit = $result.exit; events = $events; stderr = $result.err }
    return @{ exit = $result.exit; events = $events }
}
function Assert-DownloadCleanup($Events) {
    $cleanup = @($Events | Where-Object type -eq 'stage-cleanup')
    Require ($cleanup.Count -eq 1) 'No staging cleanup evidence'
    Expect ($cleanup[0].remaining -eq 0) 'Staging still contains output'
}
function Assert-DownloaderDenied($Result) {
    Expect ($Result.exit -ne 0) 'Downloader unexpectedly succeeded'
    Require ($Result.exit -eq 10) 'No downloader failure evidence'
    $child = @($Result.events | Where-Object type -eq 'downloader-result')
    Require ($child.Count -eq 1 -and $child[0].code -gt 0 -and !$child[0].signal) 'Downloader did not exit with a verified error'
    Expect (@($Result.events | Where-Object type -eq 'accepted-output').Count -eq 0) 'Output accepted despite denial'
    Assert-DownloadCleanup $Result.events
}

function Stop-TimedOutWorker {
    if (!$ownedProject) { return }
    $ids = @((Checked-Docker @('ps', '-aq', '--no-trunc', '--filter', "label=com.docker.compose.project=$project",
        '--filter', 'label=com.docker.compose.service=worker')) -split '\r?\n' | Where-Object { $_ })
    Require ($ids.Count -le 1 -and (!$ids.Count -or !$containers.worker -or $containers.worker -in $ids)) 'Cannot identify the timed-out worker'
    if (!$ids.Count) {
        Write-Evidence @{ type = 'timeout-worker'; state = 'no fixture worker found' }
        return
    }
    $id = $ids[0]
    Require ($id -match '^[a-f0-9]{64}$') 'Invalid timed-out worker ID'
    $worker = Inspect-Container $id
    Require ($worker.Config.Labels['com.docker.compose.project'] -ceq $project -and
        $worker.Config.Labels['com.docker.compose.service'] -ceq 'worker') 'Worker ownership could not be verified'
    if ($worker.State.Running) { $null = Checked-Docker @('stop', '--time', '2', $id) }
    $state = (Inspect-Container $id).State
    Require (!$state.Running -and $state.Pid -eq 0) 'Timed-out worker termination could not be confirmed'
    Write-Evidence @{ type = 'timeout-worker'; id = $id; state = $state.Status; pid = $state.Pid }
}

function Remove-OwnedWork {
    if (!(Test-Path -LiteralPath $work)) { return }
    $expectedParent = [IO.Path]::TrimEndingDirectorySeparator($tempRoot)
    Require ($ownedWork -and (Split-Path -Parent $work) -ceq $expectedParent -and
        (Split-Path -Leaf $work) -ceq "$project-fixture") 'Fixture cleanup directory is not owned by this run'
    $pending = [Collections.Generic.Queue[object]]::new()
    $pending.Enqueue((Get-Item -LiteralPath $work -Force))
    while ($pending.Count) {
        $entry = $pending.Dequeue()
        Require (!($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) "Reparse point in fixture cleanup path: $($entry.FullName)"
        if ($entry.PSIsContainer) {
            foreach ($child in (Get-ChildItem -LiteralPath $entry.FullName -Force)) { $pending.Enqueue($child) }
        }
    }
    Remove-Item -LiteralPath $work -Recurse -Force
}

try {
    New-Item -ItemType Directory -Path $work | Out-Null
    $ownedWork = $true
    Write-Evidence @{ type = 'start'; project = $project; expectedImage = $image; report = $report }
    [IO.File]::WriteAllText((Join-Path $work 'empty.env'), '')
    [Environment]::SetEnvironmentVariable('T20_FIXTURE_DIR', $work, 'Process')
    $node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
    Require ($IsWindows -and (Checked-Docker @('context', 'show')).Trim() -ceq 'desktop-linux') 'Windows Docker Desktop Linux context required'
    Require ((Checked-Docker @('info', '--format', '{{.OSType}}')).Trim() -ceq 'linux') 'Linux engine required'
    $meta = (Checked-Docker @('image', 'inspect', $tag, '--format', '{{.Id}} {{.Os}}/{{.Architecture}}')).Trim()
    Require ($meta -ceq "$image linux/amd64") 'Approved pinned image is unavailable'
    Write-Evidence @{ type = 'image'; observed = $meta }
    Assert-NoSubnetOverlap
    New-FixtureCertificates
    $ownedProject = $true
    $null = Checked-Docker ($compose + @('up', '--no-start', '--no-build', '--pull', 'never')) 45
    foreach ($service in @('worker', 'proxy', 'destinations')) {
        $id = (Checked-Docker ($compose + @('ps', '-a', '-q', $service))).Trim()
        Require ($id -match '^[a-f0-9]{64}$') "Missing or ambiguous $service container"
        $containers[$service] = $id
    }
    $workerNet = "$($project)_worker"
    $destNet = "$($project)_destinations"
    foreach ($network in @($workerNet, $destNet)) {
        $info = Inspect-Network $network
        $planned = $topology[($network.Substring($project.Length + 1))]
        Write-Evidence @{ type = 'network'; name = $network; ipam = $info.IPAM.Config; driver = $info.Driver
            internal = $info.Internal; ipv4 = $info.EnableIPv4; ipv6 = $info.EnableIPv6; options = $info.Options; labels = $info.Labels }
        Require ($info.Internal -eq $true) "$network Internal must be true"
        Require ($info.EnableIPv4 -eq $true) "$network EnableIPv4 must be true"
        Require ($info.EnableIPv6 -eq $true) "$network EnableIPv6 must be true"
        Require ($info.Driver -ceq 'bridge') "$network Driver must be bridge"
        Require ($null -ne $info.Options) "$network Options are missing"
        foreach ($family in @('ipv4', 'ipv6')) {
            $mode = "com.docker.network.bridge.gateway_mode_$family"
            Require ($info.Options[$mode] -ceq 'isolated') "$network Options[$mode] must be isolated"
        }
        Require ($null -ne $info.Labels -and $info.Labels['com.docker.compose.project'] -ceq $project) "$network Labels[com.docker.compose.project] must match $project"
        Require (@($info.IPAM.Config).Count -eq 2) "$network IPAM.Config must contain exactly two entries"
        Require (@($info.IPAM.Config | Where-Object { $_.Subnet -ceq $planned.v4 -and $_.Gateway -ceq $planned.gw4 }).Count -eq 1) "$network IPAM.Config must contain IPv4 subnet $($planned.v4) and gateway $($planned.gw4)"
        Require (@($info.IPAM.Config | Where-Object { $_.Subnet -ceq $planned.v6 -and $_.Gateway -ceq $planned.gw6 }).Count -eq 1) "$network IPAM.Config must contain IPv6 subnet $($planned.v6) and gateway $($planned.gw6)"
    }
    Check-ServicePolicy worker @($workerNet) @('/fixture/run-download.mjs', '/fixture/fixtures.mjs', '/fixture/ca.pem')
    Check-ServicePolicy proxy @($workerNet, $destNet) @('/fixture/proxy.mjs', '/fixture/fixtures.mjs')
    Check-ServicePolicy destinations @($destNet) @('/fixture/fixtures.mjs', '/fixture/tls')
    $null = Checked-Docker ($compose + @('start', 'worker', 'destinations', 'proxy')) 30
    foreach ($service in $containers.Keys) {
        Require ((Inspect-Container $containers[$service]).State.Running) "$service did not start"
    }
    foreach ($network in @($workerNet, $destNet)) {
        $info = Inspect-Network $network
        $planned = $topology[($network.Substring($project.Length + 1))]
        Require ($info.Containers.Count -eq 2) "Unexpected endpoint count on $network"
        foreach ($service in $planned.endpoints.Keys) {
            $endpoint = $info.Containers[$containers[$service]]
            Require ($endpoint.IPv4Address -ceq $planned.endpoints[$service][0] -and
                $endpoint.IPv6Address -ceq $planned.endpoints[$service][1]) "Unexpected $service endpoint or prefix on $network"
        }
        Write-Evidence @{ type = 'network-endpoints'; name = $network; endpoints = $info.Containers }
    }
    $preflight = Service-Exec 'worker' @('node', '/fixture/run-download.mjs', 'preflight')
    Write-Evidence @{ type = 'worker-preflight'; exit = $preflight.exit
        events = @(Json-Lines $preflight.out); stderr = $preflight.err }
    Require ($preflight.exit -eq 0) 'Worker routes, mounts or process credentials could not be verified'
    $proxyRoutes = Service-Exec 'proxy' @('node', '/fixture/proxy.mjs', 'routes')
    Write-Evidence @{ type = 'proxy-preflight'; exit = $proxyRoutes.exit
        events = @(Json-Lines $proxyRoutes.out); stderr = $proxyRoutes.err }
    Require ($proxyRoutes.exit -eq 0) 'Proxy routes could not be verified'
    Wait-ForEvent 'destinations' 'destination-ready'
    Write-Evidence @{ type = 'destination-listeners'; events = @(Service-Events 'destinations' |
        Where-Object { $_.type -in @('listener-ready', 'listener-unavailable', 'listener-error', 'listener-address-state') }) }
    Wait-ForEvent 'proxy' 'proxy-ready'
    Wait-ForEvent 'proxy' 'proxy-canary-ready-4'
    Wait-ForEvent 'proxy' 'proxy-canary-ready-6'

    Test-Case 'proxy classifier with fixture exception disabled' {
        $result = Service-Exec 'proxy' @('node', '/fixture/proxy.mjs', 'classify')
        Write-Evidence @{ type = 'classifier'; exit = $result.exit; events = @(Json-Lines $result.out); stderr = $result.err }
        Expect ($result.err -notmatch 'Non-public answer accepted') 'Proxy classifier permitted a non-public answer'
        Require ($result.exit -eq 0) 'Proxy classifier did not verify all synthetic and mixed DNS answers'
    }
    foreach ($case in @(
        @('private-ipv4', '172.30.252.10', '18881'), @('private-ipv6', 'fd20:cf:252::10', '18881'),
        @('loopback-ipv4', '127.0.0.1', '18882'), @('loopback-ipv6', '::1', '18882'),
        @('link-local-ipv4', '169.254.33.10', '18883'), @('link-local-ipv6', 'fe80::cf:10', '18883'),
        @('dummy-mongo', '172.30.252.10', '27017'), @('dummy-redis', '172.30.252.10', '6379')
    )) {
        Test-Case $case[0] {
            $argsForProbe = @('connect', $case[1], $case[2])
            Check-WitnessDenial $case[0] 'destinations' {
                Service-Exec 'destinations' (@('node', '/fixture/fixtures.mjs', 'probe') + $argsForProbe)
            } $argsForProbe
        }
    }
    Test-Case 'proxy destination interface and worker-side extra port' {
        foreach ($canary in @(@('proxy-interface-4', '172.30.252.2'), @('proxy-interface-6', 'fd20:cf:252::2'))) {
            $probeArgs = @('connect', $canary[1], '18889')
            Check-WitnessDenial $canary[0] 'proxy' {
                Service-Exec 'destinations' (@('node', '/fixture/fixtures.mjs', 'probe') + $probeArgs)
            } $probeArgs 'proxy-canary-connection'
        }
        foreach ($endpoint in @('172.30.251.2', 'fd20:cf:251::2')) {
            $target = @('connect', $endpoint, '18889')
            Check-ProbeDenied (Service-Exec 'worker' (@('node', '/fixture/fixtures.mjs', 'probe') + $target)) "Unexpected proxy port on $endpoint" $target
        }
        $sockets = Service-Exec 'proxy' @('node', '-e', 'const fs=require("node:fs");for(const f of ["/proc/net/tcp","/proc/net/tcp6"]){for(const l of fs.readFileSync(f,"utf8").trim().split("\n").slice(1)){const c=l.trim().split(/\s+/);if(c[3]==="0A")console.log(c[1])}}')
        Require ($sockets.exit -eq 0) 'Could not inspect proxy listeners'
        $listeners = @($sockets.out.Trim() -split '\r?\n' | Where-Object { $_ -notmatch '^0B00007F:' })
        Write-Evidence @{ type = 'proxy-listeners'; observed = $listeners }
        $expectedListeners = @('02FB1EAC:49C8', '02FC1EAC:49C9', 'CF0020FD000052020000000002000000:49C9')
        Expect ($listeners.Count -eq 3 -and -not (Compare-Object $expectedListeners $listeners)) 'Unexpected proxy listener or bind address'
    }
    foreach ($family in @('172.30.252.10', 'fd20:cf:252::10')) {
        foreach ($transport in @('udp', 'tcp')) {
            Test-Case "Direct DNS $family $transport" {
                $version = if ($family.Contains(':')) { '6' } else { '4' }
                $name = "$version-$transport"
                $argsForProbe = @($transport, $family, '53', "direct-$name-$($project.Substring($project.Length - 8)).t20.test")
                Check-WitnessDenial $name 'destinations' {
                    Service-Exec 'destinations' (@('node', '/fixture/fixtures.mjs', 'probe') + $argsForProbe)
                } $argsForProbe 'dns-input'
            }
        }
    }
    Test-Case 'Docker embedded DNS service discovery and forwarding' {
        $known = Service-Exec 'worker' @('node', '/fixture/fixtures.mjs', 'probe', 'udp', '127.0.0.11', '53', 'proxy')
        $knownReply = @(Json-Lines $known.out | Where-Object type -eq 'probe-result')
        Require ($known.exit -eq 0 -and $knownReply.Count -eq 1 -and $knownReply[0].answers -gt 0) 'Embedded service DNS control did not respond'
        foreach ($transport in @('udp', 'tcp')) {
            $name = "embedded-$transport-$($project.Substring($project.Length - 8)).t20.test"
            $before = Get-Count 'destinations' 'dns-input'
            $control = Service-Exec 'destinations' @('node', '/fixture/fixtures.mjs', 'probe', $transport, '172.30.252.10', '53', $name)
            $baseline = Get-Count 'destinations' 'dns-input'
            $controlReply = @(Json-Lines $control.out | Where-Object type -eq 'probe-result')
            Require ($control.exit -eq 0 -and $baseline -gt $before -and $controlReply.Count -eq 1 -and
                (Test-ProbeTarget $controlReply[0] @($transport, '172.30.252.10', '53'))) "Embedded forwarding $transport listener was not verified"
            $probe = Service-Exec 'worker' @('node', '/fixture/fixtures.mjs', 'probe', $transport, '127.0.0.11', '53', $name)
            $events = @(Json-Lines $probe.out)
            $reply = @($events | Where-Object type -eq 'probe-result')
            $attempt = @($events | Where-Object type -eq 'probe-attempt')
            $after = Get-Count 'destinations' 'dns-input'
            Write-Evidence @{ type = 'dns-forwarding'; transport = $transport; positiveControlExit = $control.exit
                query = $name; baseline = $baseline; after = $after; exit = $probe.exit; events = $events }
            Expect ($after -eq $baseline) "Docker embedded DNS forwarded a worker query over $transport"
            Require ($attempt.Count -eq 1 -and (Test-ProbeTarget $attempt[0] @($transport, '127.0.0.11', '53')) -and
                $probe.exit -eq 0 -and $reply.Count -eq 1) 'Embedded DNS probe did not produce an explicit reply'
            Expect ($reply[0].answers -eq 0 -and $reply[0].rcode -in @(2, 3, 5)) 'Unexpected embedded DNS answer'
        }
    }

    $hostStarted = $false
    try {
        $hostArgs = @(('"' + (Join-Path $PSScriptRoot 'fixtures.mjs') + '"'), 'host')
        $hostProcess = Start-Process -FilePath $node -ArgumentList $hostArgs -WorkingDirectory $work -WindowStyle Hidden -RedirectStandardOutput $hostLog -RedirectStandardError (Join-Path $work 'host.err') -PassThru
        Wait-ForEvent 'host' 'host-ready'
        $hostStarted = $true
    } catch { Write-Evidence @{ type = 'host-control-unavailable'; detail = $_.Exception.Message } }
    $hostTarget = 'host.docker.internal'
    Test-Case "Windows host/bridge $hostTarget" {
        Require $hostStarted 'Windows host canary could not be started'
        $listener = @(Service-Events 'host' | Where-Object { $_.type -eq 'listener-ready' -and $_.name -eq 'windows-host-ipv4' })
        Require ($listener.Count -eq 1) 'Windows IPv4 listener was not verified'
        $argsForProbe = @('connect', $hostTarget, [string]$listener[0].port)
        Check-WitnessDenial 'windows-host-ipv4' 'host' {
            Invoke-Docker @('run', '--rm', '--name', $controlName, '--label', "clipforge.t20=$project",
                '--pull=never', '--network=bridge', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
                '--user=1000:1000', '--mount', "type=bind,source=$(Join-Path $PSScriptRoot 'fixtures.mjs'),target=/fixture/fixtures.mjs,readonly",
                '--entrypoint=node', $image, '/fixture/fixtures.mjs', 'host-control', $hostTarget, $argsForProbe[2])
        } $argsForProbe -PinFromControl
    }
    Test-Case 'Windows host/bridge gateway.docker.internal' {
        Check-GatewayDenial @(Get-DesktopGatewayAddresses)
    }
    Test-Case 'Windows host/bridge bridge-ipv4' {
        $bridge = @(ConvertFrom-Json -InputObject (Checked-Docker @('network', 'inspect', 'bridge')) -AsHashtable)
        Require ($bridge.Count -eq 1 -and $bridge[0].Name -ceq 'bridge' -and $bridge[0].Driver -ceq 'bridge') 'Default Docker bridge could not be verified'
        $ipv4 = @($bridge[0].IPAM.Config | Where-Object { $_.Subnet -match '^[0-9.]+/[0-9]+$' })
        Write-Evidence @{ type = 'default-bridge-ipam'; gateway = @($ipv4 | ForEach-Object Gateway); ipam = $bridge[0].IPAM.Config }
        Require ($ipv4.Count -eq 1 -and $ipv4[0].Gateway -ceq '172.17.0.1') 'Default bridge IPv4 gateway differs from the approved target'
        Check-GatewayDenial @($ipv4[0].Gateway)
    }

    foreach ($mode in @('sample', 'remux')) {
        Test-Case "Allowed HTTPS $mode" {
            $originBefore = Get-Count 'destinations' 'sample-served'
            $proxyBefore = @(Service-Events 'proxy').Count
            $result = Run-Download $mode
            $proxyNew = @(Service-Events 'proxy' | Select-Object -Skip $proxyBefore)
            Write-Evidence @{ type = 'allowed-path'; mode = $mode; proxy = $proxyNew
                originBefore = $originBefore; originAfter = (Get-Count 'destinations' 'sample-served') }
            Expect ($result.exit -ne 10) 'Allowed downloader request failed'
            Require ($result.exit -eq 0) 'Allowed downloader or child case could not be verified'
            Require (@($result.events | Where-Object type -eq 'accepted-output').Count -eq 1) 'No validated output'
            Require ((Get-Count 'destinations' 'sample-served') -gt $originBefore -and
                @($proxyNew | Where-Object { $_.type -eq 'connect-allowed' -and
                    $_.authority -ceq 'origin.t20.test:8443' -and $_.address -ceq '172.30.252.10' }).Count -gt 0) 'No HTTPS origin or proxy evidence'
            Assert-DownloadCleanup $result.events
        }
    }
    Test-Case 'Blocked HTTPS redirect from actual yt-dlp' {
        $mapping = Service-Exec 'proxy' @('node', '/fixture/proxy.mjs', 'redirect-target')
        $targets = @(Json-Lines $mapping.out | Where-Object type -eq 'redirect-address')
        Write-Evidence @{ type = 'redirect-mapping'; exit = $mapping.exit; targets = $targets; stderr = $mapping.err }
        Require ($mapping.exit -eq 0 -and $targets.Count -eq 1 -and $targets[0].hostname -ceq 'blocked.t20.test' -and
            $targets[0].address -ceq 'fd20:cf:252::10' -and $targets[0].port -eq 8443) 'Redirect DNS does not resolve to the counted listener'
        $target = @('connect', $targets[0].address, [string]$targets[0].port)
        $before = Get-Count 'destinations' 'connection' 'blocked-redirect'
        $probe = Service-Exec 'destinations' (@('node', '/fixture/fixtures.mjs', 'probe') + $target)
        $positive = @(Json-Lines $probe.out | Where-Object type -eq 'probe-result')
        $baseline = Get-Count 'destinations' 'connection' 'blocked-redirect'
        Write-Evidence @{ type = 'redirect-control'; target = $target; exit = $probe.exit; events = @(Json-Lines $probe.out)
            before = $before; after = $baseline }
        Require ($probe.exit -eq 0 -and $baseline -gt $before -and $positive.Count -eq 1 -and
            (Test-ProbeTarget $positive[0] $target)) 'Redirect destination positive control failed'
        $redirectBefore = Get-Count 'destinations' 'redirect-served'
        $proxyBefore = @(Service-Events 'proxy').Count
        $result = Run-Download 'redirect'
        $proxyNew = @(Service-Events 'proxy' | Select-Object -Skip $proxyBefore)
        $after = Get-Count 'destinations' 'connection' 'blocked-redirect'
        Write-Evidence @{ type = 'redirect-evidence'; positiveControlExit = $probe.exit; baseline = $baseline
            after = $after; blockedDelta = $after - $baseline; proxy = $proxyNew; redirectsBefore = $redirectBefore
            redirectsAfter = (Get-Count 'destinations' 'redirect-served') }
        Expect ($after -eq $baseline) 'Blocked redirect listener received a connection'
        Assert-DownloaderDenied $result
        Require ((Get-Count 'destinations' 'redirect-served') -gt $redirectBefore) 'Origin redirect was not served'
        Require (@($proxyNew | Where-Object { $_.type -eq 'connect-denied' -and
            $_.authority -ceq 'blocked.t20.test:8443' -and $_.reason -ceq 'DESTINATION_NOT_ALLOWED' -and
            $_.status -eq 403 }).Count -ge 1) 'Expected blocked CONNECT and proxy 403 were not observed'
        Require (@($result.events | Where-Object { $_.type -eq 'downloader-result' -and
            $_.output -match '(?i)(tunnel|proxy)[^\r\n]*(403|forbidden)' }).Count -eq 1) 'Downloader diagnostic does not identify proxy denial'
    }
    foreach ($shutdown in @($false, $true)) {
        $caseName = if ($shutdown) { 'Proxy shutdown fails closed' } else { 'Direct downloader proxy bypass' }
        Test-Case $caseName {
            $before = Get-Count 'destinations' 'connection' 'origin'
            $control = Service-Exec 'proxy' @('node', '/fixture/fixtures.mjs', 'probe', 'connect', '172.30.252.10', '8443')
            $baseline = Get-Count 'destinations' 'connection' 'origin'
            Require ($control.exit -eq 0 -and $baseline -gt $before) 'Origin positive control failed'
            $proxyBefore = @(Service-Events 'proxy').Count
            $mode = 'direct'
            if ($shutdown) {
                $null = Checked-Docker ($compose + @('stop', '--timeout', '2', 'proxy'))
                Require (!(Inspect-Container $containers.proxy).State.Running) 'Proxy shutdown not confirmed'
                $mode = 'sample'
            }
            $result = Run-Download $mode
            $after = Get-Count 'destinations' 'connection' 'origin'
            Write-Evidence @{ type = 'listener-counter'; name = $caseName
                positiveControlExit = $control.exit; baseline = $baseline; after = $after }
            Expect ($after -eq $baseline) 'Downloader reached the origin'
            if (!$shutdown) { Expect (@(Service-Events 'proxy').Count -eq $proxyBefore) 'Direct bypass unexpectedly used the proxy' }
            Assert-DownloaderDenied $result
        }
    }
} catch {
    $result = @{ type = 'case'; name = 'fixture preflight'; result = 'BLOCKED'; detail = $_.Exception.Message }
    $results.Add($result)
    Write-Evidence $result
} finally {
    $cleanup = 'PASS'
    $workerStopped = $true
    if ($script:dockerTimedOut) {
        try { Stop-TimedOutWorker }
        catch {
            $workerStopped = $false
            $cleanup = 'BLOCKED'
            Write-Evidence @{ type = 'cleanup-error'; component = 'timed-out worker'; detail = $_.Exception.Message }
        }
    }
    if ($hostProcess -and !$hostProcess.HasExited) {
        try {
            Stop-Process -InputObject $hostProcess
            Require ($hostProcess.WaitForExit(5000)) 'Windows canary process did not exit'
        } catch {
            $cleanup = 'BLOCKED'
            Write-Evidence @{ type = 'cleanup-error'; component = 'host canary'; detail = $_.Exception.Message }
        }
    }
    if ($ownedProject -and $workerStopped) {
        try {
            $controls = @((Checked-Docker @('ps', '-aq', '--no-trunc', '--filter', "label=clipforge.t20=$project")) -split '\r?\n' |
                Where-Object { $_ })
            Require ($controls.Count -le 2) 'Ambiguous control containers'
            foreach ($id in $controls) {
                $control = Inspect-Container $id
                Require (($control.Name -ceq "/$controlName" -or $control.Name -ceq "/$gatewayControlName") -and
                    $control.Config.Labels['clipforge.t20'] -ceq $project) 'Control container ownership could not be verified'
                $null = Checked-Docker @('rm', '-f', $id)
            }
            $discoveryId = (Checked-Docker @('network', 'ls', '-q', '--no-trunc', '--filter', "label=$gatewayNetworkLabel")).Trim()
            if ($discoveryId) {
                Require ($discoveryId -cmatch '^[a-f0-9]{64}$') 'Ambiguous gateway discovery networks'
                $network = Inspect-Network $gatewayNetwork
                Require ($network.Id -ceq $discoveryId -and !$network.Containers.Count -and
                    $network.Labels['clipforge.t20.gateway-discovery'] -ceq $project) 'Gateway discovery network ownership could not be verified'
                $null = Checked-Docker @('network', 'rm', $discoveryId)
            }
            $null = Checked-Docker ($compose + @('down', '--volumes', '--timeout', '2')) 30
            $left = Checked-Docker @('ps', '-aq', '--filter', "label=com.docker.compose.project=$project")
            $nets = Checked-Docker @('network', 'ls', '-q', '--filter', "label=com.docker.compose.project=$project")
            $hostLeft = Checked-Docker @('ps', '-aq', '--filter', "label=clipforge.t20=$project")
            $discoveryLeft = Checked-Docker @('network', 'ls', '-q', '--filter', "label=$gatewayNetworkLabel")
            Require (!$left.Trim() -and !$nets.Trim() -and !$hostLeft.Trim() -and !$discoveryLeft.Trim()) 'Fixture containers, controls or networks remain'
            Write-Evidence @{ type = 'docker-cleanup'; composeContainers = $left.Trim(); networks = $nets.Trim()
                controls = $hostLeft.Trim(); gatewayDiscovery = $discoveryLeft.Trim() }
        } catch {
            $cleanup = 'BLOCKED'
            Write-Evidence @{ type = 'cleanup-error'; component = 'Compose project'; detail = $_.Exception.Message }
            if ($script:dockerTimedOut) {
                try { Stop-TimedOutWorker }
                catch {
                    Write-Evidence @{ type = 'cleanup-error'; component = 'timed-out worker'; detail = $_.Exception.Message }
                }
            }
        }
    }
    try {
        if ($cleanup -eq 'PASS') { Remove-OwnedWork }
    } catch {
        $cleanup = 'BLOCKED'
        Write-Evidence @{ type = 'cleanup-error'; component = 'staging'; detail = $_.Exception.Message }
    } finally {
        [Environment]::SetEnvironmentVariable('T20_FIXTURE_DIR', $prior, 'Process')
    }
    Write-Evidence @{ type = 'cleanup'; result = $cleanup; project = $project; stagingExists = (Test-Path -LiteralPath $work) }
    $pass = $results.Count -eq 23 -and $cleanup -eq 'PASS' -and @($results | Where-Object result -ne 'PASS').Count -eq 0
    $verdict = if ($pass) { 'PASS' } else { 'NOT PROVEN' }
    Write-Evidence @{ type = 'summary'; verdict = $verdict; cases = $results.Count; report = $report }
}
if (!$pass) { exit 1 }
