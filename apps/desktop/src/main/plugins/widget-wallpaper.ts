import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { liveSource } from './widget-live-source.js'

export interface Wallpaper {
  jpeg: string
  width: number
  height: number
  style: string
  origin?: { x: number; y: number }
}

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

// Only Windows wallpaper sources are accepted. No plugin paths or window IDs.
const thumbnailScript = String.raw`
$ErrorActionPreference = 'Stop'
$parent = [Diagnostics.Process]::GetProcessById(${process.pid})
$file = Join-Path $env:APPDATA 'Microsoft\Windows\Themes\TranscodedWallpaper'
function Get-Thumbnail {
  Add-Type -AssemblyName System.Drawing
  if (!$settings.Wallpaper) { return 'clear' }
  $style = if ($settings.TileWallpaper -eq '1') { 'tile' } else { [string]$settings.WallpaperStyle }
  $image = [Drawing.Image]::FromFile($file)
  try {
    foreach ($limit in 2560, 1920, 1280, 960, 640) {
      $ratio = [Math]::Min(1.0, $limit / [Math]::Max($image.Width, $image.Height))
      $bitmap = [Drawing.Bitmap]::new([Math]::Max(1,[int]($image.Width*$ratio)),[Math]::Max(1,[int]($image.Height*$ratio)))
      $stream = [IO.MemoryStream]::new()
      $graphics = [Drawing.Graphics]::FromImage($bitmap)
      try {
        $graphics.DrawImage($image, 0, 0, $bitmap.Width, $bitmap.Height)
        $bitmap.Save($stream,[Drawing.Imaging.ImageFormat]::Jpeg)
        if ($stream.Length -le 393216) {
          return ('{0}|{1}|{2}|{3}' -f $image.Width,$image.Height,$style,[Convert]::ToBase64String($stream.ToArray()))
        }
      } finally { $graphics.Dispose(); $bitmap.Dispose(); $stream.Dispose() }
    }
  } finally { $image.Dispose() }
  return 'clear'
}

$last = ''
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$clock = [Diagnostics.Stopwatch]::StartNew()
$probe = 0
$cap = $null
$misses = 0
$progressPreference = 'SilentlyContinue'
while (!$parent.HasExited) {
  $begin = $clock.ElapsedMilliseconds
  $delay = 3000
  try {
    if ($begin -ge $probe) {
      $live = Get-Process -Name wallpaper32,wallpaper64 -ErrorAction SilentlyContinue |
        Where-Object { $_.SessionId -eq $session } | Select-Object -First 1
      $probe = $begin + 3000
    }
    if ($live -and !$live.HasExited) {
      if (!$cap -or $live.Id -ne $sourceId) {
        if ($cap) { $cap.Dispose() }
        if ($last -ne 'live') { [Console]::Out.WriteLine('live'); $last = 'live' }
        if (!('AuroraWallpaper' -as [type])) {
          Add-Type -AssemblyName System.Drawing,System.Windows.Forms
          Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
${liveSource}
'@
        }
        $sourceId = $live.Id
        $misses = 0
        $cap = [AuroraWallpaper]::new($sourceId)
        $nextRead = 0
      }
      $live.Refresh()
      $cpu = $live.TotalProcessorTime.Ticks
      $delay = if ([Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus -eq 'Online') {125} else {334}
      if ($cap.Pending -or $cap.Idle -lt 3 -or $cpu -ne $previousCPU -or $begin -ge $nextRead) {
        $previousCPU = $cpu
        $nextRead = $begin + 5000
        $result = $cap.Read()
        if ($result -eq 'live') {
          $misses++
          $nextRead = 0
          if ($misses -lt 3) {
            $result = ''
          } else {
            $cap.Dispose()
            $cap = $null
            $delay = 3000
          }
        } else { $misses = 0 }
        if ($result) {
          [Console]::Out.WriteLine($result)
          $last = 'live'
        }
      }
      # 画面连续无变化（Idle >= 12）时进入低频保活，静态/暂停壁纸不每 500ms 重截一次。
      if ($cap -and $cap.Idle -ge 12) { $delay = 2000 }
      elseif ($cap -and $cap.Idle -ge 3) { $delay = 800 }
    } else {
      if ($cap) { $cap.Dispose(); $cap = $null }
      $settings = Get-ItemProperty 'HKCU:\Control Panel\Desktop'
      $key = '{0}|{1}|{2}|{3}' -f $settings.Wallpaper,$settings.WallpaperStyle,$settings.TileWallpaper,[IO.File]::GetLastWriteTimeUtc($file).Ticks
      if ($key -ne $last) {
        [Console]::Out.WriteLine((Get-Thumbnail))
        $last = $key
      }
    }
  } catch {
    if ($cap) { $cap.Dispose(); $cap = $null }
    [Console]::Out.WriteLine('clear')
    $last = ''
    $delay = 3000
  }
  [Console]::Out.Flush()
  $cost = [int]($clock.ElapsedMilliseconds - $begin)
  Start-Sleep -Milliseconds ([Math]::Max(3 * $cost, $delay - $cost))
}
if ($cap) { $cap.Dispose() }
`

