import type {ReactNode} from 'react'

/** Brings the part of a form a problem is about into view, ready to be changed. */
export function showField(field:string) {
  const part=document.querySelector<HTMLElement>(`[data-field="${field}"]`)
  if (!part) return
  part.scrollIntoView({block:'center',behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'})
  part.querySelector<HTMLElement>('input,textarea,select,button')?.focus({preventScroll:true})
}

/** Why a form cannot be saved, plain to see above its buttons (user,
 *  2026-12-23: 「有錯誤不能存檔 提示可以明顯一點」), with the way to it. */
export function SaveProblem({message,field}:{message:string;field:string}) {
  return <div className="save-problem" role="alert"><span aria-hidden>!</span><p><b>還不能儲存</b>{message}</p>
    <button type="button" onClick={()=>showField(field)}>帶我去修改</button></div>
}

/** The problem under the part of the form it is about. */
export function FieldProblem({message,children}:{message:string;children?:ReactNode}) {
  return <div className="field-problem" role="alert"><p>{message}</p>{children}</div>
}
