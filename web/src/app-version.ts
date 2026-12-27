// Whether this page is still the site's newest (user, 2026-12-28). Every answer
// of the API names the files the page of today starts with; one that was
// opened with others is of an earlier version.

/** The files a page holds are named by what is in them. A page may have loaded
 *  more since it was opened, never fewer. */
export function isOutdated(version:string|null|undefined,own:string[]):boolean {
  // Without a built script (the development server) there is nothing to compare.
  if (!version||!own.some(name=>name.endsWith('.js'))) return false
  return version.split(' ').some(name=>name&&!own.includes(name))
}

const ownFiles=()=>[...document.querySelectorAll('script[src^="/assets/"],link[rel="stylesheet"][href^="/assets/"]')]
  .map(e=>(e.getAttribute('src')??e.getAttribute('href')??'').replace('/assets/',''))

let newest=''
const watchers=new Set<()=>void>()

export function sawVersion(version:string|null) {
  const next=isOutdated(version,typeof document==='undefined'?[]:ownFiles())?version!:''
  if (next===newest) return
  // Put back to what this page is: it may go on.
  newest=next
  watchers.forEach(f=>f())
}
/** The version this page should be, or nothing while it is that. */
export const outdated=()=>newest
export function watchVersion(f:()=>void) {watchers.add(f);return ()=>{watchers.delete(f)}}
