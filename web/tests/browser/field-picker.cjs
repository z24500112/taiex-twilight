// Drives the searchable field list of a condition operand
// (src/components/FieldPicker.tsx): a combobox button that opens a list,
// drawn at the end of the page or of the dialog the editor is in.
const popup='.field-picker-popup'

async function open(trigger){
  if(await trigger.getAttribute('aria-expanded')!=='true')await trigger.click()
  const list=trigger.page().locator(popup)
  await list.waitFor()
  return list
}

/** Chooses a field (or '$constant') by its id, typing a query first when given. */
async function pickField(trigger,id,query){
  const list=await open(trigger)
  if(query!==undefined)await list.getByRole('combobox',{name:'搜尋欄位'}).fill(query)
  await list.locator(`[role=option][data-value="${id}"]`).click()
  await list.waitFor({state:'detached'})
}

/** Every listed choice: id, shown text (name and note), group, and whether it can be chosen. */
async function fieldOptions(trigger){
  const list=await open(trigger)
  const options=await list.locator('[role=option]').evaluateAll(els=>els.map(e=>({
    id:e.dataset.value,text:e.textContent,
    group:e.closest('[role=group]')?.querySelector('.field-picker-group')?.firstChild?.textContent??'',
    disabled:e.getAttribute('aria-disabled')==='true'})))
  await list.getByRole('combobox',{name:'搜尋欄位'}).press('Escape')
  await list.waitFor({state:'detached'})
  return options
}

/** The chosen field's id, or '$constant'. */
const fieldValue=trigger=>trigger.getAttribute('data-value')

module.exports={pickField,fieldOptions,fieldValue}
