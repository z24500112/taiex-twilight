# Rebuild the checked-in favicon assets on Windows; no extra image libraries required.
# The four gold candles reuse the website/mail brand mark, scaled for small icons.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$assetDirectory = Join-Path (Split-Path $PSScriptRoot -Parent) 'web/public'
New-Item -ItemType Directory -Path $assetDirectory -Force | Out-Null
$navy = [System.Drawing.ColorTranslator]::FromHtml('#111e30')
$gold = [System.Drawing.ColorTranslator]::FromHtml('#dec18c')
$candles = @(
    @{ X = 10; Y = 32; Height = 16 },
    @{ X = 22; Y = 22; Height = 24 },
    @{ X = 34; Y = 25; Height = 24 },
    @{ X = 46; Y = 12; Height = 36 }
)

function New-RoundedRectangle([single]$X, [single]$Y, [single]$Width, [single]$Height, [single]$Radius) {
    $path = [System.Drawing.Drawing2D.GraphicsPath]::new()
    $diameter = $Radius * 2
    $path.AddArc($X, $Y, $diameter, $diameter, 180, 90)
    $path.AddArc(($X + $Width - $diameter), $Y, $diameter, $diameter, 270, 90)
    $path.AddArc(($X + $Width - $diameter), ($Y + $Height - $diameter), $diameter, $diameter, 0, 90)
    $path.AddArc($X, ($Y + $Height - $diameter), $diameter, $diameter, 90, 90)
    $path.CloseFigure()
    return ,$path
}

function Get-IconPng([int]$Size, [bool]$SquareBackground = $false) {
    $canvas = [System.Drawing.Bitmap]::new(($Size * 4), ($Size * 4))
    $graphics = [System.Drawing.Graphics]::FromImage($canvas)
    $background = [System.Drawing.SolidBrush]::new($navy)
    $body = [System.Drawing.SolidBrush]::new($gold)
    $wick = [System.Drawing.SolidBrush]::new([System.Drawing.Color]::FromArgb(166, $gold))
    $output = [System.Drawing.Bitmap]::new($Size, $Size)
    $resizer = [System.Drawing.Graphics]::FromImage($output)
    $stream = [System.IO.MemoryStream]::new()
    try {
        $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $graphics.ScaleTransform(($Size * 4 / 64.0), ($Size * 4 / 64.0))
        if ($SquareBackground) {
            # iOS applies its own corner mask to the opaque touch icon.
            $graphics.Clear($navy)
        } else {
            $shape = New-RoundedRectangle 0 0 64 64 12
            try { $graphics.FillPath($background, $shape) } finally { $shape.Dispose() }
        }
        foreach ($candle in $candles) {
            $graphics.FillRectangle($wick, [single]($candle.X + 3), [single]($candle.Y - 6), [single]2, [single]($candle.Height + 12))
            $shape = New-RoundedRectangle $candle.X $candle.Y 8 $candle.Height 1.5
            try { $graphics.FillPath($body, $shape) } finally { $shape.Dispose() }
        }
        $resizer.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $resizer.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $resizer.DrawImage($canvas, [System.Drawing.Rectangle]::new(0, 0, $Size, $Size))
        $output.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
        return ,$stream.ToArray()
    } finally {
        $stream.Dispose(); $resizer.Dispose(); $output.Dispose()
        $wick.Dispose(); $body.Dispose(); $background.Dispose(); $graphics.Dispose(); $canvas.Dispose()
    }
}

$svg = [System.Text.StringBuilder]::new()
[void]$svg.AppendLine('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">')
[void]$svg.AppendLine('  <rect width="64" height="64" rx="12" fill="#111e30"/>')
foreach ($candle in $candles) {
    [void]$svg.AppendLine(('  <rect x="{0}" y="{1}" width="2" height="{2}" fill="#dec18c" opacity="0.65"/>' -f ($candle.X + 3), ($candle.Y - 6), ($candle.Height + 12)))
    [void]$svg.AppendLine(('  <rect x="{0}" y="{1}" width="8" height="{2}" rx="1.5" fill="#dec18c"/>' -f $candle.X, $candle.Y, $candle.Height))
}
[void]$svg.AppendLine('</svg>')
[System.IO.File]::WriteAllText((Join-Path $assetDirectory 'favicon.svg'), $svg.ToString(), [System.Text.UTF8Encoding]::new($false))
[System.IO.File]::WriteAllBytes((Join-Path $assetDirectory 'apple-touch-icon.png'), (Get-IconPng 180 $true))

# A multi-resolution ICO with PNG payloads keeps the small and high-DPI variants crisp.
$sizes = @(16, 32, 48)
$images = @($sizes | ForEach-Object { ,(Get-IconPng $_) })
$iconStream = [System.IO.MemoryStream]::new()
$writer = [System.IO.BinaryWriter]::new($iconStream)
try {
    $writer.Write([uint16]0); $writer.Write([uint16]1); $writer.Write([uint16]$sizes.Count)
    $offset = 6 + 16 * $sizes.Count
    for ($i = 0; $i -lt $sizes.Count; $i++) {
        $writer.Write([byte]$sizes[$i]); $writer.Write([byte]$sizes[$i])
        $writer.Write([byte]0); $writer.Write([byte]0)
        $writer.Write([uint16]1); $writer.Write([uint16]32)
        $writer.Write([uint32]$images[$i].Length); $writer.Write([uint32]$offset)
        $offset += $images[$i].Length
    }
    foreach ($imageBytes in $images) { $writer.Write([byte[]]$imageBytes) }
    $writer.Flush()
    [System.IO.File]::WriteAllBytes((Join-Path $assetDirectory 'favicon.ico'), $iconStream.ToArray())
} finally {
    $writer.Dispose(); $iconStream.Dispose()
}
Write-Output 'Generated favicon.svg, favicon.ico (16/32/48), and apple-touch-icon.png (180).'
