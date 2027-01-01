export interface NavigationWindow { start: number; count: number; total: number }
export function navigationWindow(total: number, start: number, count: number): NavigationWindow {
  const available = Math.max(0, total)
  const size = Math.min(available, Math.max(Math.min(1, available), Math.round(count)))
  return { total: available, start: Math.max(0, Math.min(available - size, Math.round(start))), count: size }
}
export function dragWindow(view: NavigationWindow, deltaX: number, plotWidth: number): NavigationWindow {
  return navigationWindow(view.total, view.start - deltaX / Math.max(1, plotWidth) * view.count, view.count)
}
export function zoomWindow(view: NavigationWindow, fraction: number, delta: number): NavigationWindow {
  const ratio = Math.max(0, Math.min(1, fraction))
  const count = Math.min(view.total, Math.max(Math.min(10, view.total), Math.round(view.count * Math.exp(Math.max(-500, Math.min(500, delta)) * .002))))
  return navigationWindow(view.total, view.start + ratio * (view.count - count), count)
}
/** Two fingers: what was under the middle of them (from) stays there as it moves
 *  (to), and as many fewer candles are shown as they were drawn apart. */
export function pinchWindow(view: NavigationWindow, from: number, to: number, scale: number): NavigationWindow {
  const count = Math.min(view.total, Math.max(Math.min(10, view.total), Math.round(view.count / Math.max(.05, scale))))
  return navigationWindow(view.total, view.start + from * view.count - to * count, count)
}
export function horizontalDrag(dx: number, dy: number): boolean {
  return Math.abs(dx) > 6 && Math.abs(dx) > Math.abs(dy)
}
export function brushWindow(view: NavigationWindow, from: number, to: number): NavigationWindow {
  const at = (v: number) => Math.max(0, Math.min(view.count - 1, Math.floor(v * view.count)))
  const a = at(from), b = at(to)
  return navigationWindow(view.total, view.start + Math.min(a, b), Math.abs(b - a) + 1)
}
