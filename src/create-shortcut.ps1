# AntigravityQuotaBar — 產生高畫質專屬圖示 (.ico) 並建立桌面一鍵修復捷徑
[CmdletBinding()]
param(
    [string]$ProjectRoot = '',
    [string]$ShortcutName = 'Antigravity 用量監控與中文化修復.lnk',
    [switch]$SkipShortcut
)

$ErrorActionPreference = 'Stop'
if (-not $ProjectRoot) {
    $ProjectRoot = Split-Path -Parent $PSScriptRoot
}
Add-Type -AssemblyName System.Drawing

function New-RoundedRectPath {
    param(
        [float]$X, [float]$Y, [float]$W, [float]$H, [float]$R
    )
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $R * 2
    $path.AddArc($X, $Y, $d, $d, 180, 90)
    $path.AddArc($X + $W - $d, $Y, $d, $d, 270, 90)
    $path.AddArc($X + $W - $d, $Y + $H - $d, $d, $d, 0, 90)
    $path.AddArc($X, $Y + $H - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Render-IconBitmap {
    param([int]$Size)

    $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
    $g.Clear([System.Drawing.Color]::Transparent)

    $pad = [float]($Size * 0.06)
    $box = [float]($Size - $pad * 2)
    $rad = [float]($Size * 0.22)

    # 深藍靛色漸層圓角底板
    $bgPath = New-RoundedRectPath -X $pad -Y $pad -W $box -H $box -R $rad
    $bgRect = New-Object System.Drawing.RectangleF($pad, $pad, $box, $box)
    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        $bgRect,
        [System.Drawing.Color]::FromArgb(255, 22, 34, 62),
        [System.Drawing.Color]::FromArgb(255, 11, 18, 34),
        45.0
    )
    $g.FillPath($bgBrush, $bgPath)

    # 細緻外框高光
    $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(120, 96, 165, 250), [Math]::Max(1.2, $Size * 0.02))
    $g.DrawPath($borderPen, $bgPath)

    # 儀表板圓環軌道（代表模型配額量表）
    $ringMargin = [float]($Size * 0.19)
    $ringSize = [float]($Size - $ringMargin * 2)
    $ringRect = New-Object System.Drawing.RectangleF($ringMargin, $ringMargin, $ringSize, $ringSize)
    $stroke = [Math]::Max(2.2, [float]($Size * 0.088))

    $trackPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(65, 255, 255, 255), $stroke)
    $trackPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $trackPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $g.DrawArc($trackPen, $ringRect, 135, 270)

    # 翡翠綠→青藍漸層配額進度弧線（以完整畫布矩形作漸層避免筆劃外緣 Tile 折返瑕疵）
    $arcBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        $bgRect,
        [System.Drawing.Color]::FromArgb(255, 52, 211, 153),
        [System.Drawing.Color]::FromArgb(255, 56, 189, 248),
        0.0
    )
    $arcBrush.WrapMode = [System.Drawing.Drawing2D.WrapMode]::TileFlipXY
    $arcPen = New-Object System.Drawing.Pen($arcBrush, $stroke)
    $arcPen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $arcPen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $g.DrawArc($arcPen, $ringRect, 135, 215)

    # 中央清晰「繁」字標記（大尺寸顯示字樣，極小尺寸 16px 改用青綠核心點避免糊化）
    if ($Size -ge 32) {
        $fontSize = [float]($Size * 0.30)
        $font = New-Object System.Drawing.Font('Microsoft JhengHei UI', $fontSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
        $sf = New-Object System.Drawing.StringFormat
        $sf.Alignment = [System.Drawing.StringAlignment]::Center
        $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
        $textRect = New-Object System.Drawing.RectangleF(0, [float]($Size * 0.03), $Size, $Size)
        $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 244, 247, 255))
        $g.DrawString('繁', $font, $textBrush, $textRect, $sf)
        $font.Dispose()
        $sf.Dispose()
        $textBrush.Dispose()
    } else {
        $dotR = [float]($Size * 0.16)
        $dotBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 52, 211, 153))
        $g.FillEllipse($dotBrush, ($Size / 2) - $dotR, ($Size / 2) - $dotR, $dotR * 2, $dotR * 2)
        $dotBrush.Dispose()
    }

    # 右下角修復小圓徽章（青綠點）
    $badgeD = [float]($Size * 0.17)
    $badgeX = [float]($Size * 0.72)
    $badgeY = [float]($Size * 0.72)
    $badgeBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 52, 211, 153))
    $g.FillEllipse($badgeBrush, $badgeX, $badgeY, $badgeD, $badgeD)

    $badgeBrush.Dispose()
    $arcPen.Dispose()
    $arcBrush.Dispose()
    $trackPen.Dispose()
    $borderPen.Dispose()
    $bgBrush.Dispose()
    $bgPath.Dispose()
    $g.Dispose()
    return $bmp
}

