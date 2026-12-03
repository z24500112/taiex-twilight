// OpenPineScript 0.2.0 lowers legacy input() defaults to evaluated values.
// Retain the default's Pine type and the identity of a built-in price source
// before that evaluation turns, for example, close into a number.
export function adaptLegacyInputs(upstream:string) {
  const runtime=`const stockLegacySourceParts = new Map([
  ["open", ["open"]], ["high", ["high"]], ["low", ["low"]], ["close", ["close"]],
  ["hl2", ["high", "low"]], ["hlc3", ["high", "low", "close"]],
  ["ohlc4", ["open", "high", "low", "close"]], ["hlcc4", ["high", "low", "close", "close"]],
  ["volume", ["volume"]],
]);
function stockLegacySourceValue(ctx, source, offset) {
  const fields = stockLegacySourceParts.get(source);
  let sum = 0;
  for (const field of fields) sum += ctx.vars.get("opsv2_" + field)?.get(offset) ?? NaN;
  return sum / fields.length;
}
class StockLegacyInputDefault {
  constructor(value, type, source) { this.value = value; this.type = type; this.source = source; }
}
class StockLegacyInputSource {
  constructor(ctx, source) { this.ctx = ctx; this.source = source; }
  get(offset) { return stockLegacySourceValue(this.ctx, this.source, offset); }
  valueOf() { return this.get(0); }
}
function stockLegacyInputCall(visitor, node) {
  return visitor.version <= 4 && node?.id?.()?.getText() === "input" && !visitor.userFunctions.has("input");
}
function stockLegacyInputDefault(visitor, node) {
  const value = visitor.visit(node);
  const name = node?.getText();
  const source = stockLegacySourceParts.has(name) && !visitor.scopes.declared.has(name) && !visitor.scopes.bound.has(name);
  const type = source ? "source" : {int:"integer",float:"float",bool:"bool",string:"string",color:"color"}[inferredTypeOf(node)];
  return type ? "ctx.stockLegacyInputDefault(" + value + ", " + JSON.stringify(type) +
    (source ? ", " + JSON.stringify(name) : "") + ")" : value;
}
`
  const patches:[string,string][]=[
    ['// runtime/v1/stdlib/input.ts\n', runtime+'// runtime/v1/stdlib/input.ts\n'],
    ['  const safeDefval = unwrap4(defval);\n  const safeTitle =',
      `  const hinted = defval instanceof StockLegacyInputDefault ? defval : null;
  const rawDefault = unwrap4(hinted ? hinted.value : defval);
  // Pine v3 merge constants retain their identity in expressions, but input()
  // exposes their on/off setting as an ordinary checkbox.
  const mergeDefault = rawDefault === stockV3MergeOn || rawDefault === stockV3MergeOff;
  const value = mergeDefault ? rawDefault === stockV3MergeOn : rawDefault;
  const safeTitle =`],
    ['  const safeType = type && typeof type.valueOf === "function" ? type.valueOf() : "float";\n  const meta = { defval: safeDefval };',
      `  const inferred = mergeDefault ? "bool" : hinted?.type ?? (typeof value === "boolean" ? "bool" : typeof value === "string" ? "string" : "float");
  const safeType = type && typeof type.valueOf === "function" ? type.valueOf() : ctx.profile.version <= 4 ? inferred : "float";
  const sourceName = safeType === "source" ? hinted?.source : undefined;
  const safeDefval = sourceName ?? value;
  const meta = { defval: safeDefval };`],
    ['  return ctx.registerInput(safeDefval, safeTitle, safeType, meta);',
      `  const selected = ctx.profile.version <= 4 ? ctx.stockLegacyRegisterInput(safeDefval, safeTitle, safeType, meta) : ctx.registerInput(safeDefval, safeTitle, safeType, meta);
  if(sourceName)return new StockLegacyInputSource(ctx, stockLegacySourceParts.has(selected) ? selected : sourceName);
  return ctx.profile.version===4&&safeType==="color"?pineColorInput(selected):selected;`],
    ['    return this.positionalArgs(ctx).map((e) => this.visit(e)).join(", ");',
      `    const isInput = stockLegacyInputCall(this, ctx.parent?.parent);
    return this.positionalArgs(ctx).map((e, index) => isInput && index === 0 ? stockLegacyInputDefault(this, e) : this.visit(e)).join(", ");`],
    ['    const value = ctx.arith_expr() ? this.visit(ctx.arith_expr()) : this.visit(ctx.arith_exprs());\n    return `${key2}: ${value}`;',
      `    const node = ctx.arith_expr() ?? ctx.arith_exprs();
    const value = ctx.id().getText() === "defval" && stockLegacyInputCall(this, ctx.parent?.parent?.parent)
      ? stockLegacyInputDefault(this, node) : this.visit(node);
    return \`\${key2}: \${value}\`;`],
    ['  registerInput(defval, title = "", type = "float", meta = {}) {',
      `  stockLegacyInputDefault(value, type, source) { return new StockLegacyInputDefault(value, type, source); }
  stockLegacyRegisterInput(defval, title, type, meta) {
    const key = this.currentCallKey();
    if (this.main) {
      const values = this.main.stockLegacyInputValues;
      return values?.has(key) ? values.get(key) : defval;
    }
    const selected = this.registerInput(defval, title, type, meta);
    (this.stockLegacyInputValues ??= new Map()).set(key, selected);
    return selected;
  }
  registerInput(defval, title = "", type = "float", meta = {}) {`],
    ['    let resolvedVal;\n    if (val6 && typeof val6.get === "function" && typeof val6.valueOf === "function") {',
      `    let resolvedVal;
    if (val6 instanceof StockLegacyInputSource) series.stockInputSource = val6.source;
    else if (series.stockInputSource !== undefined) series.stockInputSource = undefined;
    if (val6 && typeof val6.get === "function" && typeof val6.valueOf === "function") {`],
    ['  get(offset) {\n    const targetBarIndex =',
      `  // The expression thunk keeps the script's lexical variables. A source
  // input still refers to the same selected field on the requested bars.
  stockInputContext() {
    const active = (this.ctx.main ?? this.ctx).__sandbox?.ctx;
    return active !== this.ctx ? active : undefined;
  }
  get(offset) {
    if (this.stockInputSource !== undefined) {
      const active = this.stockInputContext();
      if (active) return stockLegacySourceValue(active, this.stockInputSource, offset);
    }
    const targetBarIndex =`],
    ['  valueOf() {\n    return this._val;',
      `  valueOf() {
    if (this.stockInputSource !== undefined) {
      const active = this.stockInputContext();
      if (active) return stockLegacySourceValue(active, this.stockInputSource, 0);
    }
    return this._val;`],
    ['    return String(this._val);', '    return String(this.valueOf());'],
    ['      locked: this._typeLocked', '      source: this.stockInputSource,\n      locked: this._typeLocked'],
    ['    this._typeLocked = m2.locked;', '    this.stockInputSource = m2.source;\n    this._typeLocked = m2.locked;'],
  ]
  for(const [site,replacement] of patches){
    if(upstream.split(site).length!==2)throw Error('Revalidate OpenPineScript input adapter: '+site)
    upstream=upstream.replace(site,()=>replacement)
  }
  return upstream
}
