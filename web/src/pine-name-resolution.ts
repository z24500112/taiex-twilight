// These names appear in the execution library's index. The v6 compiler
// accepts ordinary user declarations with these spellings. Without a
// binding, it reports the original reference before evaluating any bar.
export const internalPineNames = new Set([
  'FLOAT_TOLERANCE','FORMAT_PREFIX','HEIKINASHI_PREFIX','MATRIX_TAG',
  'color_black','color_blue','color_gray','color_green','color_navy','color_orange',
  'color_purple','color_red','color_teal','color_white',
  'requestKey','safe_add','safe_eq','safe_ge','safe_gt','safe_le','safe_lt','safe_ne','safe_sub',
  'box.style_dashed','box.style_dotted','box.style_solid','strategy.processPendingOrders',
])

export function unresolvedPineName(name:string,call:boolean,position:string|undefined) {
  const message=call?`Could not find function or function reference '${name}' (CE10271)`:
    `Undeclared identifier "${name}" (CE10272)`
  const [line,column]=position?.split(':')??[]
  return line&&column?`第 ${line} 行，第 ${column} 欄：${message}`:message
}
