# @absolutejs/metrics

Prometheus counters, gauges, cumulative histogram families, collectors, and an authenticated Elysia exposition plugin for AbsoluteJS services.

Prometheus / OpenMetrics exposure for the AbsoluteJS substrate. Every
substrate package already exposes a typed `metrics()` snapshot — this
package converts those snapshots into the scrape format Prometheus,
VictoriaMetrics, Grafana Agent, OTLP collectors, etc. all understand.

## Why

The substrate ships instrumentation but no exposure path. Operators
wire one `metricsPlugin()` and every `metrics()` shape across the
substrate becomes a scrape target — no hand-rolled `/metrics` per
service.

## Install

```bash
bun add @absolutejs/metrics
```

`elysia` is an optional peer dep (only needed for `metricsPlugin`).

## Usage

```ts
import { Elysia } from 'elysia';
import { createMetricsRegistry, metricsPlugin } from '@absolutejs/metrics';
import { runtimeCollector } from '@absolutejs/metrics/runtime';
import { routerCollector } from '@absolutejs/metrics/router';
import { egressCollector } from '@absolutejs/metrics/egress';
import {
	queueCollector,
	wakeSchedulerCollector
} from '@absolutejs/metrics/queue';
import { syncCollector } from '@absolutejs/metrics/sync';
import { secretsCollector } from '@absolutejs/metrics/secrets';
import { auditCollector } from '@absolutejs/metrics/audit';
import { dispatchCollector } from '@absolutejs/metrics/dispatch';
import { errorsCollector } from '@absolutejs/metrics/errors';
import { logsCollector } from '@absolutejs/metrics/logs';

const registry = createMetricsRegistry();
registry.register(
	'runtime',
	runtimeCollector(() => runtime.metrics())
);
registry.register(
	'router',
	routerCollector(() => router.metrics())
);
registry.register(
	'egress',
	egressCollector(() => egressGuard.metrics())
);
registry.register(
	'queue',
	queueCollector(() => worker.metrics())
);
registry.register(
	'billing-wakes',
	wakeSchedulerCollector(() => billingScheduler.metrics(), {
		labels: { scheduler: 'billing' }
	})
);
registry.register(
	'sync',
	syncCollector(() => engine.metrics())
);
registry.register(
	'secrets',
	secretsCollector(() => broker.metrics())
);
registry.register(
	'audit',
	auditCollector(() => audit.metrics())
);
registry.register(
	'dispatch',
	dispatchCollector(() => dispatcher.metrics())
);
registry.register(
	'errors',
	errorsCollector(() => tracker.metrics())
);
registry.register(
	'logs',
	logsCollector(() => logger.metrics())
);

const app = new Elysia().use(await metricsPlugin({ registry, authorize: verifyMetricsReader }));
//        GET /metrics → Prometheus text
```

On a listener reachable outside a trusted scrape network, authorize before any
collector runs:

```ts
const app = new Elysia().use(
	await metricsPlugin({
		registry,
		authorize: (request) =>
			request.headers.get('authorization') === `Bearer ${scrapeToken}`
	})
);
```

Output looks like:

```text
# HELP abs_runtime_active Tenants currently active in the runtime
# TYPE abs_runtime_active gauge
abs_runtime_active 3
# HELP abs_queue_completed_total Successful job completions
# TYPE abs_queue_completed_total counter
abs_queue_completed_total 1057
# HELP abs_sync_subscriptions Active subscriptions across collections
# TYPE abs_sync_subscriptions gauge
abs_sync_subscriptions 142
…
```

## Collectors

Each substrate package gets its own subpath import:

| Subpath                          | Source                       |
| -------------------------------- | ---------------------------- |
| `@absolutejs/metrics/runtime`    | `@absolutejs/runtime`        |
| `@absolutejs/metrics/router`     | `@absolutejs/router`         |
| `@absolutejs/metrics/egress`     | runtime egress guard         |
| `@absolutejs/metrics/queue`      | `@absolutejs/queue`          |
| `@absolutejs/metrics/sync`       | `@absolutejs/sync` engine    |
| `@absolutejs/metrics/secrets`    | `@absolutejs/secrets` broker |
| `@absolutejs/metrics/rate-limit` | `@absolutejs/rate-limit`     |
| `@absolutejs/metrics/audit`      | `@absolutejs/audit`          |
| `@absolutejs/metrics/dispatch`   | `@absolutejs/dispatch`       |
| `@absolutejs/metrics/errors`     | `@absolutejs/errors` tracker |
| `@absolutejs/metrics/logs`       | `@absolutejs/logs` logger    |

