# Exercise the signed installer on a clean, disposable Windows runner before publishing.
param([Parameter(Mandatory)][string]$UpdateDir)
$ErrorActionPreference = 'Stop'
$feed = Get-Content (Join-Path $UpdateDir 'latest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $feed.huangguaDelta.studioRuntimeRange) { return }
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Run the installer rehearsal on a disposable GitHub-hosted Windows runner.'
}
$repo = $env:GITHUB_REPOSITORY
$previous = gh release view --repo $repo --json tagName --jq .tagName
if ($LASTEXITCODE -ne 0 -or $previous -notmatch '^v\d+\.\d+\.\d+$' -or [version]$previous.Substring(1) -ge [version]$feed.version) {
    throw 'Missing previous public release.'
}
$name = "HuangGuaAI-$($previous.Substring(1))-windows-x64-setup.exe"
$setup = Join-Path $env:RUNNER_TEMP $name
$install = Join-Path $env:RUNNER_TEMP 'windows-update-rehearsal'
if (Test-Path -LiteralPath $install) { throw 'Expected a fresh installation directory.' }
gh release download $previous --repo $repo --pattern $name --dir $env:RUNNER_TEMP
if ($LASTEXITCODE -ne 0) { throw 'Could not retrieve the previous public installer.' }
$meta = gh release view $previous --repo $repo --json assets | ConvertFrom-Json
$asset = @($meta.assets | Where-Object name -eq $name)
if ($asset.Count -ne 1 -or $asset[0].digest -ne ('sha256:' + (Get-FileHash $setup).Hash)) {
    throw 'Previous installer digest mismatch.'
}
Remove-Item Env:GH_TOKEN -ErrorAction SilentlyContinue
function Run-Installer([string]$File, [string]$Options) {
    $process = Start-Process -FilePath $File -ArgumentList $Options -PassThru
    if (-not $process.WaitForExit(300000)) { throw 'Installer timed out.' }
    return $process.ExitCode
}
if ((Run-Installer $setup "/S /D=$install") -ne 0) { throw 'Previous installation failed.' }
$archive = Join-Path $install 'huanggua-studio.zip'
$binary = Join-Path $install 'HuangGuaAI.exe'
$before = (Get-FileHash $binary).Hash
$oldArchive = (Get-FileHash $archive).Hash
$patch = Join-Path $UpdateDir "HuangGuaAI-$($feed.version)-windows-x64-update.exe"
function Toggle-RuntimeByte {
    $file = [IO.File]::Open($archive, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite)
    try {
        $reader = [IO.BinaryReader]::new($file)
        $file.Position = $file.Length - 6
        $position = [long]$reader.ReadUInt32() - 1
        $file.Position = $position
        $byte = $file.ReadByte()
        $file.Position = $position
        $file.WriteByte($byte -bxor 1)
    } finally { $file.Dispose() }
}
Toggle-RuntimeByte
$damaged = (Get-FileHash $archive).Hash
if ((Run-Installer $patch "/S /UPDATE /D=$install") -eq 0 -or
    (Get-FileHash $binary).Hash -ne $before -or (Get-FileHash $archive).Hash -ne $damaged) {
    throw 'Damaged runtime was accepted or changed by the rejected update.'
}
Toggle-RuntimeByte
if ((Get-FileHash $archive).Hash -ne $oldArchive) { throw 'Could not restore the old fixture.' }
if ((Run-Installer $patch "/S /UPDATE /D=$install") -ne 0) { throw 'Signed incremental upgrade failed.' }
foreach ($resource in 'huanggua-studio.zip','huanggua-studio.json','director-desk.tar.gz','ai-canvas-mcp.mjs') {
    if ((Get-FileHash (Join-Path $install $resource)).Hash -ne (Get-FileHash "src-tauri/resources/$resource").Hash) {
        throw "Upgraded file differs from the release resource: $resource"
    }
}
$installedVersion = (Get-Item $binary).VersionInfo.ProductVersion -replace '\+.*',''
if ($installedVersion -notmatch ('^' + [regex]::Escape($feed.version) + '(\.0)?$') -or (Get-FileHash $binary).Hash -eq $before) {
    throw 'The expected application executable was not installed.'
}
Write-Output "Verified signed Windows upgrade $previous -> $($feed.version), damaged-resource rejection and all installed release resources."