function Write-MultiSizeIco {
    param(
        [string]$IcoPath,
        [int[]]$Sizes = @(256, 64, 48, 32, 16),
        [string]$PreviewPngPath = ''
    )

    $pngEntries = @()
    foreach ($sz in $Sizes) {
        $bmp = Render-IconBitmap -Size $sz
        $ms = New-Object System.IO.MemoryStream
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $bytes = $ms.ToArray()
        if ($sz -eq 256 -and $PreviewPngPath) {
            [System.IO.File]::WriteAllBytes($PreviewPngPath, $bytes)
        }
        $pngEntries += @{ Size = $sz; Bytes = $bytes }
        $ms.Dispose()
        $bmp.Dispose()
    }

    $out = New-Object System.IO.MemoryStream
    $bw = New-Object System.IO.BinaryWriter($out)
    # ICONDIR header
    $bw.Write([UInt16]0)
    $bw.Write([UInt16]1)
    $bw.Write([UInt16]$pngEntries.Count)

    $offset = 6 + (16 * $pngEntries.Count)
    foreach ($e in $pngEntries) {
        $dim = if ($e.Size -ge 256) { [byte]0 } else { [byte]$e.Size }
        $bw.Write($dim)          # width
        $bw.Write($dim)          # height
        $bw.Write([byte]0)       # color count
        $bw.Write([byte]0)       # reserved
        $bw.Write([UInt16]1)     # planes
        $bw.Write([UInt16]32)    # bit count
        $bw.Write([UInt32]$e.Bytes.Length)
        $bw.Write([UInt32]$offset)
        $offset += $e.Bytes.Length
    }
    foreach ($e in $pngEntries) {
        $bw.Write($e.Bytes)
    }
    $bw.Flush()
    [System.IO.File]::WriteAllBytes($IcoPath, $out.ToArray())
    $bw.Dispose()
    $out.Dispose()
}

$assetsDir = Join-Path $ProjectRoot 'assets'
New-Item -ItemType Directory -Path $assetsDir -Force | Out-Null

$icoProjectPath = Join-Path $assetsDir 'agy-quota-repair.ico'
$previewPngPath = Join-Path $assetsDir 'agy-quota-repair-preview.png'
Write-MultiSizeIco -IcoPath $icoProjectPath -PreviewPngPath $previewPngPath

# 同步一份圖示至本機 C 槽 LOCALAPPDATA，確保雲端硬碟尚未掛載完時桌面圖示也立即顯示
$localIconDir = Join-Path $env:LOCALAPPDATA 'AntigravityQuotaBar'
New-Item -ItemType Directory -Path $localIconDir -Force | Out-Null
$localIconPath = Join-Path $localIconDir 'agy-quota-repair.ico'
Copy-Item -LiteralPath $icoProjectPath -Destination $localIconPath -Force

Write-Output "ICON_CREATED: $icoProjectPath"
Write-Output "ICON_LOCAL:   $localIconPath"
Write-Output "PREVIEW_PNG:  $previewPngPath"

if (-not $SkipShortcut) {
    $desktopDir = [Environment]::GetFolderPath('Desktop')
    $shortcutPath = Join-Path $desktopDir $ShortcutName
    $targetBat = Join-Path $ProjectRoot '點兩下修復中文化與用量監控.bat'

    $ws = New-Object -ComObject WScript.Shell
    $sc = $ws.CreateShortcut($shortcutPath)
    $sc.TargetPath = $targetBat
    $sc.WorkingDirectory = $ProjectRoot
    $sc.IconLocation = "$localIconPath,0"
    $sc.Description = '一鍵修復 Antigravity 台灣繁體中文化與右上角零耗費模型用量監控'
    $sc.Save()

    Write-Output "SHORTCUT_CREATED: $shortcutPath"
    Write-Output "SHORTCUT_TARGET:  $targetBat"
}
