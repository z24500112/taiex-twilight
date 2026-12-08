import { renderToStaticMarkup } from 'react-dom/server'
import { R4Panel } from '../../src/components/R4Panel'

// The fake useResource (tests/r4.test.mjs) answers from globalThis.__r4.
export function render(responses: Record<string, any>, date: string) {
 ;(globalThis as any).__r4 = responses
 return renderToStaticMarkup(<R4Panel date={date}/>)
}
