# Run on Windows. The fake CLI never connects to Supabase.
$ErrorActionPreference = 'Stop'
$expected = '{"project_ref":"iqkzynzxbmemhtiupwwu","snapshot_at":"2026-12-26T12:34:56.123456Z","migrations":[{}],"users":[{}],"transfers":[{"diagnostics":{"at":"2026-12-26T00:00:00.000Z"}}],"summary_feedback":[{"rating":4}]}'
function Get-SyntheticTelemetrySnapshot {
    $sql = $args[-1]
    if ($sql -match '[\r\n]' -or $sql -notmatch 'public.summary_feedback' -or $sql -notmatch '::text as backup' -or
        $args -notcontains '--read-only' -or $args -notcontains '--remote=iqkzynzxbmemhtiupwwu') {
        throw 'Expected one complete read-only backup query.'
    }
    $global:LASTEXITCODE = 0
    @{rows=@(@{backup=$expected})} | ConvertTo-Json -Compress
}
$file = Join-Path $env:TEMP ("rating-fixture-" + [guid]::NewGuid() + ".dpapi.json")
try {
    & "$PSScriptRoot/backup-telemetry.ps1" -Supabase Get-SyntheticTelemetrySnapshot -OutputPath $file
    $saved = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect(
        [Convert]::FromBase64String($saved.protected), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    if ([Text.Encoding]::UTF8.GetString($bytes) -cne $expected) { throw 'Backup changed the original JSON.' }
} finally {
    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file }
}
