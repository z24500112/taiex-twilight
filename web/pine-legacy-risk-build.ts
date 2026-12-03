// The original Pine broker handles the ledger and simulated price path for v1–v4.
export function adaptLegacyRisk(upstream: string) {
  const cappedLoop = '      if (rs.daily_filled_orders >= rs.max_intraday_filled_orders) break;'
  if (upstream.split(cappedLoop).length !== 3) throw Error('Revalidate OpenPineScript capped order queues')
  upstream = upstream.replaceAll(cappedLoop, '      if (this.ctx.profile.version > 4 && rs.daily_filled_orders >= rs.max_intraday_filled_orders) break;')
  const patches = [
    ['    if (!this.gated(when)) return;\n    void comment;\n    void alert_message;',
      '    if (!this.gated(when) || this.blocksRiskSubmission()) return;\n    void comment;\n    void alert_message;'],
    ['    if (!this.gated(when)) return false;\n    const lim = val4(limit);',
      '    if (!this.gated(when) || overridePrice === void 0 && this.blocksRiskSubmission()) return false;\n    const lim = val4(limit);'],
    ['    if (rs.is_halted) return false;\n    if (this.checkRiskHalt(rs)) return false;\n    if (rs.daily_filled_orders >= rs.max_intraday_filled_orders) return false;',
      '    if (!this.usesSessionRisk(rs) && this.checkRiskHalt(rs)) return false;'],
    ['    if (!this.gated(when)) return;\n    void alert_message;\n    const exits = this.getPendingExits();',
      '    if (!this.gated(when) || this.blocksRiskSubmission()) return;\n    void alert_message;\n    const exits = this.getPendingExits();'],
    ['  placeClose(order3, immediately) {\n    if',
      '  placeClose(order3, immediately) {\n    if (this.blocksRiskSubmission()) return;\n    if'],
    ['  fillClose(o, price) {\n    const ctx = this.ctx;',
      `  fillClose(o, price) {
    const before = this.ctx.filledOrderCount;
    this.executeMarketClose(o, price);
    if (this.ctx.filledOrderCount !== before) this.getRiskState().daily_filled_orders++;
  }
  executeMarketClose(o, price) {
    const ctx = this.ctx;`],
    ['  fillMarketOrders(price = this.ctx.open) {\n    const ctx = this.ctx;',
      `  fillMarketOrders(price = this.ctx.open) {
    const ctx = this.ctx;
    const risk = this.getRiskState();
    if (this.usesSessionRisk(risk)) this.syncRiskState();`],
    ['    if (this.riskGate(rs, high, low)) return;\n    this.processBarOrders(rs, high, low);',
      `    if (!this.usesSessionRisk(rs)) {
      if (!this.riskGate(rs, high, low)) this.processBarOrders(rs, high, low);
      return;
    }
    const previous = ctx.intrabar;
    ctx.intrabar = {cursor:0, price:ctx.open};
    try {
      while (this.processIntrabarStep()) {}
    } finally {
      ctx.intrabar = previous;
    }`],
    ['      const picked = this.pickIntrabar();',
      '      const rs = this.syncRiskState();\n      const picked = this.usesSessionRisk(rs) ? this.pickRiskPrice(rs) : this.pickIntrabar();'],
    ['  pickIntrabar() {\n    const ctx = this.ctx;',
      '  pickIntrabar(lastTick = 3) {\n    const ctx = this.ctx;'],
    ['    if (this.riskGate(rs, ctx.high, ctx.low)) return "none";',
      '    const managedRisk = this.usesSessionRisk(rs);\n    if (!managedRisk && this.riskGate(rs, ctx.high, ctx.low)) return "none";'],
    ['    const rest = [from, ...whole.slice(k + 1)];',
      '    const rest = [from, ...whole.slice(k + 1, lastTick + 1)];'],
    ['    ib.price = whole[i] + (whole[Math.min(i + 1, whole.length - 1)] - whole[i]) * (ib.cursor - i);\n    pick.run();',
      `    ib.price = whole[i] + (whole[Math.min(i + 1, whole.length - 1)] - whole[i]) * (ib.cursor - i);
    if (managedRisk) this.moveRiskPrice(rs, ib.cursor, ib.price);
    pick.run();`],
    ['    if (!pick) return "none";\n    ib.cursor =',
      `    if (!pick) return "none";
    if (managedRisk && pick.at > rs.pricePoint + 1e-9 && this.settleRiskPrice(rs)) return "picked";
    ib.cursor =`],
    ['    if (ctx.position.size === 0) return;\n    const exits = this.getPendingExits();\n    if (exits.size === 0) return;\n    const rs = this.syncRiskState();\n    if (rs.is_halted) return;',
      '    if (ctx.position.size === 0) return;\n    const exits = this.getPendingExits();\n    if (exits.size === 0) return;\n    const rs = this.syncRiskState();\n    if (!this.usesSessionRisk(rs) && rs.is_halted) return;'],
    ['    if (this.marketOrders.length > 0 || this.scriptMeta?.process_orders_on_close && this._pendingEntries?.size)\n      brokerFor(this).fillAtClose();\n    brokerFor(this).fillBreachedExitsAtClose();',
      `    const broker = brokerFor(this), risk = this._riskState;
    const managed = risk && broker.usesSessionRisk(risk);
    if (managed) broker.moveRiskPrice(broker.syncRiskState(), 3, this.close);
    if (this.marketOrders.length > 0 || this.scriptMeta?.process_orders_on_close && this._pendingEntries?.size)
      broker.fillAtClose();
    broker.fillBreachedExitsAtClose();
    if (managed) broker.settleRiskPrice(risk);`],
  ] as const
  for (const [site, replacement] of patches) {
    if (upstream.split(site).length !== 2) throw Error('Revalidate OpenPineScript strategy risk adapter at ' + site)
    upstream = upstream.replace(site, () => replacement)
  }
  const insert = '  syncRiskState() {\n    const ctx = this.ctx;\n    const rs = this.getRiskState();'
  if (upstream.split(insert).length !== 2) throw Error('Revalidate OpenPineScript risk state initialization')
  const exitNames = `const legacyRiskExit = {
    cap:'Close Position (Max number of filled orders in one day)',
    drawdown:'Close Position (Max Drawdown)',
    loss:'Close Position (Max intraday Loss)',
    streak:'Close Position (Max consecutive loss days)',
  };
`
  return exitNames + upstream.replace(insert, `  usesSessionRisk(rs) {
    return this.ctx.profile.version <= 4 &&
      (rs.max_intraday_filled_orders !== Infinity || rs.max_cons_loss_days !== Infinity ||
        Number.isFinite(rs.max_intraday_loss) || Number.isFinite(rs.max_drawdown));
  }
  blocksRiskSubmission() {
    const rs = this.ctx._riskState;
    if (!rs || !this.usesSessionRisk(rs)) return false;
    this.syncRiskState();
    return rs.is_halted || rs.sessionBlocked || rs.daily_filled_orders >= rs.max_intraday_filled_orders;
  }
  moveRiskPrice(rs, at, price) {
    if (rs.pricePoint !== at) rs.positionAtPoint = this.ctx.position.size;
    rs.pricePoint = at;
    rs.riskPrice = price;
  }
  updateRiskSession(rs) {
    const ctx = this.ctx;
    if (rs.riskBar === ctx.currentBarIndex) return;
    rs.riskBar = ctx.currentBarIndex;
    rs.pricePoint = undefined;
    this.moveRiskPrice(rs, 0, ctx.open);
    const {year, month, day} = zonedParts(ctx.time, ctx.timezone);
    const session = year * 10000 + month * 100 + day;
    const realized = this.netProfit();
    if (rs.riskSession !== session) {
      rs.cons_loss_days = realized < rs.sessionProfit ? rs.cons_loss_days + 1 : 0;
      rs.riskSession = session;
      rs.sessionProfit = realized;
      rs.sessionBlocked = false;
      rs.daily_filled_orders = 0;
      rs.start_equity = ctx.cash + ctx.openProfitAt(ctx.open);
    }
    if (rs.capAtNextOpen) {
      rs.capAtNextOpen = false;
      const before = ctx.filledOrderCount;
      this.closeAt(legacyRiskExit.cap, ctx.open, legacyRiskExit.cap);
      if (ctx.filledOrderCount !== before) rs.daily_filled_orders++;
      rs.sessionBlocked = rs.daily_filled_orders >= rs.max_intraday_filled_orders;
    }
  }
  settleRiskPrice(rs) {
    const ctx = this.ctx;
    if (rs.is_halted) return false;
    const profit = this.netProfit(), equity = ctx.initialCapital + profit;
    rs.peak_equity = Math.max(rs.peak_equity, equity);
    const exceeds = (basis, value, threshold, units) => Number.isFinite(threshold) &&
      basis - value >= (isPercentType(units) ? basis * threshold / 100 : threshold);
    const before = ctx.filledOrderCount, price = rs.riskPrice;
    if (profit < rs.sessionProfit && rs.cons_loss_days + 1 >= rs.max_cons_loss_days) {
      rs.is_halted = true;
      // The forced order and the user order can share a tick. The staged order
      // reduces the quantity held before that tick, including any excess.
      const held = rs.positionAtPoint || ctx.position.size;
      if (held) this.entry(legacyRiskExit.streak, held > 0 ? direction.short : direction.long,
        Math.abs(held), NaN, NaN, '', oca.none, '', undefined, '', price, false, true);
    } else if (exceeds(rs.peak_equity, equity, rs.max_drawdown, rs.max_drawdown_type)) {
      rs.is_halted = true;
      this.closeAt(legacyRiskExit.drawdown, price, legacyRiskExit.drawdown);
    } else if (!rs.sessionBlocked && rs.daily_filled_orders >= rs.max_intraday_filled_orders) {
      rs.sessionBlocked = true;
      if (rs.pricePoint >= 3 && ctx.position.size) rs.capAtNextOpen = true;
      else this.closeAt(legacyRiskExit.cap, price, legacyRiskExit.cap);
    } else if (!rs.sessionBlocked && ctx.position.size &&
      exceeds(rs.start_equity, ctx.cash + ctx.openProfitAt(price), rs.max_intraday_loss, rs.max_intraday_loss_type)) {
      rs.sessionBlocked = true;
      this.closeAt(legacyRiskExit.loss, price, legacyRiskExit.loss);
    }
    return ctx.filledOrderCount !== before;
  }
  pickRiskPrice(rs) {
    const ctx = this.ctx, ib = ctx.intrabar;
    const path = pineBarPath(ctx.open, ctx.high, ctx.low, ctx.close);
    for (let tick = Math.ceil(ib.cursor); tick < path.length; tick++) {
      if (this.pickIntrabar(tick) === 'picked') return 'picked';
      if (this.settleRiskPrice(rs)) return 'picked';
      ib.cursor = tick;
      ib.price = path[tick];
      this.moveRiskPrice(rs, tick, ib.price);
      if (this.settleRiskPrice(rs)) return 'picked';
    }
    return 'none';
  }
  syncRiskState() {
    const ctx = this.ctx;
    const rs = this.getRiskState();
    if (this.usesSessionRisk(rs)) { this.updateRiskSession(rs); return rs; }`)
}
