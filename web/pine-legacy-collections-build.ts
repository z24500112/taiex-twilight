// Patches apply to the pinned OpenPineScript v1–v4 worker.
export function adaptLegacyCollections(source: string) {
  for (const [key, defaultValue] of [['int', '0'], ['bool', 'false'], ['string', '""']]) {
    const before = `new_${key}: /* @__PURE__ */ __name((size2 = 0, initial_value = ${defaultValue}) => sized(size2, initial_value ?? ${defaultValue}), "new_${key}")`
    if (source.split(before).length !== 2) throw Error('Revalidate OpenPineScript array.new_' + key)
    source = source.replace(before, () => before
      .replace('initial_value = ' + defaultValue, 'initial_value = NaN')
      .replace('initial_value ?? ' + defaultValue, 'initial_value ?? NaN'))
  }
  const moments = /  \/\*\* Sample variance \(n-1\), matching `variance\(\)` elsewhere in the stdlib\. \*\/\n.*?(?=  \/\*\* `array\.join\(id, separator\)`)/s
  const registry = 'var GENERATED = getGeneratedRegistry();'
  for (const [before, after] of [
    ['  return a;\n}\n__name(arr, "arr");', '  stockCheckLegacyArraySlice(a);\n  return a;\n}\n__name(arr, "arr");'],
    ['arr(id, "slice").slice(Number(val(index_from)), Number(val(index_to)))',
      'stockLegacyArraySlice(arr(id, "slice"), Number(val(index_from)), Number(val(index_to)))'],
    ['arr(id, "includes").includes(val(value))', 'arr(id, "includes").indexOf(val(value)) !== -1'],
    ['    const isUserDefined = this.userFunctions.has(originalName);', `    const isUserDefined = this.userFunctions.has(originalName);
    if (this.version === 4 && !isUserDefined &&
        ["array.variance", "array.stdev", "array.covariance"].includes(originalName)) {
      const actual = ctx.fun_actual_args();
      const positional = actual?.pos_args() ? this.positionalArgs(actual.pos_args()).length : 0;
      const keywords = actual?.kw_args()?.kw_arg()?.length ?? 0;
      if (positional + keywords > this.registry[originalName].args.length)
        throw this.err(ctx, originalName + "(): too many arguments.");
    }`],
    [moments, `  variance: id => stockLegacyArrayVariance(finite(arr(id, "variance"))),
  stdev: id => Math.sqrt(stockLegacyArrayVariance(finite(arr(id, "stdev")))),
  covariance: (id1, id2) => stockLegacyArrayCovariance(arr(id1, "covariance"), arr(id2, "covariance")),
  standardize: id => {
    const values = arr(id, "standardize");
    const observations = finite(values);
    const mean = stockLegacyArrayMean(observations);
    const deviation = Math.sqrt(stockLegacyArrayVariance(observations, mean));
    return values.map(item => {
      const value = num(item);
      if (!Number.isFinite(value)) return NaN;
      return deviation === 0 ? 1 : (value - mean) / deviation;
    });
  },
`],
    [registry, registry + `
    GENERATED["array.standardize"] = {
      uses_context: false, args: ["id"], is_getter: false, is_value: false,
      returns: {kind: "scalar", type: "any"}, ref: array.standardize
    };
    const stockLegacyArraySlices = new WeakMap();
    function stockCheckLegacyArraySlice(values) {
      for (let slice = stockLegacyArraySlices.get(values); slice; slice = stockLegacyArraySlices.get(slice.parent)) {
        if (slice.start + slice.target.length > slice.parent.length)
          throw Error("Slice is out of bounds of the parent array.");
      }
    }
    function stockLegacyArraySlice(parent, start, end) {
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= parent.length ||
          end < start || end > parent.length)
        throw Error("In 'array.slice()' function. Invalid slice range [" + start + ", " + end + ") for array size " + parent.length + ".");
      // The position stays fixed when the parent changes. Resizing the
      // window inserts or removes the corresponding slots from the parent.
      const target = new Array(end - start);
      const resize = length => {
        const previous = target.length;
        if (length < previous) parent.splice(start + length, previous - length);
        else if (length > previous) parent.splice(start + previous, 0, ...new Array(length - previous));
        target.length = length;
      };
      const index = key => typeof key === "string" && /^(0|[1-9][0-9]*)$/.test(key) ? Number(key) : -1;
      const view = new Proxy(target, {
        get(array, key, receiver) {
          const i = index(key);
          if (i < 0) return Reflect.get(array, key, receiver);
          return i < array.length ? parent[start + i] : undefined;
        },
        set(array, key, value, receiver) {
          if (key === "length") {
            resize(value);
            return true;
          }
          const i = index(key);
          if (i < 0) return Reflect.set(array, key, value, receiver);
          if (i >= array.length) resize(i + 1);
          parent[start + i] = value;
          return true;
        },
        has(array, key) {
          const i = index(key);
          return i < 0 ? Reflect.has(array, key) : i < array.length;
        },
        deleteProperty(array, key) {
          const i = index(key);
          if (i < 0) return Reflect.deleteProperty(array, key);
          if (i < array.length) parent[start + i] = undefined;
          return true;
        }
      });
      stockLegacyArraySlices.set(view, {parent, start, target});
      return view;
    }
    function stockLegacyArrayMean(values) {
      return values.reduce((sum, value) => sum + value, 0) / values.length;
    }
    function stockLegacyArrayVariance(values, mean = stockLegacyArrayMean(values)) {
      return values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
    }
    function stockLegacyArrayCovariance(left, right) {
      if (left.length !== right.length) return NaN;
      const x = [], y = [];
      for (let i = 0; i < left.length; i++) {
        const first = num(left[i]), second = num(right[i]);
        if (!Number.isFinite(first) || !Number.isFinite(second)) continue;
        x.push(first);
        y.push(second);
      }
      const meanX = stockLegacyArrayMean(x), meanY = stockLegacyArrayMean(y);
      return x.reduce((sum, value, i) => sum + (value - meanX) * (y[i] - meanY), 0) / x.length;
    }
    `],
  ] as const) {
    if (source.split(before).length !== 2) throw Error('Revalidate OpenPineScript array adapter at ' + before)
    source = source.replace(before, () => after)
  }
  return source
}
