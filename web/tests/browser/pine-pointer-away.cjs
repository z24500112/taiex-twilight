// The pointer off the chart, and nothing left that it brought out: the buttons of
// the pane it was in (up, down, collapse, maximize) and of the price scale. A
// screenshot taken while they are still there has them on the chart. Those of a
// collapsed or maximized pane (`vela-pc-on`) stay.
async function pointerAway(page,canvas,limit=10_000) {
  const until=Date.now()+limit
  for(let again=false;;again=true){
    // Where a dialog over the chart has just closed, the chart now and then hears
    // of no pointer that leaves: one that comes and goes tells it.
    if(again){
      const box=await canvas.boundingBox()
      await page.mouse.move(box.x+box.width/2,box.y+box.height/3)
    }
    await page.mouse.move(4,4)
    await page.mouse.move(3,3)
    const left=await canvas.evaluate(async root=>{
      // What a pointer event changes is drawn by the frame after next.
      for(let i=0;i<2;i++)await new Promise(requestAnimationFrame)
      return [...root.querySelectorAll('.vela-pc-btn:not(.vela-pc-on),.vela-axis-btn')]
        .filter(button=>button.checkVisibility({visibilityProperty:true,opacityProperty:true})).map(button=>button.title||button.className)
    })
    if(!left.length)return
    if(Date.now()>until)throw Error('Buttons of the chart stay behind the pointer: '+left.join(', '))
  }
}
module.exports={pointerAway}
