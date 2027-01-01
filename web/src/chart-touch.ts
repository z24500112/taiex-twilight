import {useEffect,useRef,type RefObject} from 'react'
import {dragWindow,pinchWindow,type NavigationWindow} from './chart-navigation.ts'

interface Options {
  enabled?:boolean
  view:NavigationWindow
  /** Where the candles are, across the element. */
  bounds:(width:number)=>{left:number;right:number}
  /** false: the whole day is on screen, and a finger that moves picks a time. */
  pan?:boolean
  change:(view:NavigationWindow)=>void
  /** A finger held still, and then moved: the candle under it, 0 to 1 across. */
  pick:(at:number)=>void
  tap:(at:number)=>void
}
const held=320,moved=8

/** A phone's fingers on the charts: sideways goes through the days, two zoom,
 *  one held picks a day and a tap picks or lets go. Up and down scrolls the
 *  page. A mouse is left to useChartNavigation. */
export function useChartTouch(ref:RefObject<HTMLElement|null>,options:Options) {
  const latest=useRef(options);latest.current=options
  useEffect(()=>{
    const node=ref.current
    if (!node||options.enabled===false) return
    const fingers=new Map<number,{x:number;y:number}>()
    type Mode='idle'|'pan'|'pick'|'pinch'|'scroll'
    let mode:Mode='idle',view=latest.current.view,x0=0,y0=0,apart=1,middle=0,timer=0,frame=0,quiet=0,glide=0
    let next:NavigationWindow|null=null,trail:{x:number;t:number}[]=[]
    const plot=()=>{const r=node.getBoundingClientRect(),b=latest.current.bounds(r.width);return {left:r.left+b.left,width:Math.max(1,b.right-b.left)}}
    const across=(x:number)=>{const p=plot();return Math.max(0,Math.min(.999999,(x-p.left)/p.width))}
    const show=(v:NavigationWindow)=>{next=v;if(!frame)frame=requestAnimationFrame(()=>{frame=0;if(next){const v=next;next=null;if(v.start!==latest.current.view.start||v.count!==latest.current.view.count)latest.current.change(v)}})}
    const stop=()=>{clearTimeout(timer);timer=0}
    const still=()=>{cancelAnimationFrame(glide);glide=0}
    const both=()=>{const [a,b]=[...fingers.values()];return {apart:Math.max(20,Math.hypot(a.x-b.x,a.y-b.y)),middle:(a.x+b.x)/2}}
    const foreign=(e:Event)=>!!(e.target as Element|null)?.closest?.('button,select,input,a,summary,[data-no-touch]')
    function begin(x:number,y:number) {mode='idle';view=latest.current.view;x0=x;y0=y;trail=[{x,t:performance.now()}]}
    function down(e:PointerEvent) {
      if (e.pointerType!=='touch'||foreign(e)||!latest.current.view.total) return
      still();fingers.set(e.pointerId,{x:e.clientX,y:e.clientY})
      if (fingers.size===1) {
        begin(e.clientX,e.clientY)
        timer=window.setTimeout(()=>{timer=0;if(mode==='idle'){mode='pick';latest.current.pick(across(x0))}},held)
      } else if (fingers.size===2&&latest.current.pan!==false) {
        stop();mode='pinch';view=latest.current.view;({apart,middle}=both());middle=across(middle)
      }
    }
    function move(e:PointerEvent) {
      const finger=fingers.get(e.pointerId)
      if (!finger) return
      finger.x=e.clientX;finger.y=e.clientY
      if (mode==='pinch') {if(fingers.size>1){const b=both();show(pinchWindow(view,middle,across(b.middle),b.apart/apart))}return}
      const dx=e.clientX-x0,dy=e.clientY-y0
      if (mode==='idle') {
        if (Math.abs(dy)>moved&&Math.abs(dy)>Math.abs(dx)) {stop();mode='scroll';return}
        if (Math.abs(dx)<=moved) return
        stop();mode=latest.current.pan===false?'pick':'pan'
        try {node!.setPointerCapture(e.pointerId)} catch {/* The finger is off already. */}
      }
      if (mode==='pick') latest.current.pick(across(e.clientX))
      else if (mode==='pan') {
        trail.push({x:e.clientX,t:performance.now()});if(trail.length>6)trail.shift()
        show(dragWindow(view,dx,plot().width))
      }
    }
    function up(e:PointerEvent) {
      if (!fingers.delete(e.pointerId)) return
      stop();quiet=performance.now()+600
      if (fingers.size) {const [rest]=fingers.values();begin(rest.x,rest.y);mode=fingers.size>1?'pinch':'pan';return}
      if (e.type==='pointerup') {
        if (mode==='idle') latest.current.tap(across(e.clientX))
        else if (mode==='pan') {
          // It runs on a little, as a page does that was let go in motion.
          const from=trail[0],span=performance.now()-from.t
          let speed=span>0&&performance.now()-trail[trail.length-1].t<60?(e.clientX-from.x)/span:0,at=e.clientX-x0,then=performance.now()
          if (Math.abs(speed)>.25) {
            const on=()=>{
              const t=performance.now(),gone=t-then;then=t
              at+=speed*gone;speed*=Math.exp(-gone/180);show(dragWindow(view,at,plot().width))
              glide=Math.abs(speed)>.03?requestAnimationFrame(on):0
            }
            glide=requestAnimationFrame(on)
          }
        }
      }
      mode='idle'
    }
    // The browser would scroll the page or go back a page with the same finger.
    const keep=(e:TouchEvent)=>{if(e.cancelable&&(mode==='pan'||mode==='pick'||mode==='pinch'))e.preventDefault()}
    // What a tap does is done: the click the browser makes of it is not another.
    const click=(e:MouseEvent)=>{if(performance.now()<quiet&&!foreign(e)){e.preventDefault();e.stopPropagation()}}
    const menu=(e:Event)=>{if(fingers.size)e.preventDefault()}
    node.addEventListener('pointerdown',down);node.addEventListener('pointermove',move)
    node.addEventListener('pointerup',up);node.addEventListener('pointercancel',up)
    node.addEventListener('touchmove',keep,{passive:false});node.addEventListener('click',click,true);node.addEventListener('contextmenu',menu)
    return ()=>{
      stop();still();if(frame)cancelAnimationFrame(frame)
      node.removeEventListener('pointerdown',down);node.removeEventListener('pointermove',move)
      node.removeEventListener('pointerup',up);node.removeEventListener('pointercancel',up)
      node.removeEventListener('touchmove',keep);node.removeEventListener('click',click,true);node.removeEventListener('contextmenu',menu)
    }
  },[ref,options.enabled])
}
