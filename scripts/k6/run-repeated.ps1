param(
    [ValidateRange(1, 10)]
    [int]$Repeats = 3
)

$ErrorActionPreference = "Stop"
$baseRunId = $env:K6_RUN_ID
if (-not $baseRunId) {
    $baseRunId = "repeat-" + (Get-Date -Format "yyyyMMdd-HHmmss")
}
if ($baseRunId -notmatch "^[A-Za-z0-9._-]{1,70}$") {
    throw "K6_RUN_ID prefix must contain only letters, digits, dot, underscore, or hyphen (max 70 characters)."
}

for ($round = 1; $round -le $Repeats; $round++) {
    $env:K6_RUN_ID = "$baseRunId-$round"
    Write-Host "Starting repeat $round of $Repeats with run ID $($env:K6_RUN_ID)."
    node scripts\k6\run-k6.js
    if ($LASTEXITCODE -ne 0) {
        throw "k6 repeat $round failed; remaining repeats were not started."
    }
}

if ($baseRunId -ne $env:K6_RUN_ID) {
    $env:K6_RUN_ID = $baseRunId
}
