// The page of pine-browser-engine.cjs: one script by both engines of the build,
// through the stock page's own shell (src/pine-engine.ts, the sandboxed frame, the
// worker), and where their answers differ.
import type {ExecutionHandlers, ExecutionRequest, ExecutionSession} from '@luxalgo/vela/plugin'
import {createPineEngine, type PineLog} from '../../src/pine-engine'
import {decodeText, encodeText} from '../../src/pine-wire'

type Values = Record<string,any>
// `updates`: the bars of a chart that goes on, one after the other: `live`, or replayed.
// `worlds`: the market at each of these times and ahead of them, by its number.
type Bars = ExecutionRequest['bars']
type Setting = {name:string; bars:Bars; market:ExecutionRequest['market']; change:boolean; live?:boolean; updates?:Bars[]; worlds?:number[]}
// `witness`: a run that only a question of `witnessed` wants, its history longer by some
// bars: a script's `calc_bars_count` is too then.
type Job = {source:string; libraries:number; settings:Setting[]; witness?:number}
type Step = {model?:Values; warnings:unknown[]; alerts:unknown[]; logs?:PineLog[]; error?:string; [context:string]:unknown}
// `left`: the settings that the Rust engine left to the other one, a strategy's with its
// bars so far: it does not go on with one.
type Outcome = {prepare?:Values; runs:Record<string,Record<string,Step>>; left:string[]; failed?:string}

const answers = new Map<string,Promise<Values>>()
let world = 0
async function answer(resource:string,args:unknown[]): Promise<any> {
  const question = encodeText([world,resource,args])
  let known = answers.get(question)
  if (!known) answers.set(question,known = fetch('/answer',{method:'POST',body:question}).then(r => r.text()).then(decodeText))
  const {value,error,status} = await known
  if (error !== undefined) throw Object.assign(Error(error),{status})
  return structuredClone(value)
}

// The Rust engine's worker gets its module first; how many scripts and runs went to
// workers without one.
let withoutModule = 0
const modules = new WeakSet<MessagePort>(), post = MessagePort.prototype.postMessage
MessagePort.prototype.postMessage = function(this:MessagePort,message:any,...rest:any[]) {
  if (message?.kind === 'module') modules.add(this)
  else if (['prepare','execute'].includes(message?.kind) && !modules.has(this)) withoutModule++
  return (post as (...args:any[])=>void).call(this,message,...rest)
}

// All of a context, and the parts the page asks for by themselves: these once.
const parts = [['variables','strategy','warnings'],['trades'],['plots'],['meta']]
const timeLimit = 60_000

/** Another value the settings dialog would take for each input. */
const others = (inputs:readonly Values[]) => Object.fromEntries(inputs.map(i => [i.key,
  i.type === 'int' ? Math.min(i.max ?? 1e9,i.defval+(i.step ?? 1)) : i.type === 'float' ? Math.min(i.max ?? 1e9,i.defval+(i.step ?? 0.5))
    // As the dialog's colour picker writes one.
    : i.type === 'color' ? 'rgba(18, 52, 86, 0.45)' : i.type === 'bool' ? !i.defval : i.type === 'source' ? i.defval === 'high' ? 'hl2' : 'high' : i.options?.length ? i.options.at(-1) : i.defval]))

