import {fieldDefinition,fieldLabel,fieldUnit,valueText,UNKNOWN_DEFINITION,type DisplayDataset} from '../display'
import type {Row} from '../api'
export function DataCell({dataset,k,value,row}:{dataset:DisplayDataset|undefined;k:string;value:unknown;row:Row}){
 if(value&&typeof value==='object')return <ul className="structured-values">{(Array.isArray(value)?value:[value]).map((entry,i)=><li key={i}>{entry&&typeof entry==='object'?<dl>{Object.entries(entry).filter(([key])=>!key.startsWith('_')).map(([key,v])=><div key={key}><dt>{fieldLabel(dataset,key)}</dt><dd><DataCell dataset={dataset} k={key} value={v} row={entry as Row}/></dd></div>)}</dl>:valueText(dataset,k,entry,row)}</li>)}</ul>
 const field=fieldDefinition(dataset,k)
 if(field.kind==='link'&&typeof value==='string'&&/^https?:\/\//i.test(value))return <a href={value} target="_blank" rel="noreferrer">查看來源 ↗</a>
 const text=valueText(dataset,k,value,row),unit=fieldUnit(dataset,k,row)
 return <>{text}{text!=='—'&&text!==UNKNOWN_DEFINITION&&unit&&<small className="cell-unit"> {unit}</small>}</>
}
