// PineTS 0.13.1 ships generated namespaces and a compiled browser runtime.
// Check each patch site so an upgrade cannot silently skip a compatibility fix.
export function adaptPineCollections(source:string) {
  const submatrix = /function km\(t\)\{return\(e,i,r,n,s\)=>\{const a=r-i,o=s-n,l=new pe\(a,o,NaN,t\);.*?return l\}\}(?=function Am\(t\))/s
  const matrixConcat = /function qd\(t\)\{return\(e,i\)=>\{const r=e\.matrix\.length,n=i\.matrix\.length;.*?\}\}(?=function zd\(t\))/s
  const matrixEigen = /function Gd\(t\)\{const e=t.length;if\(e!==2\).*?(?=function Zd\(t\))/s
  const matrixPinv = /function ym\(t\)\{return e=>\{const i=e.matrix.length;if\(i===0\).*?(?=function _m\(t\))/s
  const memberReceiver = 'const o=t.callee.object,l=_p(o),c=o?.type==="MemberExpression"'
  const patches = [
    ['function Uf(t){return(e,i,r)=>','function Uf(t){return(e,i,r,frame)=>'],
    ['if(n<0||n>=e.array.length)throw new le(`Index ${i} is out of bounds, array size is ${e.array.length}.`,"array.set");',
      `if(n<0||n>=e.array.length){
        const message="Index "+i+" is out of bounds, array size is "+e.array.length+".";
        if(t.pineVersion===6)throw stockBuiltinRuntimeError(t,"RE10045","In 'array.set()' function. "+message,"array.set",frame);
        throw new le(message,"array.set");
      }`],
    // Reuse the compiler's static receiver type. User-defined methods have
    // already returned from this pass before the built-in receiver is checked.
    ['v&&P1[v]?.has(o)&&(a=v);const E=',
      `v&&P1[v]?.has(o)&&(a=v);
      const collectionType=h??(c.type==="MemberExpression"&&c.computed&&c.object?.name?e.getVarStaticType(c.object.name):undefined);
      if(stockCollectionMethod(collectionType,o))t.stockCollectionType=collectionType;
      const E=`],
    [memberReceiver, `const o=t.callee.object;
      if(t.stockCollectionType&&!t._transformed){
        if(t.stockCollectionType==="array"&&t.callee.property.name==="set"&&t._stockCallFrame)
          t.arguments.push(stockBuiltinFrameArgument(t._stockCallFrame));
        t.callee.object={type:"CallExpression",
          callee:S.createMemberExpression(S.createContextIdentifier(),S.createIdentifier("stockCollectionReceiver")),
          arguments:[o,{type:"Literal",value:t.stockCollectionType},{type:"Literal",value:t.callee.property.name},
            ...(t._stockCallFrame?[t._stockCallFrame]:[])],
          _transformed:!0};
        t._transformed=!0;
        return;
      }
      const l=_p(o),c=o?.type==="MemberExpression"`],
    ['drawingOrNa(e){', 'stockCollectionReceiver(e,kind,method,frame){return stockCollectionReceiver(e,kind,method,this,frame)}drawingOrNa(e){'],
    ['this.advance(),this.skipNewlines(!0);const o=this.parseExpression();a==="="&&s.type==="Identifier"',
      `this.advance(),this.skipNewlines(!0);
      if(s.type==="MemberExpression"&&!s.computed&&s.object.type==="CallExpression"){
        const error=new Error("Unable to determine the object for the field assignment. Try putting the object into a separate variable before assigning values to its fields. at "+this.startOf(n));
        error.name="PineTypeError";
        throw error;
      }
      const o=this.parseExpression();a==="="&&s.type==="Identifier"`],
    // Preserve declared scalar types even when the first value is missing
    // or a float whose numeric value happens to be an integer.
    ['l&&a.split(",")[1]==="string"&&e.arguments.length===0&&e.arguments.push(new Et("string"))',
      'l&&e.arguments.length===0&&e.arguments.push(...a.split(",").reverse().map(type=>new Et(type.trim())))'],
    ['function Dd(t){return e=>{const i=new vo(t);return e==="string"&&(i.valueType=e),i}}',
      `function Dd(t){return(valueType,keyType)=>{
        const map=new vo(t);
        map.valueType=valueType;
        map.keyType=keyType;
        return map;
      }}`],
    ['i.map=new Map(e.map),i.valueType=e.valueType,i', 'i.map=new Map(e.map),i.valueType=e.valueType,i.keyType=e.keyType,i'],
    ['Array.from(e.map.keys()),r=ai(i[0])', 'Array.from(e.map.keys()),r=stockMapArrayType(e.keyType,i[0])'],
    ['Array.from(e.map.values()),r=ai(i[0])', 'Array.from(e.map.values()),r=stockMapArrayType(e.valueType,i[0])'],
    // Retain the qualifier through the Pine parser, JS emitter and type
    // factory. Ordinary fields roll back even if the object ID is varip.
    ['if(this.match(b.KEYWORD,"varip")&&this.advance(),this.isNameSlot(this.peek())',
      'const stockVarip=this.match(b.KEYWORD,"varip");if(stockVarip&&this.advance(),this.isNameSlot(this.peek())'],
    ['i.push({type:this.inferFieldType(o),name:a,defaultValue:o})',
      'i.push({type:this.inferFieldType(o),name:a,defaultValue:o,stockVarip})'],
    ['i.push({type:r,name:n,defaultValue:s})',
      'i.push({type:r,name:n,defaultValue:s,stockVarip})'],
    ['r.defaultValue?(this.write(`${r.name}: [\'${r.type}\', `),this.generateExpression(r.defaultValue),this.write("]"))',
      'r.defaultValue||r.stockVarip?(this.write(`${r.name}: [\'${r.type}\', `),r.defaultValue?this.generateExpression(r.defaultValue):this.write("undefined"),this.write(r.stockVarip?", true]":"]"))'],
    ['Type(e,i){const r=Object.keys(e),n={},s={},a=this.context?.pineVersion;',
      'Type(e,i){const r=Object.keys(e),n={},s={},a=this.context?.pineVersion,stockVaripFields=new Set();'],
    ['Array.isArray(c)?(n[l]=c[0],s[l]=c[1]):n[l]=c',
      'Array.isArray(c)?(n[l]=c[0],s[l]=c[1],c[2]===true&&stockVaripFields.add(l)):n[l]=c'],
    ['_fieldDefaults:s,_definitionKeys:r', '_fieldDefaults:s,_definitionKeys:r,stockVaripFields'],
    ['e.array.push(typeof i', 'stockArrayGrowth(e.array,1,"array.push");e.array.push(typeof i'],
    ['function Af(t){return(e,i="")=>fu(e).join(i)}',
      `function Af(t){return(e,i="")=>{
        const values=e.type===W.int?Array.from(e.array,value=>pu(e,value,number=>String(Math.trunc(number)))):fu(e);
        return values.join(i);
      }}`],
    // Ascending search places missing values after finite keys. A rightmost
    // search for that missing tail returns its preceding index, even -1.
    ['if(c===i)return l;c<i?a=l+1:o=l-1',
      'if(stockArraySearchEqual(c,i))return l;stockArraySearchLess(c,i)?a=l+1:o=l-1'],
    ['s(n[l])<i?a=l+1:o=l}return a<n.length&&s(n[a])===i?a:Math.max(a-1,0)',
      'stockArraySearchLess(s(n[l]),i)?a=l+1:o=l}return a<n.length&&stockArraySearchEqual(s(n[a]),i)?a:Math.max(a-1,0)'],
    ['s(n[l])<=i?a=l+1:o=l}return a>0&&s(n[a-1])===i?a-1:a',
      `const key=s(n[l]);(Number.isNaN(i)?!Number.isNaN(key):key<=i)?a=l+1:o=l}
       return (Number.isNaN(i)&&a<n.length&&Number.isNaN(s(n[a])))||(a>0&&s(n[a-1])===i)?a-1:a`],
    ['e.array.unshift(typeof i', 'stockArrayGrowth(e.array,1,"array.unshift");e.array.unshift(typeof i'],
    ['e.array.splice(n,0,r)', 'stockArrayGrowth(e.array,1,"array.insert");e.array.splice(n,0,r)'],
    ['return(e,i)=>(e.array.push(...i.array),e)', `return(e,i)=>{
      const other=stockCollectionReceiver(i,"array","concat").array;
      stockCheckArrayView(other);
      stockArrayGrowth(e.array,other.length,"array.concat");
      const values=Array.from(other);
      for(const value of values)e.array.push(value);
      return e;
    }`],
    ['r.length=s};return new Proxy(r,{get(s,a,o)', 'r.length=s};const view=new Proxy(r,{get(s,a,o)'],
    ['Reflect.getOwnPropertyDescriptor(s,a)}})}function Hf(t)',
      'Reflect.getOwnPropertyDescriptor(s,a)}});stockArrayViews.set(view,{parent:t,start:e,target:r});return view}function Hf(t)'],
    [submatrix, `function km(context){
      return (id,fromRow=0,toRow=id.matrix.length,fromColumn=0,toColumn=id.matrix[0]?.length??0)=>{
        stockMatrixRange(fromRow,toRow,id.matrix.length,"row");
        stockMatrixRange(fromColumn,toColumn,id.matrix[0]?.length??0,"column");
        const result=new pe(0,0,NaN,context);
        result.matrix=id.matrix.slice(fromRow,toRow).map(row=>row.slice(fromColumn,toColumn));
        return result;
      };
    }`],
    [matrixConcat, `function qd(){
      return (left,right)=>{
        const rows=stockCollectionReceiver(right,"matrix","concat").matrix;
        const size=rows.length;
        if(!size)return left;
        const columns=left.matrix[0]?.length??rows[0].length;
        if(columns!==rows[0].length)
          throw new le("matrix.concat requires equal column counts.","matrix.concat");
        bt((left.matrix.length+size)*columns,"matrix.concat");
        for(let row=0;row<size;row++)left.matrix.push(rows[row].slice());
        return left;
      };
    }`],
    [matrixEigen, `function Hd(context){
      return id=>{
        const size=id.matrix.length;
        const values=size===(id.matrix[0]?.length??0)?pineMatrixEigen(id.matrix).values:[];
        return new G(values,W.float,context);
      };
    }
    function Yd(context){
      return id=>{
        const size=id.matrix.length;
        const result=new pe(0,0,NaN,context);
        if(size===(id.matrix[0]?.length??0))result.matrix=pineMatrixEigen(id.matrix).vectors;
        return result;
      };
    }`],
    [matrixPinv, `function ym(context){
      return id=>{
        const result=new pe(0,0,NaN,context);
        result.matrix=pineMatrixPseudoInverse(id.matrix);
        return result;
      };
    }`],
    ['n===0){for(let l=0;l<s.length;l++)',
      'n===0){stockMatrixInsert(i??0,0,s,0,r!==undefined,s.length,"matrix.add_col");for(let l=0;l<s.length;l++)'],
    ['const a=e.matrix[0].length,o=i!==void 0?i:a;for(let l=0;l<n;l++)',
      'const a=e.matrix[0].length,o=i!==void 0?i:a;stockMatrixInsert(o,a,s,n,r!==undefined,n*(a+1),"matrix.add_col");for(let l=0;l<n;l++)'],
    ['const a=n>0?e.matrix[0].length:s.length,o=i!==void 0?i:n,l=[];for(let c=0;c<a;c++)',
      'const a=n>0?e.matrix[0].length:s.length,o=i!==void 0?i:n,l=[];stockMatrixInsert(o,n,s,n?a:0,r!==undefined,(n+1)*a,"matrix.add_row");for(let c=0;c<a;c++)'],
    ['return i!==r?NaN:Ud(e.matrix)', 'if(i!==r)throw new le("matrix.det requires a square matrix.","matrix.det");return Ud(e.matrix)'],
    ['if(n!==s)return new pe(0,0,NaN,t);const o=new pe(r,a,0,t);',
      'stockMatrixProduct(n,s);bt(r*a,"matrix.mult");const o=new pe(r,a,0,t);'],
    ['if(n!==s.length)return new G([],"float",t);',
      'stockCheckArrayView(s);stockMatrixProduct(n,s.length);'],
    ...[['Kd','diff'],['Am','sum']].map(([fn,method])=>{
      const site='function '+fn+'(t){return(e,i)=>{const r=e.matrix.length;'
      return [site,site+'if(i instanceof pe)stockMatrixSameShape(e,i,"matrix.'+method+'");'] as const
    }),
  ] as const
  for(const [site,replacement] of patches){
    if(source.split(site).length!==2)throw Error('Revalidate PineTS collection adapter at '+site)
    source=source.replace(site,()=>replacement)
  }
  for(const [site,count,replacement] of [
    ['i<0?e.array.length+i:i',4,'i<0&&t.pineVersion>=6?e.array.length+i:i'],
    ['typeof e=="number"&&e>0&&!isNaN(e)?Math.floor(e):0',11,'stockArraySize(e)'],
  ] as const){
    if(source.split(site).length!==count+1)throw Error('Revalidate PineTS array bounds at '+site)
    source=source.replaceAll(site,replacement)
  }
  for(const [kind,params,count] of [['array','V',43],['matrix','R',48],['map','je',10]] as const){
    const wrapper=new RegExp('M\\(\\(i,\\.\\.\\.r\\)=>i\\.([a-z_]+)\\(\\.\\.\\.r\\),'+params+'\\.\\1\\)','g')
    if(Array.from(source.matchAll(wrapper)).length!==count)throw Error('Revalidate PineTS '+kind+' namespace calls')
    source=source.replace(wrapper,(_old,method)=>{
      if(kind==='array'&&method==='set')return `(...args)=>{
        const frame=stockTakeBuiltinFrame(args),[id,index,value]=C(args,V.set);
        return stockCollectionReceiver(id,"array","set",this.context,frame).set(index,value,...(frame?[{$stockBuiltinFrame:frame}]:[]));
      }`
      if(kind==='array'&&method==='first')return `(...args)=>{
        const frame=stockTakeBuiltinFrame(args),[id]=C(args,V.first);
        return stockCollectionReceiver(id,"array","first",this.context,frame).first({$stockBuiltinFrame:frame});
      }`
      // The namespace call takes its source line (stockBuiltinFrameArgument)
      // before PineTS resolves named arguments.
      return `(...args)=>{
        const frame=stockTakeBuiltinFrame(args),[i,...r]=C(args,${params}.${method});
        return stockCollectionReceiver(i,"${kind}","${method}",this.context,frame).${method}(...r);
      }`
    })
  }
  const arrayMethod=/([a-z_]+)\(\.\.\.e\)\{return this\._\1\(this,\.\.\.C\(e,V\.\1,1\)\)\}/g
  if(Array.from(source.matchAll(arrayMethod)).length!==43)throw Error('Revalidate PineTS array methods')
  source=source.replace(arrayMethod,(_old,method)=>method==='first'?
    'first(...args){stockCheckArrayView(this.array);return this._first(this,stockTakeBuiltinFrame(args))}':
    method==='set'?'set(...args){stockCheckArrayView(this.array);const frame=stockTakeBuiltinFrame(args);return this._set(this,...C(args,V.set,1),frame)}':
    `${method}(...e){stockCheckArrayView(this.array);return this._${method}(this,...C(e,V.${method},1))}`)
  return 'import {pineMatrixEigen,pineMatrixInverse,pineMatrixPseudoInverse} from "stock-pine-matrix";\n'+source+`
    const stockArrayViews=new WeakMap();
    function stockMapArrayType(declared,first){
      return [W.int,W.float,W.bool,W.string,W.color].includes(declared)&&declared!==undefined?declared:ai(first)
    }
    function stockArraySearchEqual(left,right){return left===right||Number.isNaN(left)&&Number.isNaN(right)}
    function stockArraySearchLess(left,right){return Number.isNaN(right)?!Number.isNaN(left):left<right}
    // A requested collection is a snapshot of the source bar. Neither a
    // later mutation in the slice nor a chart mutation can change the source
    // state. Preserve aliasing within a snapshot, including recursive UDTs.
    function stockSnapshotRequestValue(value,context,seen){
      if(!value||typeof value!=="object")return value;
      if(value instanceof y)return stockSnapshotRequestValue(value.get(0),context,seen);
      // The bare time identifiers are callable helpers backed by Series.
      // A requested tuple stores the source timestamp for this bar.
      if(value===context.pine.time||value===context.pine.time_close)return y.from(value).get(0);
      if(!Array.isArray(value)&&!(value instanceof G||value instanceof pe||value instanceof vo||value instanceof Ht))return value;
      seen??=new WeakMap();
      if(seen.has(value))return seen.get(value);
      const snapshot=entry=>stockSnapshotRequestValue(entry,context,seen);
      if(Array.isArray(value)){
        const copy=[];
        seen.set(value,copy);
        for(const entry of value)copy.push(snapshot(entry));
        return copy;
      }
      if(value instanceof G){
        stockCheckArrayView(value.array);
        const copy=new G([],value.type,context);
        seen.set(value,copy);
        copy.array=Array.from(value.array,snapshot);
        return copy;
      }
      if(value instanceof pe){
        const copy=new pe(0,0,NaN,context);
        seen.set(value,copy);
        copy.matrix=value.matrix.map(row=>row.map(snapshot));
        return copy;
      }
      if(value instanceof vo){
        const copy=new vo(context);
        seen.set(value,copy);
        copy.valueType=value.valueType;
        copy.keyType=value.keyType;
        for(const [key,entry] of value.map)copy.map.set(key,snapshot(entry));
        return copy;
      }
      const fields={},copy=new Ht(fields,context,value._udt);
      seen.set(value,copy);
      for(const [name,entry] of Object.entries(value._fieldValues()))copy[name]=fields[name]=snapshot(entry);
      return copy;
    }
    // Preserve the identities of values from the last confirmed execution,
    // including arrays shared by multiple variables or viewed through slice().
    function stockRememberCollection(value,restore){
      if(!value||typeof value!=="object"||restore.has(value))return;
      if(value instanceof G||value instanceof pe){
        const field=value instanceof G?"array":"matrix", array=value[field];
        restore.set(value,()=>{value[field]=array});
        stockRememberCollection(array,restore);
      }else if(Array.isArray(value)){
        const view=stockArrayViews.get(value);
        if(view){
          restore.set(value,null);
          stockRememberCollection(view.parent,restore);
          stockRememberCollection(view.target,restore);
        }else{
          const entries=value.slice();
          restore.set(value,()=>{
            value.length=0;value.length=entries.length;
            entries.forEach((entry,i)=>{value[i]=entry});
          });
          for(const entry of entries)stockRememberCollection(entry,restore);
        }
      }else if(value instanceof vo){
        const map=value.map, entries=[...map];
        restore.set(value,()=>{
          value.map=map;map.clear();
          for(const [key,entry] of entries)map.set(key,entry);
        });
        for(const [,entry] of entries)stockRememberCollection(entry,restore);
      }else if(value instanceof Ht){
        const fields=value._fieldValues(), qualifier=value._udt?.stockVaripFields;
        const names=(value._udt?._definitionKeys??Object.keys(fields)).filter(name=>!qualifier?.has(name));
        restore.set(value,()=>{
          for(const name of names){
            if(Object.hasOwn(fields,name))value[name]=fields[name];
            else delete value[name];
          }
        });
        for(const name of names)stockRememberCollection(fields[name],restore);
      }
    }
    function stockCollectionMethod(kind,method){
      const params=kind==="array"?V:kind==="matrix"?R:kind==="map"?je:undefined;
      return params!==undefined&&Object.hasOwn(params,method);
    }
    // A v6 collection method on an na id stops the script with the collection's
    // runtime error at the call's line, as TradingView's RE10052 (array),
    // RE10053 (matrix) and RE10037 (map). map.size() of an na map is 0 instead
    // (TradingView, 2026-12-04).
    const stockNaCollectionErrors={array:"RE10052",matrix:"RE10053",map:"RE10037"};
    const stockNaMap={size:()=>0};
    function stockCollectionReceiver(value,kind,method,context,frame){
      if(value==null||Number.isNaN(value)){
        if(context?.pineVersion===6){
          if(kind==="map"&&method==="size")return stockNaMap;
          throw stockBuiltinRuntimeError(context,stockNaCollectionErrors[kind],
            "Cannot call "+kind+" methods when id of "+kind+" is na.",kind+"."+method,typeof frame==="string"?frame:undefined);
        }
        throw new le(kind+"."+method+"() cannot use a "+kind+" ID that is 'na'.",kind+"."+method);
      }
      return value;
    }
    function stockArraySize(size){
      if(size<0)throw new le("Array size cannot be negative.","array.new");
      return typeof size==="number"&&size>0?Math.floor(size):0;
    }
    function stockCheckArrayView(array){
      let view=stockArrayViews.get(array);
      while(view){
        if(view.start+view.target.length>view.parent.length)
          throw new le("Slice is out of bounds of the parent array.","array.slice");
        view=stockArrayViews.get(view.parent);
      }
    }
    function stockArrayGrowth(array,growth,method){
      for(let target=array;target;target=stockArrayViews.get(target)?.parent)
        bt(target.length+growth,method);
    }
    function stockMatrixRange(from,to,length,axis){
      if(!Number.isInteger(from)||!Number.isInteger(to)||from<0||from>=to||to>length)
        throw new le("Invalid "+axis+" range. Expected 0 <= from_"+axis+" < to_"+axis+" <= "+length+".","matrix.submatrix");
    }
    function stockMatrixInsert(index,count,values,expected,explicit,newSize,method){
      if(!Number.isInteger(index)||index<0||index>count)
        throw new le("Index "+index+" is out of bounds. Insertion requires 0 <= index <= "+count+".",method);
      stockCheckArrayView(values);
      if(explicit&&expected&&values.length!==expected)
        throw new le("The array size must match the "+expected+" existing elements along that dimension.",method);
      bt(newSize,method);
    }
    function stockMatrixProduct(columns,rows){
      if(columns!==rows)
        throw new le("The column count in id1 must match the row or element count in id2.","matrix.mult");
    }
    function stockMatrixSameShape(left,right,method){
      if(left.matrix.length!==right.matrix.length||left.matrix[0]?.length!==right.matrix[0]?.length)
        throw new le(method+" requires matrices with the same dimensions.",method);
    }
  `
}
