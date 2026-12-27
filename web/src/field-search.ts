// Keyword search over the condition fields (/rule-fields), for the field
// list of a condition operand (components/FieldPicker.tsx).

type Field = { id: string; name: string; group?: string; disabled?: boolean; screen_only?: boolean; position?: boolean; implemented?: boolean; intraday?: boolean }

/** The option that turns an operand into a fixed value. */
export const constantChoice = '$constant'
export const constantName = '固定數值／文字'

/** Why a field cannot be chosen here, or that its data is not ready yet. */
export const fieldNote = (f: Pick<Field, 'disabled' | 'screen_only' | 'position' | 'implemented' | 'intraday'>) => f.disabled ? (f.screen_only ? '（僅快速選股）' : f.intraday ? '（短線、波段可用）' : f.position ? '（僅停利、停損條件）' : '（不適用）') : f.implemented === false ? '（待資料介接）' : ''

/** Full-width letters, digits and signs read as their half-width forms; case is ignored. */
export const normalize = (s: string) => s.normalize('NFKC').toLowerCase()

// Words traders type that the field names spell another way.
const aliases: Record<string, string[]> = {
  kd: ['隨機指標'], macd: ['dif', 'osc'], 即時: ['盤中'], 現價: ['盤中價'], vwap: ['盤中均價'], 漲幅: ['漲跌幅'], 跌幅: ['漲跌幅'], 均線: ['sma', 'ema'],
  roe: ['股東權益報酬率'], 便宜: ['合理價'], 估值: ['公司估值'],
  類股: ['所屬產業'], 族群: ['所屬產業'], 資金: ['產業資金流向'], 流入: ['產業資金流向'],
  量: ['張數'], 固定: [constantName], 常數: [constantName], 數值: [constantName],
}

/** The words of a query; a field must match every one. */
export const searchTerms = (query: string) => normalize(query).split(/\s+/).filter(Boolean)

/** The text a field is found by: its name, group, id and note. */
export const fieldText = (f: Field) => normalize([f.name, f.group ?? '', f.id, fieldNote(f)].join(' '))

/** Every word is in the text, or one of the word's aliases is. */
export function matchesTerms(text: string, words: string[]) {
  return words.every(w => text.includes(w) || (aliases[w] ?? []).some(a => text.includes(normalize(a))))
}

export type FieldChoice = { id: string; name: string; group?: string; note: string; disabled: boolean }

/**
 * The fixed-value option, then the fields narrowed by the query: group by
 * group in the order the groups first appear in the catalogue (a group's
 * later fields join it), each group in catalogue order.
 */
export function fieldChoices(fields: Field[], query: string): FieldChoice[] {
  const words = searchTerms(query)
  const constant: FieldChoice = { id: constantChoice, name: constantName, note: '', disabled: false }
  const groups = new Map<string, FieldChoice[]>()
  for (const f of fields) {
    const group = f.group ?? ''
    if (!groups.has(group)) groups.set(group, [])
    if (matchesTerms(fieldText(f), words)) groups.get(group)!.push({ id: f.id, name: f.name, group: f.group, note: fieldNote(f), disabled: !!f.disabled })
  }
  return [...(matchesTerms(normalize(constantName), words) ? [constant] : []), ...[...groups.values()].flat()]
}

/** Spans of the text that a query's words match, for highlighting. */
export function markedParts(text: string, words: string[]): { text: string; mark: boolean }[] {
  const lower = normalize(text)
  if (!words.length || lower.length !== text.length) return [{ text, mark: false }]
  const marked = new Array<boolean>(text.length).fill(false)
  for (const w of words) for (let i = lower.indexOf(w); i >= 0; i = lower.indexOf(w, i + 1)) marked.fill(true, i, i + w.length)
  const parts: { text: string; mark: boolean }[] = []
  for (let i = 0; i < text.length; i++) {
    const last = parts[parts.length - 1]
    if (last && last.mark === marked[i]) last.text += text[i]
    else parts.push({ text: text[i], mark: marked[i] })
  }
  return parts
}
