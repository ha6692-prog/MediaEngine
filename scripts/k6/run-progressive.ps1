param(
    [string]$Levels = "10,50,100,250,500,1000"
)

$ErrorActionPreference = "Stop"

if ($env:K6_PROGRESSIVE_CONFIRMED -ne "true") {
    throw "Run a smoke/baseline first, then set K6_PROGRESSIVE_CONFIRMED=true to authorize progressive load."
}

$allowedLevels = @(10, 50, 100, 250, 500, 1000)
$selectedLevels = @($Levels.Split(",") | ForEach-Object {
    $value = 0
    if (-not [int]::TryParse($_.Trim(), [ref]$value)) {
        throw "Invalid virtual-user level: $_"
    }
    if ($allowedLevels -notcontains $value) {
        throw "Unsupported virtual-user level: $value"
    }
    $value
})
$minimumFreeMemoryMb = 1024
if ($env:K6_MIN_FREE_MEMORY_MB) {
    $configuredMinimum = 0
    $validMinimum = [int]::TryParse(
        $env:K6_MIN_FREE_MEMORY_MB,
        [ref]$configuredMinimum
    )
    if (-not $validMinimum) {
        throw "K6_MIN_FREE_MEMORY_MB must be an integer."
    }
    if ($configuredMinimum -lt 1024) {
        throw "K6_MIN_FREE_MEMORY_MB cannot lower the 1024 MiB safety floor."
    }
    $minimumFreeMemoryMb = $configuredMinimum
}

$env:K6_LOAD_MODE = "vus"
$requestCount = if ($env:K6_TOTAL_REQUESTS) {
    $env:K6_TOTAL_REQUESTS
} else {
    "1000"
}
$env:K6_TOTAL_REQUESTS = $requestCount
foreach ($level in $selectedLevels) {
    $os = Get-CimInstance Win32_OperatingSystem
    $freeMemoryBytes = [long]$os.FreePhysicalMemory * 1KB
    if ($freeMemoryBytes -lt ($minimumFreeMemoryMb * 1MB)) {
        throw "Stopped before $level VUs: free RAM is below the configured safety floor."
    }

    $env:K6_VUS = [string]$level
    Write-Host "Starting k6 step with $level VUs and $requestCount total iterations."
    node scripts\k6\run-k6.js
    if ($LASTEXITCODE -ne 0) {
        throw "k6 step failed at $level VUs; higher-load steps were not started."
    }
}