export function parseWallpaper(line: string): Wallpaper | 'live' | undefined {
  if (line.trim() === 'live') return 'live'
  const [w, h, style, jpeg, left, top] = line.trim().split('|')
  const width = Number(w)
  const height = Number(h)
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    !style ||
    !jpeg ||
    jpeg.length > (style === 'frame' ? 262144 : 524288) ||
    !jpeg.startsWith('/9j/') ||
    !/^[\w+/]+=*$/.test(jpeg)
  )
    return
  const image: Wallpaper = { width, height, style, jpeg: 'data:image/jpeg;base64,' + jpeg }
  if (style === 'frame') {
    const x = Number(left),
      y = Number(top)
    if (!left || !top || !Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return
    image.origin = { x, y }
  }
  return image
}

export function wallpaperRect(image: Wallpaper, win: Rect, display: Rect, scale: number) {
  const { width, height, style } = image
  // Live frames and their window bounds are both in physical pixels.
  if (image.origin) {
    return {
      x: (image.origin.x - win.x) / scale,
      y: (image.origin.y - win.y) / scale,
      width: width / scale,
      height: height / scale,
      repeat: false,
      live: true,
    }
  }
  const repeat = style === 'tile'
  const ratio =
    repeat || style === '0'
      ? 1 / scale
      : style === '6'
        ? Math.min(display.width / width, display.height / height)
        : Math.max(display.width / width, display.height / height)
  const w = style === '2' ? display.width : width * ratio
  const h = style === '2' ? display.height : height * ratio
  return {
    x: display.x - win.x + (repeat ? 0 : (display.width - w) / 2),
    y: display.y - win.y + (repeat ? 0 : (display.height - h) / 2),
    width: w,
    height: h,
    repeat,
  }
}

/**
 * Span wallpapers are laid out on the physical virtual desktop. Mixed-DPI
 * monitors do not share one DIP scale, so map the physical crop back through
 * the target window's display scale only after positioning the image.
 */
export function spanWallpaperRect(
  image: Wallpaper,
  winPhysical: Rect,
  areaPhysical: Rect,
  scale: number,
) {
  const ratio = Math.max(areaPhysical.width / image.width, areaPhysical.height / image.height)
  const width = image.width * ratio
  const height = image.height * ratio
  return {
    x: (areaPhysical.x + (areaPhysical.width - width) / 2 - winPhysical.x) / scale,
    y: (areaPhysical.y + (areaPhysical.height - height) / 2 - winPhysical.y) / scale,
    width: width / scale,
    height: height / scale,
    repeat: false,
  }
}

// Snap to physical tiles so a short drag only repositions the cached image.
export function wallpaperRegion(windows: Rect[], previous?: Rect): Rect | undefined {
  if (!windows.length) return
  const lo = (v: number) => Math.floor((v - 32) / 64) * 64
  const hi = (v: number) => Math.ceil((v + 32) / 64) * 64
  const x = lo(Math.min(...windows.map((r) => r.x)))
  const y = lo(Math.min(...windows.map((r) => r.y)))
  const right = hi(Math.max(...windows.map((r) => r.x + r.width)))
  const bottom = hi(Math.max(...windows.map((r) => r.y + r.height)))
  const width = right - x
  const height = bottom - y
  if (
    previous &&
    previous.width <= width + 64 &&
    previous.height <= height + 64 &&
    windows.every(
      (r) =>
        r.x >= previous.x &&
        r.y >= previous.y &&
        r.x + r.width <= previous.x + previous.width &&
        r.y + r.height <= previous.y + previous.height,
    )
  )
    return previous
  return { x, y, width, height }
}

// Stay below the Windows command line limit even with the embedded C# source.
export const wallpaperCommand = Buffer.from(
  thumbnailScript.replace(/^[ \t]+/gm, ''),
  'utf16le',
).toString('base64')

// One observer per desktop, only while there are visible glass widgets.
export function watchWallpaper(
  onChange: (image?: Wallpaper | 'live') => void,
  onClose?: () => void,
  spawnProcess: typeof spawn = spawn,
) {
  const child = spawnProcess(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', wallpaperCommand],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] },
  )
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let stopped = false
  lines.on('line', (line) => {
    if (stopped) return
    const trimmed = line.trim()
    // 忽略 PowerShell 非协议杂行，避免误传 undefined 把当前有效壁纸清掉。
    if (trimmed === '' || trimmed === 'live' || trimmed === 'clear' || trimmed.includes('|')) {
      onChange(parseWallpaper(line))
    }
  })
  const closed = () => {
    if (stopped) return
    stopped = true
    lines.close()
    onClose?.()
  }
  child.once('error', closed)
  child.once('close', closed)
  child.stdin.on('error', () => child.kill())
  let previous: Rect | undefined
  return {
    update(windows: Rect[]) {
      const next = wallpaperRegion(windows, previous)
      if (!stopped && next && next !== previous) {
        previous = next
        child.stdin.write([next.x, next.y, next.width, next.height].join(',') + '\n')
      }
    },
    stop() {
      stopped = true
      lines.close()
      child.kill()
    },
  }
}
