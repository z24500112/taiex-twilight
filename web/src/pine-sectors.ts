// TradingView sectors for the TWSE and TPEx industry categories, for issuers
// without a registered profile in pine-issuer-profiles.ts. A category spanning
// several sectors has no entry. The site has no English names or finer
// industries. These await native comparison.
const exchangeSectors: Record<string, string> = {
  '半導體業': 'Electronic Technology', '電子零組件業': 'Electronic Technology', '光電業': 'Electronic Technology',
  '電腦及週邊設備業': 'Electronic Technology', '通信網路業': 'Electronic Technology', '其他電子業': 'Electronic Technology',
  '其他電子類': 'Electronic Technology', '電子通路業': 'Distribution Services', '電子通路類': 'Distribution Services',
  '資訊服務業': 'Technology Services', '數位雲端': 'Technology Services', '數位雲端類': 'Technology Services',
  '電子商務業': 'Retail Trade', '貿易百貨': 'Retail Trade',
  '生技醫療業': 'Health Technology', '化學生技醫療': 'Health Technology',
  '電機機械': 'Producer Manufacturing', '電器電纜': 'Producer Manufacturing',
  '建材營造': 'Industrial Services',
  '觀光餐旅': 'Consumer Services', '觀光事業': 'Consumer Services', '文化創意業': 'Consumer Services',
  '紡織纖維': 'Process Industries', '化學工業': 'Process Industries', '塑膠工業': 'Process Industries',
  '造紙工業': 'Process Industries', '橡膠工業': 'Process Industries', '農業科技': 'Process Industries', '農業科技業': 'Process Industries',
  '鋼鐵工業': 'Non-Energy Minerals', '水泥工業': 'Non-Energy Minerals', '玻璃陶瓷': 'Non-Energy Minerals',
  '金融保險': 'Finance', '金融業': 'Finance',
  '汽車工業': 'Consumer Durables', '居家生活': 'Consumer Durables', '居家生活類': 'Consumer Durables',
  '運動休閒': 'Consumer Durables', '運動休閒類': 'Consumer Durables',
  '食品工業': 'Consumer Non-Durables',
  '航運業': 'Transportation',
  '油電燃氣業': 'Utilities',
}

export function pineCategorySector(stock: {kind: string; pine_industry_category?: string | null}) {
  const sector = stock.kind === 'stock' ? exchangeSectors[stock.pine_industry_category ?? ''] : undefined
  return sector ? {sector} : undefined
}
