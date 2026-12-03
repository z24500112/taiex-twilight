// The first extreme is the high only when it is closer to the open. The
// equal-distance path starts toward the low in the Taiwan minute captures.
export const pineOrderPathSource = `function pineHighFirst(open, high, low) {
  return Math.abs(high - open) < Math.abs(open - low);
}
function pineBarPath(open, high, low, close) {
  return pineHighFirst(open, high, low) ? [open, high, low, close] : [open, low, high, close];
}
function pinePriceTouch(path, level, higher, start) {
  const origin = start ?? {at:0, price:path[0]};
  if (!Number.isFinite(origin.price) || !Number.isFinite(level)) return;
  const reached = price => higher ? price >= level : price <= level;
  if (reached(origin.price)) return origin;
  let previousPrice = origin.price;
  let previousPosition = origin.at;
  for (let i = Math.floor(origin.at) + 1; i < path.length; i++) {
    const nextPrice = path[i];
    if (reached(nextPrice)) {
      const fraction = (level - previousPrice) / (nextPrice - previousPrice);
      return {at:previousPosition + (i - previousPosition) * fraction, price:level};
    }
    previousPrice = nextPrice;
    previousPosition = i;
  }
}
// The limit can fill at the activation price if verification is already met.
function pineStopLimitPath(path, stop, limit, verifiedLimit, buying, activated) {
  const activation = activated ? {at:0, price:path[0]} : pinePriceTouch(path, stop, buying);
  if (!activation) return;
  const touch = pinePriceTouch(path, verifiedLimit, !buying, activation);
  const fill = touch === activation ? touch : touch && {at:touch.at, price:limit};
  return {activation, fill};
}
`
