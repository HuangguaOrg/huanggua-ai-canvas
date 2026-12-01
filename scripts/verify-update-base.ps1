param(
    [Parameter(Mandatory)][string]$Installation,
    [Parameter(Mandatory)][string]$Inventory,
    [long]$StudioBytes,
    [string]$StudioHash
)
$ErrorActionPreference = 'Stop'
# Both inputs originate in the signed installer. Ignore the machine's module path.
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
function Get-InstalledPath([string]$Name) {
    $file = [IO.Path]::GetFullPath([IO.Path]::Combine($root, $Name))
    if (-not $file.StartsWith($root + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Invalid path' }
    $dir = [IO.Path]::GetDirectoryName($file)
    while ($dir -and $dirs.Add($dir)) {
        if ([IO.File]::GetAttributes('\\?\' + $dir) -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected directory link' }
        $dir = [IO.Path]::GetDirectoryName($dir)
    }
    $longPath = '\\?\' + $file
    if ([IO.File]::GetAttributes($longPath) -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected file link' }
    return $longPath
}
function Copy-Part([string]$Name, [IO.Stream]$OutputStream) {
    $part = [IO.File]::OpenRead([IO.Path]::Combine($PSScriptRoot, $Name))
    try { $part.CopyTo($OutputStream) } finally { $part.Dispose() }
}
function Restore-Studio([string]$Source) {
    if ($StudioHash -notmatch '^[0-9a-f]{64}$' -or $StudioBytes -le 0) { throw 'Invalid runtime recipe' }
    $path = [IO.Path]::Combine($PSScriptRoot, 'studio-ready.zip')
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($Source))
    try {
        # Deterministic, single-volume ZIPs have a 22-byte end record with no comment.
        $inputStream = $reader.BaseStream
        $inputStream.Position = $inputStream.Length - 22
        if ($reader.ReadUInt32() -ne 0x06054b50) { throw 'Invalid runtime ZIP' }
        $inputStream.Position = $inputStream.Length - 6
        $end = [long]$reader.ReadUInt32()
        if ($reader.ReadUInt16() -ne 0 -or $end -gt $inputStream.Length - 22 -or $end -lt $StudioBytes) {
            throw 'Invalid runtime range'
        }
        $inputStream.Position = $end - $StudioBytes
        $outputStream = [IO.File]::Open($path, [IO.FileMode]::CreateNew)
        try {
            Copy-Part 'studio-head.bin' $outputStream
            $buffer = [byte[]]::new(1024 * 1024)
            $remaining = $StudioBytes
            while ($remaining -gt 0) {
                $count = $inputStream.Read($buffer, 0, [int][Math]::Min([long]$buffer.Length, $remaining))
                if ($count -eq 0) { throw 'Truncated runtime range' }
                $outputStream.Write($buffer, 0, $count)
                $remaining -= $count
            }
            Copy-Part 'studio-tail.bin' $outputStream
            $outputStream.Position = 0
            if ([BitConverter]::ToString($sha.ComputeHash($outputStream)).Replace('-', '') -ne $StudioHash) {
                throw 'Reconstructed runtime digest mismatch'
            }
        } finally { $outputStream.Dispose() }
    } finally { $reader.Dispose() }
}
try {
    $root = [IO.Path]::GetFullPath($Installation).TrimEnd('\')
    if ($root -notmatch '^[A-Za-z]:\\') { throw 'Invalid installation root' }
    $dirs = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $sha = [Security.Cryptography.SHA256]::Create()
    foreach ($line in [IO.File]::ReadLines($Inventory)) {
        $parts = $line.Split([char]9)
        if ($parts.Length -ne 2 -or $parts[0] -notmatch '^[0-9a-f]{64}$') { throw 'Invalid inventory' }
        $stream = [IO.File]::OpenRead((Get-InstalledPath $parts[1]))
        try { $actual = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') } finally { $stream.Dispose() }
        if ($actual -ne $parts[0]) { throw 'Baseline mismatch' }
    }
    if ($StudioHash) { Restore-Studio (Get-InstalledPath 'huanggua-studio.zip') }
    exit 0
} catch { exit 2 }
