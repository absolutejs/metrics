import { computeFrames, computePage } from './dashboard';
import {
	recordCollection,
	recordMetricsFailure,
	recordMetricsProblem,
	recordMetricsSuccess,
	startMetricsWait
} from './healthLog';
/**
 * @absolutejs/metrics — Prometheus / OpenMetrics exposure for the
 * AbsoluteJS substrate.
 *
 * The substrate already wears its instrumentation on its sleeve: every
 * package exposes a `metrics()` method returning a typed snapshot.
 * What's missing is the **last mile** — converting those shapes into
 * the Prometheus text format so scrapers can read them.
 *
 * Shape:
 *
 *   1. **`MetricSample`** is the small intermediate format: a
 *      `{ name, value, type, help?, labels? }` shape that maps cleanly
 *      to Prometheus / OpenMetrics output.
 *   2. **`MetricCollector`** is a function returning `MetricSample[]`.
 *      Per-source collectors translate each substrate package's
 *      `metrics()` output into samples; the registry composes them.
 *   3. **`createMetricsRegistry()`** holds a set of named collectors,
 *      calls them on demand, and renders the combined output.
 *   4. **`metricsPlugin({ registry, path })`** is the Elysia plugin —
 *      `GET <path>` returns the rendered text with the right
 *      `Content-Type`.
 *
 * The collectors live in subpaths (`@absolutejs/metrics/runtime`,
 * `@absolutejs/metrics/queue`, …) so the core library has no hard
 * dependencies on the substrate packages it instruments.
 */

// =============================================================================
// Sample format — the intermediate shape every collector emits
// =============================================================================

export type MetricType = 'counter' | 'gauge' | 'histogram' | 'untyped';

/**
 * One emission of one metric. Collectors return an array of these;
 * the registry renders them as Prometheus text.
 *
 * Label values are escaped per Prometheus text format. Label keys
 * must match `[a-zA-Z_][a-zA-Z0-9_]*`.
 */
export type MetricSample = {
	/** Metric family used for HELP/TYPE metadata when row names carry suffixes. */
	family?: string;
	/** Metric name. Prometheus convention: `abs_<source>_<metric>` (lowercase, snake_case). */
	name: string;
	/** Numeric value. Counters MUST be monotonically non-decreasing; gauges may go up/down. */
	value: number;
	/** Metric type — emitted as `# TYPE` on first appearance. */
	type: MetricType;
	/** Human-readable description — emitted as `# HELP` on first appearance. */
	help?: string;
	/** Label key→value pairs. Values are escaped. */
	labels?: Record<string, string>;
};

/**
 * A collector is just a function that returns samples. Sync or async.
 * Per-source collectors take a `() => SourceMetrics` callback so the
 * core library never has a hard dep on the source package.
 */
export type MetricCollector = () => Promise<MetricSample[]> | MetricSample[];

export type HistogramSnapshot = {
	buckets: readonly { count: number; le: number }[];
	count: number;
	sum: number;
};

// =============================================================================
// Registry
// =============================================================================

export type MetricsRegistry = {
	/**
	 * Add a collector. The `source` name is for debugging only — samples
	 * use their own `name` field for output. Re-adding under the same
	 * source replaces the previous collector.
	 */
	register: (source: string, collector: MetricCollector) => void;
	/** Remove a collector by source name. */
	unregister: (source: string) => void;
	/** Call every collector and return the flattened sample list. */
	collect: () => Promise<MetricSample[]>;
	/**
	 * Render every collector's output as Prometheus text. A source that fails
	 * is left out and the others still render; `abs_metrics_source_up` tells
	 * which. Throws only when every source failed.
	 */
	render: () => Promise<string>;
	/** Operator visibility: which sources are wired right now. */
	sources: () => string[];
};

