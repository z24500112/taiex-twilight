// Price, navigation, volume, tooltip and cursor geometry share one source.
// The line chart retains its original layout.
import {chartHorizontalBounds} from './volume.ts'
export function intradayLayout(line:boolean,ratio=true,volume=true,volumeHeight=150,readoutHeight=82) {
 return line
  ? {height:420,left:12,right:65,priceTop:25,priceHeight:420*.57,sliderTop:395,controlsTop:0,volumeReadoutTop:420*.64,volumeTop:420*.70,volumeHeight:420*.15}
  : {height:volume?366+readoutHeight+volumeHeight+30:366,...chartHorizontalBounds(ratio),priceTop:25,priceHeight:240,sliderTop:284,controlsTop:316,volumeReadoutTop:366,volumeTop:366+readoutHeight,volumeHeight:volume?volumeHeight:0}
}
/** A phone's: the candles from edge to edge, and the volume right below them. */
export function phoneIntradayLayout(price:number,volume:number,plot:{left:number;right:number}) {
 return {height:price+volume+18,...plot,priceTop:10,priceHeight:price-14,sliderTop:0,controlsTop:0,volumeReadoutTop:price-2,volumeTop:price+16,volumeHeight:volume?Math.max(20,volume-16):0}
}
