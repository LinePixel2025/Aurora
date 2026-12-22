export type Ink = 'normal' | 'medium' | 'strong'

// The center tint keeps the light theme above middle gray and the dark theme
// below it. Adjust ink strength instead of inverting it on the raw wallpaper.
export function inkForRegion(rgba: Uint8ClampedArray, dark: boolean, previous: Ink): Ink {
  const levels: number[] = []
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3]! < 128) continue
    const luma = (54 * rgba[i]! + 183 * rgba[i + 1]! + 19 * rgba[i + 2]!) / 256
    levels.push(dark ? luma : 255 - luma)
  }
  if (!levels.length) return 'medium'
  // Favor the least legible part of a mixed scene, ignoring isolated bright pixels.
  levels.sort((a, b) => a - b)
  const difficulty = levels[Math.floor(levels.length * 0.85)]!
  if (difficulty >= (previous === 'strong' ? 146 : 170)) return 'strong'
  if (difficulty >= (previous === 'normal' ? 94 : 70)) return 'medium'
  return 'normal'
}

export function inkStyle(ink: Ink, dark: boolean) {
  const index = ink === 'strong' ? 2 : ink === 'medium' ? 1 : 0
  const [primary, secondary, muted] = (
    dark
      ? [
          ['#fafbff', '#e1e6ef', '#cbd2de'],
          ['#ffffff', '#f0f4fa', '#e6ebf5'],
          ['#ffffff', '#ffffff', '#f9fbff'],
        ]
      : [
          ['#171b23', '#303846', '#485161'],
          ['#0c121e', '#1e2737', '#283449'],
          ['#040911', '#0b1422', '#101b2b'],
        ]
  )[index]!
  const glow = dark ? '0 4 12' : '255 255 255'
  const alpha = (dark ? [0.18, 0.42, 0.64] : [0.1, 0.21, 0.32])[index]
  return {
    '--text-primary': primary!,
    '--text-secondary': secondary!,
    '--text-muted': muted!,
    'text-shadow': `0 0 2px rgb(${glow} / ${alpha}), 0 0.5px 1px rgb(${glow} / ${alpha})`,
  }
}

// Only neutral type tokens are adapted. Preserve the plugin's semantic colors.
export function pageInkCss(ink: Ink, dark: boolean) {
  const style = inkStyle(ink, dark)
  return `body {
    --text-primary: ${style['--text-primary']};
    --text-secondary: ${style['--text-secondary']};
    --text-muted: ${style['--text-muted']};
    --text: var(--text-primary);
    --text-dim: var(--text-secondary);
    --muted: var(--text-muted);
  }
  body, button { text-shadow: ${style['text-shadow']}; }`
}
