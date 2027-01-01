import { useEffect, useRef, useState, type RefObject } from 'react'
import { brushWindow, horizontalDrag, zoomWindow, type NavigationWindow } from '../chart-navigation'

interface Options {
  enabled?: boolean
  /** false: a finger is useChartTouch's. */
  touch?: boolean
  keys: string[]
  label?: (key: string) => string
  valid?: (start: number, count: number) => boolean
  begin?: () => void
  view: NavigationWindow
  bounds: (width: number, height: number) => { left: number; right: number; top: number; bottom: number }
  change: (view: NavigationWindow, zoom: boolean) => void
}
// Intercept browser zoom only for Ctrl + wheel over the price plot.
export function useChartNavigation(ref: RefObject<HTMLElement | null>, options: Options) {
  const latest = useRef(options), blocked = useRef(false), clickUntil = useRef(0), hoverUntil = useRef(0)
  const history = useRef<{first:string;last:string}[]>([])
  const [canBack,setCanBack] = useState(false)
  function remember(view:NavigationWindow) {
    const keys=latest.current.keys
    if(keys[view.start]&&keys[view.start+view.count-1]) history.current.push({first:keys[view.start],last:keys[view.start+view.count-1]})
    if(history.current.length>30)history.current.shift()
    setCanBack(history.current.length>0)
  }
  function back() {
    const saved=history.current.pop();setCanBack(history.current.length>0)
    if(!saved)return
    const keys=latest.current.keys, a=keys.findIndex(k=>k>=saved.first), after=keys.findIndex(k=>k>saved.last)
    if(a<0)return
    latest.current.change({total:keys.length,start:a,count:Math.max(1,(after<0?keys.length:after)-a)},true)
  }
  latest.current = options
  useEffect(() => {
    const node = ref.current
    if (!node || options.enabled === false) return
    let drag: { id: number; x: number; y: number; view: NavigationWindow; width: number; fraction:number; active: boolean } | null = null
    const overlay=document.createElement('div')
    overlay.className='candle-brush';overlay.hidden=true;overlay.setAttribute('aria-hidden','true');node.append(overlay)
    let frame = 0, pending: { view: NavigationWindow; zoom: boolean } | null = null
    let wheelView: NavigationWindow | null = null, wheelAt = 0, wheelDelta = 0
    function flush() { frame = 0; if (pending) { latest.current.change(pending.view, pending.zoom); pending = null } }
    function submit(view: NavigationWindow, zoom: boolean) { pending = { view, zoom }; if (!frame) frame = requestAnimationFrame(flush) }
    function hit(e: { clientX: number; clientY: number }) {
      const r = node!.getBoundingClientRect(), b = latest.current.bounds(r.width, r.height)
      const x = e.clientX - r.left, y = e.clientY - r.top
      return x >= b.left && x < b.right && y >= b.top && y < b.bottom ? { fraction: (x-b.left)/Math.max(1,b.right-b.left), width: b.right-b.left } : null
    }
    function down(e: PointerEvent) {
      if (latest.current.touch === false && e.pointerType === 'touch') return
      if (!e.isPrimary || e.button !== 0 || e.ctrlKey || e.metaKey || latest.current.view.total === 0) return
      const p = hit(e); if (!p) return
      clickUntil.current = 0; wheelView = null
      drag = { id:e.pointerId,x:e.clientX,y:e.clientY,view:latest.current.view,width:p.width,fraction:p.fraction,active:false }
    }
    function move(e: PointerEvent) {
      if (!drag || e.pointerId !== drag.id) return
      const dx=e.clientX-drag.x,dy=e.clientY-drag.y
      if (!drag.active) {
        if (e.pointerType === 'touch' && Math.abs(dy)>6 && Math.abs(dy)>Math.abs(dx)) { drag=null;return }
        if (!horizontalDrag(dx,dy)) return
        drag.active=true;blocked.current=true;latest.current.begin?.();node!.setPointerCapture(e.pointerId);node!.dataset.dragging='true'
      }
      e.preventDefault();e.stopPropagation()
      const rect=node!.getBoundingClientRect(), bounds=latest.current.bounds(rect.width,rect.height)
      const from=drag.fraction,to=Math.max(0,Math.min(1,from+dx/drag.width)), range=brushWindow(drag.view,from,to)
      overlay.hidden=false
      Object.assign(overlay.style,{left:bounds.left+Math.min(from,to)*drag.width+'px',top:bounds.top+'px',width:Math.max(1,Math.abs(to-from)*drag.width)+'px',height:bounds.bottom-bounds.top+'px'})
      const label=latest.current.label||((k:string)=>k)
      overlay.textContent=label(latest.current.keys[range.start])+' — '+label(latest.current.keys[range.start+range.count-1])
    }
    function finish(e: PointerEvent) {
      // Touch starts with implicit capture on the SVG/canvas child. Transferring
      // capture to the wrapper emits a bubbling loss for that old owner.
      if(e.type==='lostpointercapture'&&e.target!==node)return
      if (!drag || e.pointerId!==drag.id) return
      const old=drag,active=drag.active;drag=null;overlay.hidden=true;blocked.current=false;delete node!.dataset.dragging
      if(node!.hasPointerCapture(e.pointerId))node!.releasePointerCapture(e.pointerId)
      if(active){
        if(e.type==='pointerup'){
          const next=brushWindow(old.view,old.fraction,old.fraction+(e.clientX-old.x)/old.width)
          if(latest.current.valid?.(next.start,next.count)!==false){remember(old.view);latest.current.change(next,true)}
        }
        clickUntil.current=performance.now()+500;hoverUntil.current=performance.now()+120;if(frame)cancelAnimationFrame(frame);flush();e.stopPropagation()}
    }
    function cancel(e:KeyboardEvent){if(e.key!=='Escape'||!drag)return;const id=drag.id;drag=null;blocked.current=false;overlay.hidden=true;delete node!.dataset.dragging;clickUntil.current=performance.now()+500;if(node!.hasPointerCapture(id))node!.releasePointerCapture(id);e.preventDefault();e.stopPropagation()}
    function click(e: MouseEvent) { if(performance.now()<clickUntil.current){e.preventDefault();e.stopPropagation()} }
    function wheel(e: WheelEvent) {
      if (!e.ctrlKey || e.metaKey || !e.deltaY || !latest.current.view.total) return
      const p=hit(e);if(!p)return
      e.preventDefault();e.stopPropagation()
      const now=performance.now()
      if(now-wheelAt>180||!wheelView){wheelView=latest.current.view;remember(wheelView);latest.current.begin?.();wheelDelta=0}
      wheelAt=now;wheelDelta+=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?300:1)
      hoverUntil.current=now+180
      submit(zoomWindow(wheelView,p.fraction,wheelDelta),true)
    }
    document.addEventListener('keydown',cancel,true)
    node.addEventListener('pointerdown',down,true);node.addEventListener('pointermove',move,true)
    node.addEventListener('pointerup',finish,true);node.addEventListener('pointercancel',finish,true);node.addEventListener('lostpointercapture',finish,true)
    node.addEventListener('click',click,true);node.addEventListener('wheel',wheel,{passive:false,capture:true})
    return()=>{document.removeEventListener('keydown',cancel,true);overlay.remove();if(frame)cancelAnimationFrame(frame);const id=drag?.id;drag=null;pending=null;if(id!=null&&node.hasPointerCapture(id))node.releasePointerCapture(id);blocked.current=false;delete node.dataset.dragging
      node.removeEventListener('pointerdown',down,true);node.removeEventListener('pointermove',move,true)
      node.removeEventListener('pointerup',finish,true);node.removeEventListener('pointercancel',finish,true);node.removeEventListener('lostpointercapture',finish,true)
      node.removeEventListener('click',click,true);node.removeEventListener('wheel',wheel,true)}
  },[ref,options.enabled])
  return { canBack, back, suppressHover:()=>blocked.current||performance.now()<hoverUntil.current, suppressClick:()=>blocked.current||performance.now()<clickUntil.current }
}
