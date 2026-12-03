import { EXTREMA_FONT, EXTREMA_STYLE, layoutExtrema, type ExtremaAnchor, type ExtremaRect } from '../chart-extrema'

export function ExtremaMarks({ anchors, plot }: { anchors: ExtremaAnchor[]; plot: ExtremaRect }) {
  return <g pointerEvents="none" data-testid="visible-extrema">
    {layoutExtrema(anchors, plot).map(mark => <g key={mark.kind} data-extremum={mark.kind} data-date={mark.key} data-price={mark.price}
      aria-label={`可見區間${mark.kind === 'high' ? '最高' : '最低'}價 ${mark.price.toFixed(2)} 元，${mark.key}`}>
      <polyline points={mark.leader.map(p => p.join(',')).join(' ')} fill="none" stroke={EXTREMA_STYLE[mark.kind]} strokeWidth="1.2"/>
      <rect {...mark.box} rx="5" fill={EXTREMA_STYLE.background} stroke={EXTREMA_STYLE[mark.kind]} strokeWidth="1.2"/>
      <text x={mark.box.x + 8} y={mark.box.y + 16} fill={EXTREMA_STYLE.text} fontSize="12" fontFamily={EXTREMA_FONT}>{mark.text}</text>
    </g>)}
  </g>
}
