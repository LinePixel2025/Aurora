import type { PluginWidgetMaterialEvent } from '@aurora/shared'

type Wallpaper = PluginWidgetMaterialEvent['wallpaper']
type Region = Exclude<Wallpaper, null | undefined | 'live'>

// One decoder, one replaceable pending frame. A geometry-only event refers to
// the most recently submitted crop, which may not be on screen yet.
export function widgetFrames<T>(
  decode: (src: string) => Promise<T>,
  present: (region: Wallpaper, image?: T) => void,
) {
  let pending: { region: Region; src: string } | undefined
  let decoding = false
  let ready = false
  let epoch = 0

  async function drain() {
    if (decoding) return
    decoding = true
    try {
      while (pending) {
        const frame = pending
        const source = epoch
        let image: T
        try {
          image = await decode(frame.src)
        } catch {
          if (frame === pending) pending = undefined
          continue
        }
        if (epoch !== source) continue
        if (pending === frame) {
          pending = undefined
          ready = true
        }
        present(frame.region, image)
      }
    } finally {
      decoding = false
    }
  }

  return (region: Wallpaper) => {
    if (!region || region === 'live') {
      epoch++
      pending = undefined
      ready = false
      present(region)
    } else if (region.jpeg) {
      ready = false
      pending = { region, src: region.jpeg }
      void drain()
    } else if (pending) {
      pending.region = region
    } else if (ready) present(region)
  }
}
