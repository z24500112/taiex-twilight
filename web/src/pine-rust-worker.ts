// The stock page's worker with the Rust Pine engine (pine-rs), in the place of
// pine-worker.ts: the same messages with the page (pine-engine.ts), which gives
// it the module first. What the engine cannot run it says ("not supported yet:
// …") ahead of any result, and the page starts the JavaScript engine instead.
import {pineModule,UNSUPPORTED,type PineModule} from './pine-wasm'
import {columnsOf,decodeText,encodeText,type EngineBar} from './pine-wire'

type Message = {kind:string;[key:string]:any}
const respond = (data:Message) => self.postMessage(data)
const messageOf = (error:unknown) => error instanceof Error ? error.message : String(error)

const base64 = (bytes:Uint8Array) => {
  const native = (bytes as unknown as {toBase64?():string}).toBase64
  if (native) return native.call(bytes)
  let text = ''
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i,i+0x8000))
  return btoa(text)
}
const columns = (bars:unknown) => Array.isArray(bars) ? columnsOf(bars as EngineBar[],base64) : bars

// The page answers reads in any order. What the engine will read as far as its
// first bar shows is asked for at once, ahead of the run (`prefetch`), and so is
// what its requests read of the bars that come.
const reads = new Map<number,(answer:Message)=>void>()
const ahead = new Map<string,Promise<string>>()
let asked = 0
const ask = (resource:string,args:unknown[]) => new Promise<string>(resolve => {
  const id = ++asked
  reads.set(id,answer => resolve(encodeText(resource === 'bars' && !answer.error ? {...answer,value:columns(answer.value)} : answer)))
  respond({kind:'read',id,resource,args})
})

let engine: PineModule|undefined, compiled: WebAssembly.Module|undefined
const start = () => pineModule(compiled!,{
  send(text) {
    const message = decodeText(text)
    if (message.kind !== 'prefetch') {
      // What it takes: the page keeps some workers for the next run.
      respond(message.kind === 'done' || message.kind === 'reply' ? {...message,memory:engine?.memory} : message)
      return
    }
    for (const {resource,args} of message.reads) {
      const key = encodeText([resource,args])
      if (!ahead.has(key)) ahead.set(key,ask(resource,args))
    }
  },
  read(text) {
    const {resource,args} = decodeText(text)
    const key = encodeText([resource,args]), early = ahead.get(key)
    ahead.delete(key)
    return early ?? ask(resource,args)
  },
})

async function dispatch(m:Message) {
  try {
    switch (m.kind) {
      case 'module': compiled = await WebAssembly.compile(await (m.bytes as Blob).arrayBuffer()); engine = start(); break
      case 'execute':
        // One that waits for the chart's history is not calculated before that is complete.
        if (m.request.historyState === 'backfill') {respond({kind:'deferred'}); break}
        ahead.clear()
        await engine!.message(encodeText({...m,request:{...m.request,bars:columns(m.request.bars)}})); break
      // The run goes on: the bars from the last one it has.
      case 'bars':
        // What was asked for ahead of the update before, and not read then.
        ahead.clear()
        await engine!.message(encodeText({kind:'bars',bars:columns(m.bars),...m.reason && {reason:m.reason}})); break
      default: await engine!.message(encodeText(m))
    }
  } catch (error) {
    // A panic, the browser's stack or the limit of memory: the instance is done with.
    const message = UNSUPPORTED+messageOf(error).replace(UNSUPPORTED,'')
    engine = compiled && start()
    respond(m.id === undefined ? {kind:'error',message} : {kind:'reply',id:m.id,error:message})
  }
}

let commands = Promise.resolve()
self.onmessage = ({data:m}:MessageEvent<Message>) => {
  // The answer to a read reaches the engine within the command that asked.
  if (m.kind !== 'data') {commands = commands.then(() => dispatch(m)); return}
  const answer = reads.get(m.id)
  reads.delete(m.id)
  answer?.(m)
}
