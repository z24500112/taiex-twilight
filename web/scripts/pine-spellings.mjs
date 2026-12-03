// A lexical index for locating examples. A spelling can occur in a local
// declaration or a branch the chart never enters; it is not a parity result.
export function pineSpellings(source){
  const tokens=source.match(/\/\/[^\r\n]*|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\[\s\S]|[^"\\])*"|\x27(?:\\[\s\S]|[^\x27\\])*\x27|#[a-f\d]{6}(?:[a-f\d]{2})?|[A-Za-z_]\w*|(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|:=|=>|==|!=|<=|>=|\+=|-=|\*=|\/=|%=|\S/g)??[]
  const names=new Set()
  const identifier=token=>typeof token==='string' && /^[A-Za-z_]\w*$/.test(token)
  for(let i=0;i<tokens.length;i++){
    let token=tokens[i]
    if(identifier(token)){
      while(tokens[i+1]==='.' && identifier(tokens[i+2])){
        token+='.'+tokens[i+2]
        i+=2
      }
      names.add(token)
    }else if(/^(?:[:+*\-=/%!<>?]|:=|=>|==|!=|<=|>=|\+=|-=|\*=|\/=|%=)$/.test(token))names.add(token)
  }
  return [...names].sort()
}