async function calculate(engine:'js'|'rust',job:Job): Promise<Outcome> {
  localStorage.setItem('pine-engine',engine)
  const logs:PineLog[] = [], out:Outcome = {runs:{},left:[]}
  const pine = createPineEngine((...named) => fetch('/library',{method:'POST',body:JSON.stringify([job.libraries,named])}).then(r => r.json()),
    (...a) => answer('events',a),symbol => answer('symbol',[symbol]),(...a:unknown[]) => answer('footprints',a),(...a) => answer('seed',a),
    (...a) => answer('bars',a),year => answer('calendar',[year]),() => 40,undefined,
    (batch,replace) => {if (replace) logs.length = 0; logs.push(...batch)},() => 'dark')
  try {
    let before = withoutModule
    const prepared = await pine.prepare(job.source,'x')
    out.prepare = {...prepared,token:null}
    const defaults = (list:readonly Values[] = []) => Object.fromEntries(list.map(i => [i.key,i.defval]))
    const inputs = defaults(prepared.inputs), props = defaults(prepared.props)
    for (const key of Object.keys(inputs)) if (/\bcalc_bars_count$/.test(key) && inputs[key] > 0) inputs[key] += job.witness ?? 0
    const strategy = /^\s*strategy\s*\(/m.test(job.source)
    for (const {name,bars,market,change,live,updates,worlds = []} of job.settings) {
      // Without a model nothing tells that a chart that goes on has its result.
      if (live && job.witness === undefined && !out.runs[job.settings[0].name].run.model) continue
      let chart = bars
      world = worlds[0] ?? 0
      const steps:Record<string,Step> = out.runs[name] = {}
      let step!:Step, finish!:()=>void, session!:ExecutionSession
      const handlers:ExecutionHandlers = {
        // On a chart that goes on nothing comes behind what a model comes with.
        onModel:model => {step.model = model; if (live) setTimeout(() => finish(),20)}, onWarning:warning => {step.warnings.push(warning)}, onAlert:alert => {step.alerts.push(alert)},
        onError:error => {step.error = error.message; finish()}, onDone:() => {if (!live) finish()},
      }
      const record = async (label:string,act:()=>void) => {
        step = steps[label] = {warnings:[],alerts:[]}
        await new Promise<void>((resolve,reject) => {
          const timer = setTimeout(() => reject(Error('no answer in '+timeLimit+' ms')),timeLimit)
          finish = () => {clearTimeout(timer); resolve()}
          act()
        })
        step.logs = logs.slice()
        if (step.error === undefined) {
          step['context all'] = await session.getContext!()
          if (job.witness === undefined && name === job.settings[0].name && label === 'run') for (const select of parts) step['context '+select] = await session.getContext!(select as never)
        }
        return step.error === undefined
      }
      const ran = await record('run',() => {session = pine.execute({prepared,market,bars,getBars:() => chart,inputs,props,mode:live ? 'live' : 'static',historyState:'complete',
        // As the chart asks for a session that starts in replay (pine-vela-replay-build.ts).
        stockReplay:!live && updates !== undefined} as ExecutionRequest,handlers)})
      const left = () => {if (withoutModule > before && out.left.at(-1) !== name) out.left.push(name)}
      left()
      for (const [i,next] of (ran && updates || []).entries()) if (!await record('update '+(i+1),() => {chart = next; world = worlds[i+1] ?? 0; session.notifyBars()})) break
      if (!strategy) left()
      const other = others(prepared.inputs)
      if (ran && change && JSON.stringify(other) !== JSON.stringify(inputs) && await record('changed',() => session.update(other,props)))
        await record('back',() => session.update(inputs,props))
      session.stop()
      before = withoutModule
    }
  } catch (error) {
    if (out.prepare) out.failed = (error as Error).message
    else out.prepare = {error:(error as Error).message}
  } finally {pine.terminate()}
  return out
}

// ---------------------------------------------------------------------------
// The names an engine makes up are its own: a drawing's number counts on in the
// JavaScript worker, and the variables of blocks and tuples are numbered by its
// transpiler, which also hands out plots and polylines whole. Nothing on the page
// reads them.
const lists = ['lines','labels','boxes','polylines','linefills','tables']
const drawn = /^(.*):(line|label|box|polyline|linefill|table):(\d+)#(\d+)/

function renumber(model:Values) {
  const numbers:Record<string,Set<number>> = {}
  const items:Values[] = lists.flatMap(list => model[list] ?? [])
  for (const item of items) {const id = drawn.exec(item.id); if (id) (numbers[id[2]] ??= new Set()).add(+id[3])}
  const order = (kind:string,n:number) => [...numbers[kind] ?? []].sort((a,b) => a-b).indexOf(n)
  const orders = new Map<string,string>()
  const named = (id:string) => {
    if (!orders.has(id)) {const x = drawn.exec(id); orders.set(id,x ? `${x[1]}:${x[2]}:${order(x[2],+x[3])}#${x[4]}` : id)}
    return orders.get(id)!
  }
  for (const item of items) {
    for (const side of ['line1','line2']) if (item[side]?.id) item[side] = {...item[side],id:named(item[side].id)}
    item.id = named(item.id)
  }
}

/** The variables of a context by the script's own names. */
function ownNames(variables:Values) {
  const own:Values = {}, inner:[string,unknown][] = []
  for (const [written,value] of Object.entries(variables)) {
    const name = written.replace(/_\$\d+$/,''), block = /^(?:(if|els|for|whl|fn)\d+_)?(temp_\d+$)?(.*)$/.exec(name)!
    const whole = value && typeof value === 'object' && !Array.isArray(value) && Object.values(value).some(v => typeof v !== 'string')
    if (whole || /^__stock_/.test(block[3]) || /___once_/.test(name)) continue
    if (block[1] || block[2]) inner.push([block[2] ? 'temp' : block[3],value]); else own[name] = value
  }
  inner.sort((a,b) => encodeText(a) < encodeText(b) ? -1 : 1)
  return {own,inner}
}

const everyStep = (outcome:Outcome) => Object.values(outcome.runs).flatMap(steps => Object.values(steps))
function tidy(outcome:Outcome) {
  for (const step of everyStep(outcome)) {
    if (step.model) renumber(step.model)
    for (const [key,value] of Object.entries(step)) if (key.startsWith('context') && value) {
      const context = value as Values
      Object.assign(context,ownNames(context.variables ?? {}),{variables:undefined})
    }
  }
}

/** Where two answers differ first: the same but for the order of keys. */
function difference(a:any,b:any,at = ''): string|undefined {
  if (Object.is(a,b)) return
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b))
    return `${at}: JavaScript ${shown(a)}, Rust ${shown(b)}`
  for (const key of new Set([...Object.keys(a),...Object.keys(b)])) {const found = difference(a[key],b[key],at+'/'+key); if (found) return found}
}
const shown = (value:unknown) => (value === undefined ? 'nothing' : encodeText([value]).slice(1,-1)).slice(0,160)

