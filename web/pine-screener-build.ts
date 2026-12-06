// What TradingView's Pine Screener reads from an indicator: which plots are
// its default columns (display.pine_screener) and the alertcondition() values
// on the last bars. Charts do not show either, so the adapter only reports
// them to the hooks the worker installs, and the chart model is unchanged.

function replace(code:string,site:string,value:string) {
  if(code.split(site).length!==2)throw Error('Revalidate the Pine screener adapter at '+site)
  return code.replace(site,()=>value)
}

/** pinets: every alertcondition() call, true or not, before the alert logic. */
export function adaptPineScreener(code:string) {
  return replace(code,'const l=`alertcondition_${this._acCounter++}`;if(!s)return;',
    'const l=`alertcondition_${this._acCounter++}`;globalThis.stockAlertCondition?.(l,r?y.from(r).get(0):"",s,a);if(!s)return;')
}

/** vela-pinets: the display option of each plot, as Pine resolved it. */
export function adaptVelaScreener(code:string) {
  return replace(code,'const declared = parseDisplay(plot.options.display);',
    'const declared = parseDisplay(plot.options.display);\n  globalThis.stockScreenerPlot?.(id, title, plot.options.display);')
}