The substrate packages aren't hard deps. Each collector takes a
`() => <metrics shape>` function — pass `() => instance.metrics()`
and TypeScript's structural typing handles the rest.

`@absolutejs/metrics/handoff` exposes `handoffCollector()`. It exports only
the closed handoff source/outcome vocabularies as labels; correlation ids,
services, operations, messages, and references are intentionally excluded to
prevent unbounded metric cardinality.

## Custom metrics

```ts
import { counter, gauge } from '@absolutejs/metrics';

registry.register('app', () => [
	counter('myapp_requests_total', requestCount, {
		help: 'Total HTTP requests',
		labels: { route: '/api/users' }
	}),
	gauge('myapp_workers', activeWorkers, {
		help: 'Currently running workers'
	})
]);
```

## Naming

Convention: `abs_<source>_<metric>` for substrate metrics
(`abs_runtime_active`, `abs_queue_completed_total`). Your app's
metrics should use `<app>_<metric>` so they don't collide.

Counters end in `_total`. Gauges don't. (Per Prometheus naming
conventions.)

## When a source fails

A source that throws, returns a name Prometheus refuses, or takes longer than 10
seconds (`createMetricsRegistry({ timeoutMs })`) is left out, and the others
still render. `abs_metrics_source_up{source="…"}` is 0 for it, so you can alert
on it. The scrape answers 500 only when every source failed. A source that is
still busy is never started a second time. `collect()` still throws when any
source fails.

## Health checks

