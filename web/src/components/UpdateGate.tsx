import {useEffect,useRef,useState,useSyncExternalStore} from 'react'
import {api} from '../api'
import {outdated,watchVersion} from '../app-version'
import './ConfirmDialog.css'

const triedKey='twstock:reloaded-for'
const tried=()=>{try{return sessionStorage.getItem(triedKey)}catch{return null}}

/** Stands before the whole site once a newer version is out, until the page is
 *  loaded again (user, 2026-12-28: 不重新整理的話會無法操作). It has a root of
 *  its own, so that it is there even when an old page fails for want of a file
 *  that is gone. */
export function UpdateGate() {
  const version=useSyncExternalStore(watchVersion,outdated)
  // A file of this version that is gone: ask which version is out.
  useEffect(()=>{const ask=()=>{void api('/health').catch(()=>{})};window.addEventListener('vite:preloadError',ask);return ()=>window.removeEventListener('vite:preloadError',ask)},[])
  return version?<Gate key={version} version={version}/>:null
}

function Gate({version}:{version:string}) {
  const ref=useRef<HTMLDialogElement>(null),[busy,setBusy]=useState(false),[again]=useState(()=>tried()===version)
  useEffect(()=>{
    const dialog=ref.current!,overflow=document.documentElement.style.overflow
    const open=()=>{if(!dialog.open)dialog.showModal()}
    // Leaving a full screen first: the button has to be seen.
    if (document.fullscreenElement) void document.exitFullscreen().catch(()=>{})
    open();document.documentElement.style.overflow='hidden'
    // A browser closes a dialog on the second Esc whatever the page says.
    dialog.addEventListener('close',open)
    return ()=>{dialog.removeEventListener('close',open);dialog.close();document.documentElement.style.overflow=overflow}
  },[])
  async function reload() {
    setBusy(true)
    try {sessionStorage.setItem(triedKey,version)} catch {/* Only tells a second try from the first. */}
    try {await fetch(location.pathname,{cache:'reload'})} catch {/* The page is asked for again all the same. */}
    location.reload()
  }
  return <dialog ref={ref} className="confirm-dialog" aria-labelledby="update-title" aria-describedby="update-message" onCancel={e=>e.preventDefault()} onKeyDown={e=>{e.stopPropagation();if(e.key==='Escape')e.preventDefault()}}>
    <div className="confirm-surface"><h2 id="update-title">暮盤有新版本</h2>
      <div id="update-message" className="confirm-message">{again?'剛才重新整理後還是舊的版本。請按 Ctrl＋F5，或關閉這個分頁再重新打開。':'請重新整理頁面，才能繼續使用。還沒儲存的內容需要重新輸入。'}</div>
      <div className="confirm-actions"><button type="button" className="primary" autoFocus disabled={busy} onClick={()=>void reload()}>{busy?'重新整理中…':'重新整理'}</button></div></div>
  </dialog>
}