/** Takes from the Rust engine's variables those the other one does not name: it
 *  drops some that only constants use. Whether there were any. */
function dropExtra(js:Record<string,Step>,rust:Record<string,Step>) {
  let extra = false
  for (const [label,step] of Object.entries(rust)) for (const [key,value] of Object.entries(step)) {
    const own = (value as Values|null)?.own, known = (js[label]?.[key] as Values|undefined)?.own
    if (key.startsWith('context') && own && known) for (const name of Object.keys(own)) if (!(name in known)) {delete own[name]; extra = true}
  }
  return extra
}

const loopLimit = /^Loop is too long \(> 500 ms\)/
/** How a run differs: `extra-variable` and `loop-limit` are known. */
function compare(js:Record<string,Step>,rust:Record<string,Step>) {
  const first = difference(js,rust)
  if (!first) return
  if (dropExtra(js,rust) && !difference(js,rust)) return {kind:'extra-variable',detail:first}
  // The JavaScript engine's loop ran into the time a loop may take.
  if (Object.values(js).some(step => loopLimit.test(step.error ?? '')) && Object.values(rust).every(step => step.error === undefined))
    return {kind:'loop-limit',detail:first}
  const errors = Object.entries(rust).flatMap(([label,step]) => step.error === undefined || step.error === js[label]?.error ? [] : [`${label}: ${step.error}`])
  return {kind:'unexpected',detail:[...errors,first].join(' | ')}
}

// ---------------------------------------------------------------------------
// What the JavaScript engine has wrong on a chart that goes on (a script of a few lines
// for each: pine-rs/tools/going-js-errors.txt). It is its own witness: asked in a way that
// leaves the error out, it has to say what the Rust engine says, at every step.
//
//  lower-window       `request.security_lower_tf()` of a price as it is (`close`), written as
//                     an expression (`close + 0`): of the former it reads the window again
//                     on every update, of the latter it goes on with the bars it has.
//  kept-request       in replay: it came to the step at once, from the bars it began with, or
//                     calculated all of its bars from the first one on. What it says
//                     otherwise, it kept from the steps between.
//  taken-over         on a live chart, where the Rust engine leaves the script to it: it
//                     began when the first update came, with what a request read then, and
//                     not with the chart. The page starts it so.
//  chart-asked-twice  on a live chart, by pine-browser-engine.cjs: the same engine with one
//                     line repaired, which gives the bars of an update to the first alone
//                     that asks for them, and `nothing new` to a request in a request.
const prices = /^(?:open|high|low|close|volume|hl2|hlc3|ohlc4|hlcc4|time|time_close|bar_index)$/

