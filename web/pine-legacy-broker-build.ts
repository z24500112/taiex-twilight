import { pineOrderPathSource } from './pine-order-path-build.ts'
import { adaptLegacyRisk } from './pine-legacy-risk-build.ts'

// Match conditional entries in the same broker that handles their sizing,
// slippage, risk checks and ledger. Exits keep their bracket semantics.
export function adaptLegacyBroker(upstream: string) {
  const positionGetters=[
    ['max_contracts_held_long','float','ctx.position.stockMaxLong ?? 0'],
    ['max_contracts_held_short','float','ctx.position.stockMaxShort ?? 0'],
    ['max_contracts_held_all','float','ctx.maxContractsHeld'],
    ['position_entry_name','string','ctx.position.entryId ?? ""'],
  ].map(([name,type,value])=>`    "strategy.${name}": {
      uses_context: true, args: [], is_getter: true, is_value: false,
      returns: {kind:"series",type:"${type}"}, ref: (ctx) => ${value}
    },`).join('\n')
  const patches = [
    ['    "strategy.position_size": {',positionGetters+'\n    "strategy.position_size": {'],
    // The position record survives a flat interval and is cloned with the broker
    // on rollback. Update the directional peaks at each fill, including intrabar fills.
    ['    if (held > ctx.maxContractsHeld) ctx.maxContractsHeld = held;',
      `    if (held > ctx.maxContractsHeld) ctx.maxContractsHeld = held;
    if (isLong) ctx.position.stockMaxLong = Math.max(ctx.position.stockMaxLong ?? 0, held);
    else ctx.position.stockMaxShort = Math.max(ctx.position.stockMaxShort ?? 0, held);`],
    ['var fixed = "strategy.fixed";','var fixed = "fixed";'],
    ['var cash = "strategy.cash";','var cash = "cash_per_order";'],
    ['var percent_of_equity = "strategy.percent_of_equity";','var percent_of_equity = "percent_of_equity";'],
    ['percent: "commission.percent"','percent: "percent"'],
    ['cash_per_contract: "commission.cash_per_contract"','cash_per_contract: "cash_per_contract"'],
    ['cash_per_order: "commission.cash_per_order"','cash_per_order: "cash_per_order"'],
    ['    "strategy.direction.long": {',`    "strategy.direction.all": {
      uses_context: false, args: [], is_getter: false, is_value: true,
      returns: {kind:"scalar", type:"string"}, ref: "all"
    },
    "strategy.direction.long": {`],
    ['var oca = {\n  cancel: "cancel",\n  reduce: "reduce",\n  none: "none"',
      'var oca = {\n  cancel: "ONE_CANCEL_OTHERS",\n  reduce: "REDUCE_SIZE",\n  none: "NONE"'],
    ['str2("default_qty_type") ?? "strategy.fixed"','str2("default_qty_type") ?? fixed'],
    ['str2("commission_type") ?? "commission.percent"','str2("commission_type") ?? commission.percent'],
    ['options: ["strategy.fixed", "strategy.cash", "strategy.percent_of_equity"]','options: [fixed, cash, percent_of_equity]'],
    ['options: ["commission.percent", "commission.cash_per_contract", "commission.cash_per_order"]',
      'options: [commission.percent, commission.cash_per_contract, commission.cash_per_order]'],
    ['current: String(meta.default_qty_type ?? "strategy.fixed")','current: String(meta.default_qty_type ?? fixed)'],
    ['was("default_qty_type", meta.default_qty_type ?? "strategy.fixed")','was("default_qty_type", meta.default_qty_type ?? fixed)'],
    ['current: String(meta.commission_type ?? "commission.percent")','current: String(meta.commission_type ?? commission.percent)'],
    ['was("commission_type", meta.commission_type ?? "commission.percent")','was("commission_type", meta.commission_type ?? commission.percent)'],
    // On the Taiwan market the native v1-v4 market entries use the signal
    // close for sizing, even when the next open gaps. Execution uses the open.
    ['          this.sizingPriceFor(o.placedClose)', '          Number.isFinite(o.placedClose) ? o.placedClose : void 0'],
    ['  floorsToMinContract() {\n    return false;', '  floorsToMinContract() {\n    return true;'],
    ['function grossloss(ctx) {\n  return ctx.trades.reduce((total, t) => total - Math.min(t.pnl, 0), 0);',
      'function grossloss(ctx) {\n  const paidOnOpen = ctx.position.size === 0 ? 0 : ctx.position.entryCommission ?? 0;\n  return ctx.trades.reduce((total, t) => total - Math.min(t.pnl, 0), paidOnOpen);'],
    ['    position: { ...ctx.position },', `    position: { ...ctx.position, entries: ctx.position.entries?.map(entry => {
      const qty = Math.abs(entry.qty);
      const gross = (ctx.close - entry.price) * qty * Math.sign(ctx.position.size) * ctx.pointvalue;
      const exitFee = brokerFor(ctx).commissionFor(ctx.close, qty);
      return { ...entry, pnl: gross - entry.commission - exitFee };
    }) },`],
    [`    if (rs.allow_entry_in !== "all") {
      if (isLong && rs.allow_entry_in !== direction.long) return false;
      if (!isLong && rs.allow_entry_in !== direction.short) return false;
    }
    if (this.pyramidingBlocks(isLong, exempt)) return false;
    const modelPrice = overridePrice !== void 0 ? overridePrice : ctx.close;
    const currentPrice = viaLimit ? this.toTick(modelPrice) : this.toTick(this.slip(modelPrice, isLong));`,
      `    const modelPrice = overridePrice !== void 0 ? overridePrice : ctx.close;
    const currentPrice = viaLimit ? this.toTick(modelPrice) : this.toTick(this.slip(modelPrice, isLong));
    if (!exempt && rs.allow_entry_in !== "all" && rs.allow_entry_in !== dir) {
      if (ctx.position.size === 0 || (ctx.position.size > 0) === isLong) return false;
      this.closeEntries(Math.abs(ctx.position.size), currentPrice, void 0, {id: \`Reverse for \${id}\`, exitId:id});
      rs.daily_filled_orders++;
      return true;
    }
    if (this.pyramidingBlocks(isLong, exempt)) return false;`],
    [`    if (rs.max_position_size !== Infinity) {
      const currentAbs = Math.abs(ctx.position.size);
      const sameDir = isLong && ctx.position.size >= 0 || !isLong && ctx.position.size <= 0;
      if (sameDir) {
        const remaining = rs.max_position_size - currentAbs;
        if (remaining <= 0) return false;
        if (numQty > remaining) numQty = remaining;
      }
    }`,
      `    if (!exempt && rs.max_position_size !== Infinity) {
      const held = ctx.position.size && (ctx.position.size > 0) === isLong ? Math.abs(ctx.position.size) : 0;
      const remaining = this.floorToMinContract(Math.max(0, rs.max_position_size - held));
      if (remaining <= 0) return false;
      numQty = Math.min(numQty, remaining);
    }`],
    ['const whole = Math.abs(ctx.high - ctx.open) <= Math.abs(ctx.open - ctx.low) ? [ctx.open, ctx.high, ctx.low, ctx.close] : [ctx.open, ctx.low, ctx.high, ctx.close];',
      'const whole = pineBarPath(ctx.open, ctx.high, ctx.low, ctx.close);'],
    ['const points = path ?? (Math.abs(high - open2) <= Math.abs(open2 - low) ? [open2, high, low, close2] : [open2, low, high, close2]);',
      'const points = path ?? pineBarPath(open2, high, low, close2);'],
    // An attached exit can observe only the price path after its lot filled.
    // Keep the exit's place on the original path when sorting all candidates.
    ['        const path = levelsFixed ? shared ??= this.walkExit(exit2, unit, unit.basis, isLong, ctx.open, high, low, ctx.close) : this.walkExit(exit2, unit, unit.basis, isLong, ctx.open, high, low, ctx.close);\n        if (path.hit) hits.push({ exitId, exit: exit2, unit, hit: path.hit, at: path.at });',
      `        const openedAt = entryPositions.get(unit.uid) ?? 0;
        const segment = Math.floor(openedAt), fraction = openedAt - segment;
        const prices = openedAt === 0 ? path : [
          path[segment] + ((path[segment + 1] ?? path[segment]) - path[segment]) * fraction,
          ...path.slice(segment + 1),
        ];
        const scan = () => this.walkExit(exit2, unit, unit.basis, isLong, prices[0], high, low, ctx.close, prices);
        const result = levelsFixed && openedAt === 0 ? shared ??= scan() : scan();
        if (result.hit) {
          const at = result.at < 1 ? openedAt + result.at * (1 - fraction) : segment + result.at;
          hits.push({exitId, exit:exit2, unit, hit:result.hit, at});
        }`],
    ['      placedBar: existing ? existing.placedBar : ctx.currentBarIndex,\n      oca_name: oca_name || "",\n      oca_type:',
      `      placedBar: existing ? existing.placedBar : ctx.currentBarIndex,
      submittedBar: ctx.currentBarIndex,
      stopActivated: existing?.stopActivated && existing.dir === dir && existing.stop === stp,
      oca_name: oca_name || "",
      oca_type:`],
    ['    if (ctx.marketOrders.length === 0) return;\n    if (this.fillsOnClose()) {\n      this.fillMarketOrders(ctx.close);\n      return;\n    }',
      `    if (this.fillsOnClose()) {
      this.fillMarketOrders(ctx.close);
      if (this.getPendingEntries().size) this.processEntryOrders(this.syncRiskState(), [ctx.close], true);
      return;
    }
    if (ctx.marketOrders.length === 0) return;`],
    ['    if (this.marketOrders.length > 0) brokerFor(this).fillAtClose();',
      `    if (this.marketOrders.length > 0 || this.scriptMeta?.process_orders_on_close && this._pendingEntries?.size)
      brokerFor(this).fillAtClose();`],
    ['        process_orders_on_close: Boolean(arg("process_orders_on_close")),',
      `        process_orders_on_close: Boolean(arg("process_orders_on_close")),
        backtest_fill_limits_assumption: Math.max(0, num4("backtest_fill_limits_assumption", 0)),`],
    // The original v1 through v3 strategies also run again after a fill.
    ['    return this.profile.version >= 4 && Boolean(this.scriptMeta?.calc_on_order_fills);',
      '    return Boolean(this.scriptMeta?.calc_on_order_fills);'],
    ['function cancel_all(ctx) {\n  return brokerFor(ctx).cancel_all();\n}',
      `function cancel_all(ctx, when) {
  const broker = brokerFor(ctx);
  if (broker.gated(when)) return broker.cancel_all();
}`],
    ['    "strategy.cancel_all": {\n      uses_context: true,\n      args: [],',
      '    "strategy.cancel_all": {\n      uses_context: true,\n      args: ["when"],'],
    // A trail placed for an existing position can arm at the close or the
    // price of a fill callback. The next bar can open through that stop.
    ['    const units = existing?.units ?? [];\n    for (const t of trades) {',
      `    const units = existing?.units ?? [];
    const trailPrice = val4(trail_price), trailPoints = val4(trail_points), trailOffset = val4(trail_offset);
    const currentPrice = ctx.intrabar?.price ?? ctx.close;
    const isLong = pos.size > 0, side = isLong ? 1 : -1;
    const tick = ctx.mintick > 0 ? ctx.mintick : 0.01;
    const trailPeakAtPlacement = basis => {
      const activation = this.pairLevel(trailPrice, basis + side * trailPoints * tick, isLong, true);
      return Number.isFinite(trailOffset) && side * (currentPrice - activation) >= 0 ? currentPrice : Number.NaN;
    };
    if (existing && (!Object.is(existing.trail_price, trailPrice) || !Object.is(existing.trail_points, trailPoints))) {
      for (const unit of units) if (!unit.filled) unit.trail_peak = trailPeakAtPlacement(unit.basis);
    }
    for (const t of trades) {`],
    ['      units.push({ uid: t.uid, id: t.id, basis: t.price, opened: t.opened, placedBar: ctx.currentBarIndex, trail_peak: Number.NaN, filled: false });',
      `      units.push({uid:t.uid, id:t.id, basis:t.price, opened:t.opened, placedBar:ctx.currentBarIndex,
        trail_peak:trailPeakAtPlacement(t.price), filled:false});`],
    ['      trail_price: val4(trail_price),\n      trail_points: val4(trail_points),\n      trail_offset: val4(trail_offset),',
      '      trail_price: trailPrice,\n      trail_points: trailPoints,\n      trail_offset: trailOffset,'],
    // v4 also executes marketable fixed exit legs at the submission close.
    ['  fillsBreachedExitAtClose() {\n    return false;\n  }',
      '  fillsBreachedExitAtClose() {\n    return this.ctx.profile.version >= 4;\n  }'],
    // Move the trigger by the verification slack. Within a price segment the
    // limit still fills at its order price. A verified gap fills at the open.
    ['  applyEntryOCA(entries, filledOrder, price) {',
      `  exitLimitThreshold(price, side, tick) {
    const ticks = this.ctx.scriptMeta?.backtest_fill_limits_assumption ?? 0;
    return this.exactTick(price + side * ticks * tick);
  }
  applyEntryOCA(entries, filledOrder, price) {`],
    ['        const limitHit = !Number.isNaN(limit) && s * ctx.close >= s * limit;',
      '        const limitHit = s * ctx.close >= s * this.exitLimitThreshold(limit, s, tick);'],
    ['    const limit = m2(this.levelToTick(this.pairLevel(ex.limit, away(ex.profit, true), isLong, true), isLong));',
      `    const limit = m2(this.levelToTick(this.pairLevel(ex.limit, away(ex.profit, true), isLong, true), isLong));
    const verifiedLimit = this.exitLimitThreshold(limit, 1, tick);`],
    ['    if (!Number.isNaN(limit) && p[0] >= limit) return done(p[0], "limit");',
      '    if (p[0] >= verifiedLimit) return done(p[0], "limit");'],
    ['        if (!Number.isNaN(limit) && b >= limit) {\n          const px = Math.max(limit, a);\n          return done(px, "limit", i - 1 + (px - a) / (b - a));\n        }',
      `        if (b >= verifiedLimit) {
          const crossing = Math.max(verifiedLimit, a);
          return done(limit, "limit", i - 1 + (crossing - a) / (b - a));
        }`],
  ]
  for (const [before, after] of patches) {
    if (upstream.split(before).length !== 2) throw Error('Revalidate OpenPineScript conditional entry adapter')
    upstream = upstream.replace(before, after)
  }

  function replaceBlock(start: string, end: string, replacement: string) {
    const from = upstream.indexOf(start)
    const through = upstream.indexOf(end, from)
    if (from < 0 || through < 0 || upstream.indexOf(start, from + start.length) >= 0)
      throw Error('Revalidate OpenPineScript pending entry processing')
    upstream = upstream.slice(0, from) + replacement + upstream.slice(through)
  }

  replaceBlock('    const reach = /* @__PURE__ */ __name((level, up) => {', '    const exits = this.getPendingExits();',
    `    let best = null;
    const consider = candidate => {
      if (!best || candidate.at < best.at || candidate.at === best.at && candidate.rank < best.rank) best = candidate;
    };
    const entries = this.getPendingEntries();
    for (const [id, order] of entries) {
      if (rs.daily_filled_orders >= rs.max_intraday_filled_orders) break;
      if (!this.livesYet(order.placedBar) || this.pyramidingBlocks(order.dir === direction.long, order.exempt === true)) continue;
      const plan = this.entryPlan(order, rest);
      if (plan.activation && !order.stopActivated) {
        consider({at:global(plan.activation.at), rank:-1, run:()=>{order.stopActivated = true}});
      } else if (plan.fill) {
        consider({at:global(plan.fill.at), rank:0, run:()=>this.fillPendingEntry(entries, id, order, plan)});
      }
    }
`)

  replaceBlock('  processBarOrders(rs, high, low) {\n    const ctx = this.ctx;\n    const entries = this.getPendingEntries();',
    '    if (ctx.position.size === 0) return;',
    `  entryPlan(order, path) {
    const buying = order.dir === direction.long;
    const limit = this.levelToTick(order.limit, !buying);
    const stop = this.levelToTick(order.stop, buying);
    if (!Number.isFinite(limit)) return {onLimit:false, level:stop, fill:pinePriceTouch(path, stop, buying)};
    const ticks = this.ctx.scriptMeta?.backtest_fill_limits_assumption ?? 0;
    const tick = this.ctx.mintick;
    const verified = this.exactTick(limit + (buying ? -1 : 1) * (tick > 0 ? ticks * tick : 0));
    if (Number.isFinite(stop)) {
      return {onLimit:true, level:limit, verified, ...pineStopLimitPath(path, stop, limit, verified, buying, order.stopActivated)};
    }
    const touch = pinePriceTouch(path, verified, !buying);
    const fill = touch && {at:touch.at, price:touch.at === 0 ? touch.price : limit};
    return {onLimit:true, level:limit, verified, fill};
  }
  fillPendingEntry(entries, id, order, plan) {
    const price = plan.fill.price;
    const prior = this.ctx.position.entries?.at(-1)?.uid;
    const sizingPrice = this.sizingPriceFor(plan.onLimit ? plan.level : void 0);
    const filled = this.entry(id, order.dir, order.qty, Number.NaN, Number.NaN, order.oca_name, order.oca_type,
      "", void 0, "", price, plan.onLimit, order.exempt, sizingPrice);
    if (filled) {
      entries.delete(id);
      this.applyEntryOCA(entries, order, sizingPrice ?? price);
      const entry = this.ctx.position.entries?.at(-1);
      if (entry?.id === id && entry.uid !== prior) return entry.uid;
    } else if (!this.pyramidingBlocks(order.dir === direction.long, order.exempt === true)) {
      entries.delete(id);
    }
  }
  processEntryOrders(rs, path, atClose = false) {
    const entries = this.getPendingEntries(), pending = [], entryPositions = new Map();
    for (const [id, order] of entries) {
      if (atClose ? order.submittedBar !== this.ctx.currentBarIndex : !this.livesYet(order.placedBar)) continue;
      const plan = this.entryPlan(order, path);
      if (plan.activation) order.stopActivated = true;
      if (plan.fill) {
        const distance = plan.fill.at === 0 ? Math.abs((plan.verified ?? plan.level) - path[0]) : 0;
        pending.push({id, order, plan, distance});
      }
    }
    pending.sort((a,b) => a.plan.fill.at - b.plan.fill.at ||
      Number(a.plan.onLimit) - Number(b.plan.onLimit) || a.distance - b.distance);
    for (const {id, order, plan} of pending) {
      if (rs.daily_filled_orders >= rs.max_intraday_filled_orders) break;
      if (entries.get(id) === order) {
        const uid = this.fillPendingEntry(entries, id, order, plan);
        if (uid !== undefined && plan.fill.at > 0) entryPositions.set(uid, plan.fill.at);
      }
    }
    return entryPositions;
  }
  processBarOrders(rs, high, low) {
    const ctx = this.ctx;
    const path = pineBarPath(ctx.open, high, low, ctx.close);
    const entryPositions = this.processEntryOrders(rs, path);
`)
  return pineOrderPathSource + adaptLegacyRisk(upstream)
}
