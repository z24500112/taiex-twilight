type TradeBar = {
  openTime:number
  closeTime:number
  auctionCloseTime?:number
  observedCloseTime?:number
  firstTrade?:number
  lastTrade?:number
  atSessionClose?:boolean
  forming?:boolean
}

// Pick the interval of available, fully contained tick candles. Pine time
// stays the recorded millisecond. A session's execution ordinals distinguish
// equal timestamps when both contexts come from the same instrument's tape.
export function tickRange(parent:TradeBar, rows:TradeBar[], sameTape:boolean):[number,number] {
  const indexed=sameTape && parent.firstTrade!=null
  const end=parent.auctionCloseTime??parent.observedCloseTime??parent.closeTime
  function boundary(after:boolean) {
    let lo=0,hi=rows.length
    while(lo<hi){
      const mid=(lo+hi)>>>1, row=rows[mid]
      const edge=after?end:parent.openTime
      let before=row.openTime<edge
      if(row.openTime===edge){
        if(indexed)before=after ? row.firstTrade!<=parent.lastTrade! : row.firstTrade!<parent.firstTrade!
        else before=!!row.atSessionClose
      }
      if(before)lo=mid+1
      else hi=mid
    }
    return lo
  }
  const from=boundary(false)
  let to=boundary(true)
  while(to>from){
    const last=rows[to-1]
    if(last.forming && !parent.forming || (last.observedCloseTime??last.closeTime)>end)to--
    else break
  }
  return [from,to]
}
