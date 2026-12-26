// SPDX-License-Identifier: AGPL-3.0-only
//
// The engine of pine-wasm for a page, a worker or Node: texts in and out of the
// module's memory (pine-wasm/src/lib.rs says what each function does).
//
//   const engine = new PineEngine(module, {read, send, timing: true})
//   engine.message('{"kind":"execute",…}')   // returns when all is sent
//
// read(text): the answer to a `read` of the engine, the text of its `data` message,
// at once: the engine waits within its call. send(text): a message of the engine.
// After an error thrown by message() the engine is dead; make another of the module.

const FLAGS = {rawPlots: 1, timing: 2, trace: 4, strategy: 8, keepCalls: 16, prefetch: 32}
export const OUT_OF_MEMORY = 'not supported yet: a script that needs this much memory'

const encoder = new TextEncoder(), decoder = new TextDecoder()
const clock = () => performance.now()

export class PineEngine {
  constructor(module, {read, send, now = () => Date.now(), ...flags}) {
    this.panic = undefined
    const text = (at, length) => decoder.decode(new Uint8Array(this.exports.memory.buffer, at, length))
    const pine = {
      clock,
      date: now,
      pow: Math.pow,
      send: (at, length) => send(text(at, length)),
      read: (at, length, answerLength) => {
        const [answer, bytes] = this.#put(read(text(at, length)))
        new DataView(this.exports.memory.buffer).setUint32(answerLength, bytes, true)
        return answer
      },
      // A run that goes on suspends its call, which only a browser's host can do.
      next: () => { throw Error('pine-wasm: no next message here') },
      panicked: (at, length) => { this.panic = text(at, length) },
      out_of_memory: () => { throw Error(OUT_OF_MEMORY) },
    }
    this.exports = new WebAssembly.Instance(module, {pine}).exports
    this.exports.start(Object.entries(FLAGS).reduce((all, [name, bit]) => all | (flags[name] ? bit : 0), 0))
  }

  /** The bytes of the module's memory: it never shrinks. */
  get memory() { return this.exports.memory.buffer.byteLength }

  #put(text) {
    const bytes = typeof text === 'string' ? encoder.encode(text) : text
    const at = this.exports.reserve(bytes.length)
    new Uint8Array(this.exports.memory.buffer, at, bytes.length).set(bytes)
    return [at, bytes.length]
  }

  message(text) {
    const [at, length] = this.#put(text)
    try { this.exports.message(at, length) } catch (error) {
      throw this.panic ? Error(this.panic, {cause: error}) : error
    }
  }
}
