import type {Qualified} from './pine-overloads'

const limit=64
type ReadArgument=(position:number|undefined,name:string)=>Qualified|undefined

export function pinePlotCount(name:string,version:number,argument:ReadArgument) {
  const legacy=Number(version<6)
  const cost=(value:Qualified|undefined)=>Number(value!==undefined&&
    (value.type==='na'?version<6:value.qual!=='const'))
  const count=(position:number,name:string)=>cost(argument(position,name))

  switch(name){
    case 'plot':return 1+count(2,'color')
    case 'plotbar':return 4+count(5,'color')
    case 'plotcandle':return 4+count(5,'color')+count(6+legacy,'wickcolor')+count(9+legacy,'bordercolor')
    case 'plotarrow':return 1+count(2,'colorup')+count(3,'colordown')
    case 'plotchar':
    case 'plotshape':return 1+count(4,'color')+count(7+legacy,'textcolor')
    case 'alertcondition':
    case 'bgcolor':
    case 'barcolor':return 1
    case 'fill':{
      const top=argument(2,'top_value'), bottom=argument(3,'bottom_value')
      const numeric=(value:Qualified|undefined)=>value?.type==='float'||value?.type==='int'
      if(version>=5&&(numeric(top)||numeric(bottom)||argument(undefined,'top_color')||argument(undefined,'bottom_color')))
        return cost(top)+cost(bottom)+count(4,'top_color')+count(5,'bottom_color')
      return count(2,'color')
    }
    default:return 0
  }
}

export function requirePinePlotLimit(count:number|undefined) {
  if(count!==undefined&&count>limit)
    throw Error(`RE10140 · The script creates too many plots (${count}). The limit is ${limit}.`)
}
