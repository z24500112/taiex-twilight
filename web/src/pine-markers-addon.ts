// Runs after the Pine worker bundle in the notification host's own worker
// thread. Preparing a script passes its parsed syntax tree to the worker's
// stockResolvePineBooleans hook before anything is rewritten; this reads the
// texts the script can draw from that tree and posts them. The worker bundle
// itself is not changed, so the chart's engine stays the one that was tested.
import {pineMarkers} from './pine-markers.ts'

type Hooks = {stockResolvePineBooleans:(...args:unknown[])=>unknown;postMessage(message:unknown):void}
const hooks = globalThis as unknown as Hooks
const resolve = hooks.stockResolvePineBooleans
if (typeof resolve!=='function') throw Error('Revalidate the Pine marker analysis hook')
hooks.stockResolvePineBooleans = (...args) => {
  // A sixth argument is the path of an imported library, which has a tree of
  // its own: the script's texts are read from the script.
  if (!args[5]) {
    try {
      hooks.postMessage({kind:'markers',value:pineMarkers(args[0])})
    } catch (error) {
      hooks.postMessage({kind:'markers',error:error instanceof Error?error.message:String(error)})
    }
  }
  return resolve(...args)
}
