// Static checks only. Never evaluate caller expressions or report option values.
const targets = [
  {
    name: "createIsolatedCollector",
    from: "@absolutejs/metrics/isolated",
    fields: {
      timeoutMs: "number",
      maxReplyBytes: "number",
      isolation: ["capped", "trusted-thread", "trusted-process"],
      parent: "string",
      memoryMiB: "number",
      cpuPercent: "number",
      maxTasks: "number",
    },
  },
  {
    name: "createMetricsRegistry",
    from: "@absolutejs/metrics",
    fields: {
      maxSources: "number",
      maxSamples: "number",
      maxBytes: "number",
      timeoutMs: "number",
    },
  },
];
function inspectMetrics(review, { absent, unknown }) {
  const { call, errors, pending } = review;
  const target = targets.find(
    (entry) => entry.name === call.name && entry.from === call.from,
  );
  for (const [key, kind] of Object.entries(target.fields)) {
    const field = call.argumentField?.(0, key);
    if (!field || field.literal === absent) {
      continue;
    }
    const { literal: value, callback } = field;
    if (value === unknown && callback === unknown) {
      pending.add(key);
      continue;
    }
    const valid = Array.isArray(kind)
      ? kind.includes(value)
      : kind === "function"
        ? callback === true
        : typeof value === kind;
    if (!valid) {
      errors.add(
        "Set " +
          key +
          " to " +
          (Array.isArray(kind) ? "one of " + kind.join(", ") : "a " + kind),
      );
      continue;
    }
    if (
      [
        "maxReplyBytes",
        "maxSamples",
        "maxSources",
        "memoryMiB",
        "maxTasks",
      ].includes(key) &&
      !(Number.isSafeInteger(value) && value > 0)
    )
      errors.add("Use a positive integer for " + key);
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "metrics diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectMetrics);
  },
};