export type MetricsRegistryOptions = {
	/** How long one source may take. Default 10 seconds. */
	timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 10_000;

export const createMetricsRegistry = (
	options: MetricsRegistryOptions = {}
): MetricsRegistry => {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const collectors = new Map<string, MetricCollector>();
	// A source that is still busy is waited for again, never started twice.
	const running = new Map<MetricCollector, Promise<MetricSample[]>>();

	const start = (collector: MetricCollector) => {
		const busy = running.get(collector);
		if (busy) return busy;
		const samples = (async () => collector())().finally(() =>
			running.delete(collector)
		);
		running.set(collector, samples);

		return samples;
	};
	const within = async (samples: Promise<MetricSample[]>) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				samples,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(
						() => reject(new Error('[metrics] a source timed out')),
						timeoutMs
					);
				})
			]);
		} finally {
			clearTimeout(timer);
		}
	};
	const readSource = async (source: string, collector: MetricCollector) => {
		const done = startMetricsWait('sources');
		try {
			const samples = await within(start(collector));
			for (const sample of samples) checkSample(sample);
			recordMetricsSuccess('sources', source);

			return samples;
		} catch (error) {
			recordMetricsFailure('sources', source, error);
			throw error;
		} finally {
			done();
		}
	};
	const readAll = () =>
		Promise.allSettled(
			[...collectors].map(([source, collector]) =>
				readSource(source, collector)
			)
		);

	return {
		collect: async () => {
			const results = await readAll();

			return results.flatMap((result) => {
				if (result.status === 'rejected') throw result.reason;

				return result.value;
			});
		},
		register: (source, collector) => {
			collectors.set(source, collector);
		},
		render: async () => {
			const sources = [...collectors.keys()];
			const results = await readAll();
			const samples = results.flatMap((result) =>
				result.status === 'fulfilled' ? result.value : []
			);
			noteSeries(samples);
			const [first] = results;
			if (
				first?.status === 'rejected' &&
				results.every((result) => result.status === 'rejected')
			)
				throw first.reason;

			return renderPrometheus([
				...samples,
				...results.map((result, index) =>
					gauge(
						'abs_metrics_source_up',
						result.status === 'fulfilled' ? 1 : 0,
						{
							help: '1 if the source could be read; 0 otherwise',
							labels: { source: sources[index] ?? '' }
						}
					)
				)
			]);
		},
		sources: () => [...collectors.keys()],
		unregister: (source) => {
			collectors.delete(source);
		}
	};
};

// =============================================================================
// Prometheus text-format renderer
// =============================================================================

const NAME_PATTERN = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const escapeLabelValue = (value: string): string =>
	value
		.replaceAll('\\', '\\\\')
		.replaceAll('"', '\\"')
		.replaceAll('\n', '\\n');

const escapeHelp = (text: string): string =>
	text.replaceAll('\\', '\\\\').replaceAll('\n', '\\n');

/* Throws for a name or label a scraper would refuse the whole page over. */
const checkSample = ({ family, labels, name }: MetricSample) => {
	if (!NAME_PATTERN.test(name))
		throw new Error(
			`[metrics] invalid metric name "${name}" — must match /^[a-zA-Z_:][a-zA-Z0-9_:]*$/`
		);
	if (family !== undefined && !NAME_PATTERN.test(family))
		throw new Error(
			`[metrics] invalid metric family "${family}" — must match /^[a-zA-Z_:][a-zA-Z0-9_:]*$/`
		);
	for (const key of Object.keys(labels ?? {}))
		if (!LABEL_NAME_PATTERN.test(key))
			throw new Error(`[metrics] invalid label name "${key}"`);
};

/* Series a scraper can't tell apart, and values that are no number. */
const noteSeries = (samples: readonly MetricSample[]) => {
	const seen = new Set<string>();
	let invalid = 0;
	for (const { labels, name, value } of samples) {
		seen.add(name + formatLabels(labels));
		if (Number.isNaN(value)) invalid += 1;
	}
	recordCollection(invalid, samples.length - seen.size);
};

const formatLabels = (labels: Record<string, string> | undefined): string => {
	if (labels === undefined) return '';
	const entries = Object.entries(labels);
	if (entries.length === 0) return '';
	const parts: string[] = [];
	for (const [key, value] of entries) {
		parts.push(`${key}="${escapeLabelValue(value)}"`);
	}
	return `{${parts.join(',')}}`;
};

const formatValue = (value: number): string => {
	if (Number.isNaN(value)) return 'NaN';
	if (value === Infinity) return '+Inf';
	if (value === -Infinity) return '-Inf';
	return String(value);
};

