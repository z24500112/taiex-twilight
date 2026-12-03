function replace(code:string,site:string,value:string) {
  if(code.split(site).length!==2)throw Error('Revalidate the Pine display adapter at '+site)
  return code.replace(site,()=>value)
}

export function adaptPineDisplay(code:string) {
  code=replace(code,'if(this.match(b.LPAREN)){this.advance(),this.skipNewlines();const i=this.parseExpression();return this.skipNewlines(),this.expect(b.RPAREN),i}',
    'if(this.match(b.LPAREN)){const start=this.startOf(this.peek());this.advance();this.skipNewlines();const i=this.parseExpression();this.skipNewlines();this.expect(b.RPAREN);i._stockGroupStart=start;return i}')
  code=replace(code,'...h,...lu};const f=h.dayofweek',
    '...h,...lu,get display(){return p.pineVersion===6?pineDisplay:lu.display}};const f=h.dayofweek')
  code=replace(code,'s[f]=l(h[f],i[f])','s[f]=f==="display"?plotDisplayOption(l(h[f],i[f])):l(h[f],i[f])')
  code=replace(code,'typeof m=="function"&&m(_)?n[d]=_:c[f]=!1',
    'const scalar=d==="display"?plotDisplayOption(_):_;typeof m=="function"&&m(scalar)?n[d]=scalar:c[f]=!1')
  code=replace(code,'loopError(e){throw new le(e)}',`stockDisplayAdd(left,right){
      if(typeof left==="symbol"&&typeof right==="symbol")return pineDisplay.__union(left,right);
      return this.stockCheckStringLength(left+right)
    }
    stockDisplaySubtract(left,right){
      if(typeof left==="symbol"&&typeof right==="symbol")return pineDisplay.__minus(left,right);
      return left-right
    }
    loopError(e){throw new le(e)}`)
  return 'import {pineDisplay,plotDisplayOption} from "stock-pine-display";\n'+code
}

export function adaptVelaDisplay(code:string) {
  code=replace(code,'var DISPLAY_TOKENS = ["all", "none", "pane", "data_window", "status_line", "price_scale"];',
    'var DISPLAY_TOKENS = ["all", "none", "pane", "data_window", "status_line", "price_scale", "pine_screener", "~"];')
  return replace(code,'if (tok !== "none") out[DISPLAY_SURFACE[tok]] = true;',
    'if (Object.hasOwn(DISPLAY_SURFACE, tok)) out[DISPLAY_SURFACE[tok]] = true;')
}
