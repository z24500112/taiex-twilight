// What an update of a bar takes back besides the variables, which the engine
// restores itself (_snapshotVarState, _restoreVarState): the script runs on the
// bar once more, from what the bar before left. Kept here as they were ahead of
// the bar's first run:
//  - the records of arguments, by call path: the history of an expression, as in
//    ta.sma(close, 5)[1] or (close + open)[1]. A run writes the bar's value and the
//    end of the bar adds the next one's place; without this an update found the
//    bar's own earlier value one bar back, and every later bar was off as well;
//  - which value a request with barmerge.gaps_on gave last;
//  - on a live chart the states of ta.* and their like, by call. They tell the
//    same bar by themselves, but one behind a condition may have run on an update
//    and not on the last one;
//  - every drawing made before the bar: one the bar deleted is back, and a text, a
//    place, a colour or a table's cell is what it was. TradingView does so on each
//    update (2026-12-28: testdata/live-20261228); a line
//    moved on by one place ran away with every price. The polylines, whose limit
//    counts what went before, have this of their own (pine-drawing-build.ts).
// A calculation on a fill (calc_on_order_fills) leaves all these as they are.
export function adaptPineRollback(source:string) {
  const sites=[
    ['_snapshotVarState(e){','_snapshotVarState(e,stockFill=false){'],
    ['return r.strategy=ax(e.strategy),','return stockFill||(r.stockRecords=stockKeepRecords(e)),r.strategy=ax(e.strategy),'],
    ['_restoreVarState(e,i,keepBroker=false){if(!i)return;',
      '_restoreVarState(e,i,keepBroker=false){if(!i)return;if(i.stockRecords)stockTakeRecordsBack(e,i.stockRecords);'],
    ['h||(h=this._snapshotVarState(e),h.strategy=null);','h||(h=this._snapshotVarState(e,true),h.strategy=null);'],
  ] as const
  for(const [site,replacement] of sites){
    if(source.split(site).length!==2)throw Error('Revalidate PineTS bar rollback at '+site)
    source=source.replace(site,()=>replacement)
  }
  return source+`
    function stockScopes(context){
      return [context,...context.lctx?.values()??[]];
    }
    function stockKeepRecords(context){
      const gaps={};
      for(const key of Object.keys(context.cache??{}))if(key.endsWith("_prevIdx"))gaps[key]=context.cache[key];
      // The bar about to run; only one that is still forming is updated.
      const bar=context.marketData?.[context.data.close.data.length];
      return {
        scopes:stockScopes(context).map(scope=>{
          const kept={};
          for(const name in scope.params){
            const record=scope.params[name];
            if(Array.isArray(record))kept[name]=[record.length,record[record.length-1]];
          }
          return kept;
        }),
        gaps,
        drawings:stockKeepDrawings(context),
        states:context.source?.stockLiveChart&&bar?.forming?stockCopyState(context.taState??{}):undefined,
      };
    }
    function stockKeepDrawings(context){
      const kept=[];
      for(const helper of context._drawingHelpers??[])for(const name of ["_labels","_lines","_boxes","_linefills","_tables"]){
        // A table has its cells in it; a fill's lines are the lines themselves.
        if(Array.isArray(helper[name]))kept.push({helper,name,drawings:helper[name].filter(drawing=>!drawing._deleted)
          .map(drawing=>[drawing,name==="_tables"?stockCopyFields(drawing):{...drawing}])});
      }
      return kept;
    }
    function stockCopyFields(object){
      const copy={};
      for(const key of Object.keys(object))copy[key]=key==="_helper"?object[key]:stockCopyState(object[key]);
      return copy;
    }
    function stockTakeDrawingsBack(kept){
      for(const {helper,name,drawings} of kept){
        for(const drawing of helper[name])drawing._deleted=true;
        helper[name]=drawings.map(([drawing,was])=>Object.assign(drawing,name==="_tables"?stockCopyFields(was):was));
      }
    }
    function stockTakeRecordsBack(context,{scopes,gaps,drawings,states}){
      stockTakeDrawingsBack(drawings);
      stockScopes(context).forEach((scope,at)=>{
        for(const name of Object.keys(scope.params??{})){
          const record=scope.params[name],kept=scopes[at]?.[name];
          if(!Array.isArray(record))continue;
          if(!kept){delete scope.params[name];continue}
          record.length=kept[0];
          if(kept[0])record[kept[0]-1]=kept[1];
        }
      });
      for(const key of Object.keys(context.cache??{}))if(key.endsWith("_prevIdx")&&!(key in gaps))delete context.cache[key];
      Object.assign(context.cache??={},gaps);
      if(states)context.taState=stockCopyState(states);
    }
    // The states are numbers, arrays and the engine's own windows. A series is the
    // running script's, and so is what a script's variable may hold. A seeded
    // math.random() goes on (no capture of TradingView says that it starts again).
    function stockCopyState(value,seen=new Map()){
      if(!value||typeof value!=="object"||value instanceof y||value instanceof uc||value instanceof Ht||
        value instanceof G||value instanceof pe||value instanceof vo||typeof value.tentative==="bigint")return value;
      if(seen.has(value))return seen.get(value);
      if(ArrayBuffer.isView(value)){
        const copy=value.slice();
        seen.set(value,copy);
        return copy;
      }
      if(value instanceof Map||value instanceof Set){
        const copy=new value.constructor();
        seen.set(value,copy);
        for(const entry of value){
          if(value instanceof Set)copy.add(stockCopyState(entry,seen));
          else copy.set(entry[0],stockCopyState(entry[1],seen));
        }
        return copy;
      }
      const copy=Array.isArray(value)?new Array(value.length):Object.create(Object.getPrototypeOf(value));
      seen.set(value,copy);
      for(const key of Object.keys(value))copy[key]=stockCopyState(value[key],seen);
      return copy;
    }
  `
}