/**
 * Render `MetricSample[]` as Prometheus text format. Groups samples
 * by metric name (so `# HELP` and `# TYPE` lines appear once per
 * metric, ahead of all its label-permutations).
 *
 * Output is suitable for the Prometheus scraper's
 * `Content-Type: text/plain; version=0.0.4; charset=utf-8`.
 */
export const renderPrometheus = (samples: MetricSample[]): string => {
	type Group = {
		type: MetricType;
		help?: string;
		rows: string[];
	};
	const groups = new Map<string, Group>();

	for (const sample of samples) {
		checkSample(sample);
		const family = sample.family ?? sample.name;
		let group = groups.get(family);
		if (group === undefined) {
			group = { rows: [], type: sample.type };
			if (sample.help !== undefined) group.help = sample.help;
			groups.set(family, group);
		}
		// First-seen type + help win. Later samples with different types are
		// suspicious but tolerable; we don't override.
		if (group.help === undefined && sample.help !== undefined) {
			group.help = sample.help;
		}
		group.rows.push(
			`${sample.name}${formatLabels(sample.labels)} ${formatValue(sample.value)}`
		);
	}

	const out: string[] = [];
	for (const [name, group] of groups) {
		if (group.help !== undefined) {
			out.push(`# HELP ${name} ${escapeHelp(group.help)}`);
		}
		out.push(`# TYPE ${name} ${group.type}`);
		for (const row of group.rows) out.push(row);
	}
	return out.length > 0 ? `${out.join('\n')}\n` : '';
};

export const PROMETHEUS_CONTENT_TYPE =
	'text/plain; version=0.0.4; charset=utf-8';

// =============================================================================
// Elysia plugin
// =============================================================================

/**
 * Minimal subset of Elysia we touch. Avoids a hard import — the
 * `elysia` peer dep is optional.
 */
type ElysiaLike = {
	get: (
		path: string,
		handler: (context: { request: Request }) => Promise<Response> | Response
	) => ElysiaLike;
};

export type MetricsPluginOptions = {
	registry: MetricsRegistry;
	/** Serve a Compute dashboard at <path>/compute. Requires authorize. */
	computeDashboard?: boolean;
	/** Default `'/metrics'`. */
	path?: string;
	/**
	 * Optional request authorization. Runs before collection; return `false`
	 * to reject the scrape. Omit only on a trusted/internal listener.
	 */
	authorize?: (request: Request) => boolean | Promise<boolean>;
	/** Override the default 401 Bearer response for rejected scrapes. */
	onUnauthorized?: (request: Request) => Response | Promise<Response>;
	/**
	 * Optional Elysia factory. If omitted we dynamically import `elysia`.
	 * Inject a mock for tests.
	 */
	makeElysia?: () => ElysiaLike;
};

/**
 * Build an Elysia plugin exposing `GET <path>` rendering Prometheus
 * text. Mount with `app.use(metricsPlugin({ registry }))`.
 *
 * Async-by-construction so we can dynamically import Elysia (avoids
 * pulling it into bundles that don't need HTTP exposure).
 */