/** The script with every price that `request.security_lower_tf()` is asked for as an expression. */
function withExpressions(source:string) {
  let out = '', from = 0
  for (const call of source.matchAll(/request\.security_lower_tf\(/g)) {
    const parts:[number,number][] = []
    let at = call.index+call[0].length, start = at, depth = 0, quote = ''
    for (; at < source.length; at++) {
      const c = source[at]
      if (quote) {if (c === '\\') at++; else if (c === quote) quote = ''}
      else if (c === '"' || c === "'") quote = c
      else if ('([<{'.includes(c) && !(c === '<' && source[at+1] === ' ')) depth++
      else if (!depth && (c === ',' || c === ')')) {parts.push([start,at]); start = at+1; if (c === ')') break}
      else if (')]>}'.includes(c) && depth) depth--
    }
    const named = parts.find(([a,b]) => /^\s*expression\s*=/.test(source.slice(a,b))) ?? parts[2]
    const text = named && source.slice(...named), price = text?.replace(/^\s*expression\s*=/,'').trim()
    if (!named || !price || !prices.test(price) || named[0] < from) continue
    out += source.slice(from,named[1])+' + 0'; from = named[1]
  }
  return out+source.slice(from)
}

/** The step as the witness has it: the same, with what the step told behind the rest. */
function agrees(witness:Step|undefined,step:Step) {
  if (!witness?.model || !step.model) return false
  Object.assign(witness.model,{propValues:step.model.propValues,inputValues:step.model.inputValues,inputs:step.model.inputs})
  const told = [step.logs!,step.alerts,step.warnings]
  const last = [witness.logs!,witness.alerts,witness.warnings].map((all,i) => all.slice(Math.max(0,all.length-told[i].length)))
  const seen = ({model,'context all':context}:Step) => ({model,context})
  return !difference(seen(witness),seen(step)) && !difference(last,told)
}

async function witnessed(job:Job,setting:Setting,js:Record<string,Step>,rust:Record<string,Step>) {
  const {name,bars,live,updates,worlds = []} = setting, steps = updates?.map((_,i) => 'update '+(i+1)) ?? []
  const said = (runs:Record<string,Step>) => steps.every(label => runs[label]?.model)
  if (!steps.length || !said(js) || !said(rust) || difference(js.run,rust.run)) return
  const ask = async (source:string,change:Partial<Setting>,more = 0) => {
    const outcome = await calculate('js',{...job,source,witness:more,settings:[{...setting,change:false,...change}]})
    tidy(outcome)
    return outcome.runs[name] ?? {}
  }
  const written = withExpressions(job.source)
  if (written !== job.source) {
    const runs = await ask(written,{})
    dropExtra(runs,rust)
    if (!difference(runs,rust)) return 'lower-window'
  }
  if (live) {
    const runs = await ask(job.source,{worlds:[worlds[1],...worlds.slice(1)]}), then = {...rust}
    // The chart shows its start as the Rust engine had it.
    delete runs.run; delete then.run
    dropExtra(runs,then)
    return difference(runs,then) ? undefined : 'taken-over'
  }
  for (const [i,label] of steps.entries()) {
    if (!difference(js[label],rust[label])) continue
    const own = updates![i]
    const right = async (runs:Promise<Record<string,Step>>,last:string) => {
      const witness = (await runs)[last], step = structuredClone(rust[label])
      dropExtra({step:witness ?? {} as Step},{step})
      return agrees(witness,step)
    }
    if (!(i && await right(ask(job.source,{updates:[own]}),'update 1')) &&
      !await right(ask(job.source,{bars:own,updates:undefined},own.length-bars.length),'run')) return
  }
  return 'kept-request'
}

Object.assign(window,{async comparePineEngines(text:string) {
  const job = decodeText(text) as Job
  const js = await calculate('js',job), rust = await calculate('rust',job)
  tidy(js); tidy(rust)
  const settings:Values = {}
  for (const setting of job.settings) {
    const {name} = setting
    const [a,b] = [js.runs[name],rust.runs[name]]
    const refused = js.prepare?.error !== undefined && js.prepare.error === rust.prepare?.error
    const found = js.failed || rust.failed ? {kind:'unexpected',detail:`JavaScript: ${js.failed}, Rust: ${rust.failed}`}
      : difference(js.prepare,rust.prepare) ? {kind:'unexpected',detail:'/prepare'+difference(js.prepare,rust.prepare)} : a && b ? compare(a,b) : undefined
    // `at`: where they differ first, and what each says.
    const kind = job.witness === undefined && found?.kind === 'unexpected' && a && b && await witnessed(job,setting,a,b)
    settings[name] = {...(kind ? {kind,at:found!.detail} : found),fellBack:rust.left.includes(name) || rust.failed !== undefined,bothFailed:!found && (refused || a?.run.error !== undefined)}
  }
  return {settings}
}})