`@absolutejs/metrics/health` gives a status page its checks, for
[`@absolutejs/health`](https://github.com/absolutejs/health):

```ts
import { createHealthChecker } from '@absolutejs/health';
import { createMetricsHealthChecks } from '@absolutejs/metrics/health';

const checker = createHealthChecker({ checks: createMetricsHealthChecks() });
```

| Check                       | Warns                                                                                                | Fails                                                       |
| --------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `metrics_sources`           | 1% of a source's reads failed, or one hasn't finished for a minute (each source is judged by itself) | 3 in a row or half of them; at once for refused credentials |
| `metrics_collection`        | metrics were collected regularly and then weren't, for 10 times the usual gap and at least 5 minutes | never: it may have been stopped on purpose                  |
| `metrics_access`            | at least 3 requests were refused and none let in, or `authorize` threw                               | `authorize` threw 3 times in a row or half the time         |
| `metrics_series`            | two metrics have the same name and labels, or one has no number                                      | never                                                       |
| `metrics_compute_dashboard` | 1% of the dashboard's reads failed                                                                   | 3 in a row or half of them                                  |

All of them are for the team; `describe` can make one public. Everything records
as it runs, and quiet is never broken: an app nobody collects metrics from
passes. Messages never hold the name of a source, metric or label.

Options: `windowMs` (15 min), `failAfter` (3), `warnShare` (0.01),
`stuckAfterMs` (1 min), `graceMs` (2 min after start, while a failing check
passes with `observed.wouldBe`), `exclude`, `describe` and `group`. The log is
per process: each instance reports what it saw itself.

## License

BSL-1.1 with named carveout against hosted observability platforms
(Datadog, Grafana Cloud, New Relic, etc.). Change date: 2030-05-31
(Apache 2.0).

## Compute pools

With `@absolutejs/compute` 0.3 or later, register one collector per pool.
Use the same worker pool for your HTTP routes and Queue handlers. A pool
with metrics disabled reports gauges only. Add a static pool label when
registering multiple pools in one process.

```ts
import { createPool } from '@absolutejs/compute';
import { createMetricsRegistry, metricsPlugin } from '@absolutejs/metrics';
import { computeCollector } from '@absolutejs/metrics/compute';
import { Elysia } from 'elysia';

const pool = createPool({
	maxWorkers: 2,
	reserveForeground: 'auto',
	metrics: true
});
const registry = createMetricsRegistry();
registry.register(
	'reports',
	computeCollector(pool.metrics, {
		labels: { pool: 'reports' }
	})
);
const token = process.env.METRICS_TOKEN?.trim();
if (!token) throw new Error('Set METRICS_TOKEN before exposing metrics');
const app = new Elysia().use(
	await metricsPlugin({
		registry,
		authorize: (request) =>
			request.headers.get('authorization') === 'Bearer ' + token
	})
);
```

Scrape `GET /metrics` with a bearer token over a private or TLS-protected
connection. The collector uses fixed `workload` and `outcome` labels.
Keep request data out of static labels. Register the Queue collector
separately for job activity and retries. Compute sees only work
submitted to this pool.

### Check your reservation

Average fraction of available slots occupied over five minutes per pool
and scrape target, including worker startup and transport. Exclude pools
with zero capacity. This measures wall time in occupied slots.

```promql
sum without (workload) (rate(abs_compute_busy_seconds_total[5m]))
  / (abs_compute_capacity > 0)
```

Foreground p99 seconds waiting for a worker. Replace `queue` with
`execution` for handler wall time or `total` for end-to-end call time.
Queue observations include cancelled waits. Handler observations require
a reply. Total includes admission failures, so check the counters too.

```promql
histogram_quantile(0.99,
  sum by (job, instance, pool, le) (
    rate(abs_compute_queue_seconds_bucket{workload="foreground"}[5m])
  )
)
```

```promql
avg_over_time(abs_compute_reservation_blocked[5m])
```

This last query shows the fraction of scrapes when background work was
waiting despite a free slot. If it stays high and foreground waits are low,
try a smaller reservation under representative load. If foreground waits
rise with both slots occupied, compare a larger reservation or a separate
pool. Check `abs_compute_tasks_total` for OVERLOADED, TIMEOUT and NO_CAPACITY.
A full shared pending queue can reject calls even when a reservation exists.
Scrape gauges can miss short bursts. Compare latency histograms and rejection
rates before changing concurrency.

### Worker processes

With Compute 0.5.1+ and Metrics 0.6.1+, set `isolation: 'process'` and
`metrics: true` on the pool above. The same collector and authenticated
dashboard show one row per occupied or previously used slot.
`process_slot` is reserved for these series. Each slot keeps three counters
under `abs_compute_process_` — `starts_total`, `unexpected_exits_total` and
`restarts_total`. Restarts count replacement launches following unexpected
exits. Planned retirements, including timeouts, do not inflate them.

The `state` gauge encodes stopped (0), starting (1), idle (2), foreground (3),
background (4) and retiring (5). `resident_memory_bytes`, `cpu_seconds` and
`sample_age_seconds` describe the current child when measurable. The CPU
gauge resets with each new child. The dashboard computes utilization only
between fresh samples from the same child. 100% corresponds to one core.
Compute 0.5.2+ supports live samples during synchronous calls on Linux
with procfs, macOS and Windows. Check the sample age when system access
is restricted. An unavailable reading can fall back to the last reply.

With Compute process limits and Metrics 0.6.2+, the panel also shows
Linux cgroup memory and task counts. The `abs_compute_group_` series
include `memory_bytes` and `tasks` gauges plus `oom_kills_total`,
`throttled_periods_total` and `task_rejections_total` counters. These cover
the whole pool and its descendants. A task rejection here means the kernel
refused a new process or thread. Check `OVERLOADED` for Compute queue
admission failures. Unavailable controller readings are omitted.

### Live Compute dashboard

Enable the dashboard on the same Elysia plugin that serves Prometheus.
Register `computeCollector(pool.metrics, { labels: { pool: 'api' } })`
as above, with a different static pool label per pool. Set `metrics: true`
on each pool to include timings.

```ts
const token = process.env.METRICS_TOKEN?.trim();
const plugin = await metricsPlugin({
	registry,
	computeDashboard: !!token,
	authorize: (request) =>
		!!token && request.headers.get('authorization') === 'Bearer ' + token
});
```

Visit `/metrics/compute` over HTTPS or loopback. Browser navigation must
already be authorized, for example by a verified session or an authenticated
gateway supplying the header above. The shell, data and scrape all use the
same check. Leave the token blank to use an existing same-origin session or
enter a bearer token for the data request. Never put tokens in URLs.
A custom scrape path replaces the `/metrics` prefix. The dashboard is off
by default and requires an authorization callback. The built-in client
uses bearer authentication. Disconnect or reload to forget the token.

![Compute dashboard with synthetic foreground and background work](docs/compute-dashboard.png)

[Phone view](docs/compute-dashboard-mobile.png). Screenshots use local
tasks with synthetic delays. They illustrate the UI and are not benchmarks.

Each connected tab collects the registry every five seconds. The feed only
includes Compute numbers and pool names. History stays in memory for up to
five minutes. A server change, counter reset, changed reservation or gap
over 15 seconds starts a new window. Use a sticky target for a replicated
service and Prometheus for fleet history. Pause to stop polling.

- Utilization uses busy slot seconds divided by capacity and elapsed time.
- The latency chart shows interval p95. The table estimates p50, p95 and p99
  from cumulative bucket differences over the selected window. Values beyond
  the last finite bucket appear as a lower bound in the table and a gap on
  the chart. No observations produce a dash.
- Guidance flags errors and zero capacity immediately. After 30 seconds,
  sustained foreground waits with at least 80% slot utilization suggest
  testing lower Queue concurrency. If at least half the samples show free
  reserved capacity blocking work, check foreground demand before reducing
  the reservation. These are heuristics. No settings are changed.

## Migration to 0.8

Supply an authorize callback returning exactly true for allowed requests.
Only use publicScrape: true on an intentionally anonymous or independently
protected listener without a dashboard. An access exception or timeout
(default authorizeTimeoutMs 5000) returns 503. A custom denial must return
401 or 403. A failed scrape returns a generic 503.

Registry defaults are maxSources 128, maxSamples 10000 application rows,
maxBytes 4194304 including source status, and timeoutMs 10000 per source.
Use positive integers up to 2147483647. Use static source names and at most
32 labels per row with values up to 1024 UTF-16 units. The first valid source
in registration order owns a series. A conflicting, invalid or over-budget
source contributes no rows and reports abs_metrics_source_up 0. No surviving
source means failure. collect() requires every registered source to succeed.
Timed-out work stays isolated until settlement. Limits apply to registry
processing and output. Bound collector allocations and label variation over
time at the source. Deadlines cannot interrupt synchronous user code.

## Isolated collectors

Use an ordinary callback for cheap in-process snapshots. For an expensive
read-only collector, use a local task module. Install Compute 0.13.1 or later
in the 0.13 line if importing its task helper directly.

```ts
// report.ts
import { defineTask } from '@absolutejs/compute';
export default defineTask(import.meta.url, async () => [
  { name: 'report_ready', type: 'gauge', value: 1 }
]);
```

```ts
import { createMetricsRegistry } from '@absolutejs/metrics';
import { createIsolatedCollector } from '@absolutejs/metrics/isolated';

const registry = createMetricsRegistry({ timeoutMs: 3000 });
const report = createIsolatedCollector({
  module: new URL('./report.ts', import.meta.url),
  parent: '/sys/fs/cgroup/my-service',
  timeoutMs: 2000
});
registry.register('report', report);
// During shutdown or before replacing the source
registry.unregister('report');
await report.close();
```

For AbsoluteJS prepare or compile, use a static import of the side-effect-free
task instead and pass its `report.url` to the module option. This lets the
framework discover the task and package the file. Static import runs the
module's top level in the host. Keep all expensive work in the handler.

For the standalone URL form, ship the task module alongside the application. Use a trusted file URL
configured by the host. The worker imports it separately and inherits server
privileges and environment. Never accept user-supplied code or URLs. Fetch
data inside the task. It cannot read live objects in the server heap.

The default requires a delegated Linux cgroup v2 parent with CPU, memory
and PID controllers enabled for children. Run the host in a separate child,
enable cgroup.kill for helpers, and reserve aggregate capacity for all sources.
Each collector owns a lazy single-worker pool with one waiting slot, 128 MiB
of charged memory, swap disabled, 50% of a core and 48 tasks by default.
Use memoryMiB, cpuPercent and maxTasks to adjust. Missing delegation fails
closed. Explicit isolation 'trusted-process' or 'trusted-thread' omits hard
limits and requires omitting the parent and resource options. Threads share
the server memory budget.

Register the returned function directly so the registry deadline cancels
its job. Concurrent scrapes share one invocation per registry. The earlier
of the registry timeout and the 5 second task timeout wins. Retirement can
take longer than rejection. Avoid side effects. A timeout cannot undo them.
Each worker checks maxReplyBytes (default 256 KiB) before returning a
serialized result. Scrape budgets apply separately after decoding. Worker
failures are masked and use the usual source health and total failure rules.
Await close() even after a failure. Removing a registration alone leaves its
pool open.

Run `bun benchmarks/isolated.ts` to compare one cold scrape and 100 warm
scrapes after ten warmups. Set METRICS_CGROUP to an already delegated
parent to include capped processes.