export function metricsPlugin(
	options: MetricsPluginOptions & { makeElysia?: undefined }
): Promise<import('elysia').Elysia>;
export function metricsPlugin(
	options: MetricsPluginOptions
): Promise<ElysiaLike>;
export async function metricsPlugin(
	options: MetricsPluginOptions
): Promise<ElysiaLike> {
	const path = options.path ?? '/metrics';
	let app: ElysiaLike;
	if (options.makeElysia !== undefined) {
		app = options.makeElysia();
	} else {
		const mod = (await import('elysia')) as {
			Elysia: new (init?: { name?: string }) => ElysiaLike;
		};
		app = new mod.Elysia({ name: '@absolutejs/metrics' });
	}
	const allowed = async (request: Request) => {
		if (options.authorize === undefined) return true;
		try {
			const answer = await options.authorize(request);
			recordMetricsSuccess('access', 'check');

			return answer;
		} catch (error) {
			recordMetricsFailure('access', 'check', error);
			throw error;
		}
	};
	const authorize = async (request: Request) => {
		if (await allowed(request)) {
			recordMetricsSuccess('access', 'readers');

			return undefined;
		}
		recordMetricsProblem('access', 'readers', 'rejected');

		return options.onUnauthorized !== undefined
			? options.onUnauthorized(request)
			: new Response('Unauthorized', {
					headers: { 'www-authenticate': 'Bearer' },
					status: 401
				});
	};
	if (options.computeDashboard) {
		if (!options.authorize)
			throw new Error('Compute dashboard requires authorize');
		const base = path.replace(/\/$/, '') + '/compute';
		const instance = crypto.randomUUID();
		app.get(base, () => computePage());
		app.get(base + '/data', async ({ request }) => {
			const denied = await authorize(request);
			if (denied) return denied;
			const headers = { 'cache-control': 'no-store' };
			try {
				const pools = computeFrames(await options.registry.collect());
				recordMetricsSuccess('dashboard', 'data');

				return Response.json(
					{ instance, at: performance.now(), pools },
					{ headers }
				);
			} catch (error) {
				recordMetricsFailure('dashboard', 'data', error);

				return new Response(
					'Cannot collect Compute metrics. Check collectors and unique pool labels.',
					{ status: 503, headers }
				);
			}
		});
	}
	app.get(path, async ({ request }) => {
		const denied = await authorize(request);
		if (denied) return denied;
		try {
			const body = await options.registry.render();
			return new Response(body, {
				headers: {
					'cache-control': 'no-store',
					'content-type': PROMETHEUS_CONTENT_TYPE
				}
			});
		} catch (error) {
			return new Response(
				`# metrics collection failed: ${error instanceof Error ? error.message : String(error)}\n`,
				{
					headers: { 'content-type': PROMETHEUS_CONTENT_TYPE },
					status: 500
				}
			);
		}
	});
	return app;
}

// =============================================================================
// Helpers re-exported for collector authors
// =============================================================================

/** Build a counter sample. Convenience for collector authors. */
export const counter = (
	name: string,
	value: number,
	options: { help?: string; labels?: Record<string, string> } = {}
): MetricSample => ({
	name,
	type: 'counter',
	value,
	...(options.help !== undefined ? { help: options.help } : {}),
	...(options.labels !== undefined ? { labels: options.labels } : {})
});

/** Build a gauge sample. Convenience for collector authors. */
export const gauge = (
	name: string,
	value: number,
	options: { help?: string; labels?: Record<string, string> } = {}
): MetricSample => ({
	name,
	type: 'gauge',
	value,
	...(options.help !== undefined ? { help: options.help } : {}),
	...(options.labels !== undefined ? { labels: options.labels } : {})
});

/** Build a standards-correct cumulative Prometheus histogram family. */
export const histogram = (
	name: string,
	snapshot: HistogramSnapshot,
	options: { help?: string; labels?: Record<string, string> } = {}
): MetricSample[] => {
	if (options.labels?.le !== undefined)
		throw new Error('[metrics] histogram labels cannot define "le"');
	let previousBoundary = -Infinity;
	let previousCount = 0;
	const rows = snapshot.buckets.map((bucket) => {
		if (bucket.le <= previousBoundary)
			throw new Error('[metrics] histogram boundaries must increase');
		if (bucket.count < previousCount || bucket.count > snapshot.count)
			throw new Error('[metrics] histogram counts must be cumulative');
		previousBoundary = bucket.le;
		previousCount = bucket.count;

		return {
			family: name,
			help: options.help,
			labels: {
				...options.labels,
				le: String(bucket.le)
			},
			name: `${name}_bucket`,
			type: 'histogram' as const,
			value: bucket.count
		};
	});
	rows.push({
		family: name,
		help: options.help,
		labels: { ...options.labels, le: '+Inf' },
		name: `${name}_bucket`,
		type: 'histogram',
		value: snapshot.count
	});

	return [
		...rows,
		{
			family: name,
			help: options.help,
			labels: options.labels,
			name: `${name}_sum`,
			type: 'histogram',
			value: snapshot.sum
		},
		{
			family: name,
			help: options.help,
			labels: options.labels,
			name: `${name}_count`,
			type: 'histogram',
			value: snapshot.count
		}
	];
};
