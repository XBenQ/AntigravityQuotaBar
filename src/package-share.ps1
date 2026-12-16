# AntigravityQuotaBar — 乾淨分享包一鍵打包腳本（自動排除個人對話紀錄與大型備份）
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$PkgPath = Join-Path $ProjectRoot 'package.json'
$Pkg = Get-Content -LiteralPath $PkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$Version = [string]$Pkg.version
if (-not $Version) { $Version = '1.5.0' }

$ReleaseDir = Join-Path $ProjectRoot 'release'
New-Item -ItemType Directory -Path $ReleaseDir -Force | Out-Null

$StageParent = Join-Path ([System.IO.Path]::GetTempPath()) ("agy-share-stage-" + [Guid]::NewGuid().ToString('N').Substring(0, 8))
$PackageFolderName = "AntigravityQuotaBar_v$Version"
$StageRoot = Join-Path $StageParent $PackageFolderName
$ZipPath = Join-Path $ReleaseDir "${PackageFolderName}_分享包.zip"

New-Item -ItemType Directory -Path $StageRoot -Force | Out-Null

try {
    # 只複製乾淨的程式碼、字典、圖示、手冊與批次檔，嚴格排除 data/ (個人對話紀錄)、backups/、logs 與測試暫存
    $IncludeFiles = @(
        '.gitignore',
        'AI_INSTALL_GUIDE.md',
        'LICENSE',
        'package.json',
        'README.md',
        'CHANGELOG.md',
        'THIRD_PARTY_NOTICES.md',
        '使用說明書_請先看我.txt',
        '點兩下修復中文化與用量監控.bat',
        '點兩下還原官方英文原版.bat',
        '點兩下建立桌面捷徑.bat'
    )
    foreach ($f in $IncludeFiles) {
        $src = Join-Path $ProjectRoot $f
        if (Test-Path -LiteralPath $src) {
            Copy-Item -LiteralPath $src -Destination (Join-Path $StageRoot $f) -Force
        }
    }

    $IncludeDirs = @('src', 'l10n', 'assets', 'test')
    foreach ($d in $IncludeDirs) {
        $srcDir = Join-Path $ProjectRoot $d
        if (Test-Path -LiteralPath $srcDir) {
            Copy-Item -LiteralPath $srcDir -Destination (Join-Path $StageRoot $d) -Recurse -Force
        }
    }

    # 確保不殘留任何系統暫存或紀錄檔
    Get-ChildItem -LiteralPath $StageRoot -Recurse -Force | Where-Object {
        $_.Name -match '\.(log|tmp|bak)$' -or $_.Name -eq 'Thumbs.db' -or $_.Name -eq '.DS_Store'
    } | Remove-Item -Force -ErrorAction SilentlyContinue

    if (Test-Path -LiteralPath $ZipPath) {
        Remove-Item -LiteralPath $ZipPath -Force
    }
    Compress-Archive -Path $StageRoot -DestinationPath $ZipPath -CompressionLevel Optimal -Force

    $zipInfo = Get-Item -LiteralPath $ZipPath
    Write-Output "SHARE_ZIP_CREATED: $ZipPath"
    Write-Output ("SHARE_ZIP_SIZE_MB: {0:N2} MB" -f ($zipInfo.Length / 1MB))
} finally {
    if (Test-Path -LiteralPath $StageParent) {
        Remove-Item -LiteralPath $StageParent -Recurse -Force -ErrorAction SilentlyContinue
    }
}
