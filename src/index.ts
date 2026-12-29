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
	/** Maximum registered sources. Default 128. */
	maxSources?: number;
	/** Total application samples per scrape. Default 10000. */
	maxSamples?: number;
	/** Total Prometheus bytes, including source status. Default 4 MiB. */
	maxBytes?: number;
	/** How long one source may take. Default 10 seconds. */
	timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 10_000;

export const createMetricsRegistry = (
	options: MetricsRegistryOptions = {}
): MetricsRegistry => {
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxSources = options.maxSources ?? 128,
		maxSamples = options.maxSamples ?? 10000,
		maxBytes = options.maxBytes ?? 4194304;
	if (![maxSources, maxSamples, maxBytes, timeoutMs].every(validLimit))
		throw new RangeError('Invalid metrics limits');
	const collectors = new Map<string, MetricCollector>();
	// Retain a single waiter per busy source, even after a timeout.
	const running = new Map<MetricCollector, Promise<MetricSample[]>>();
	const start = (collector: MetricCollector) => {
		const busy = running.get(collector);
		if (busy) return busy;
		if (running.size >= maxSources)
			throw new Error('Too many active sources');
		const gate = Promise.withResolvers<MetricSample[]>();

		const run = Reflect.get(
			collector,
			Symbol.for('absolutejs.metrics.runWithSignal')
		);
		const controller =
			typeof run === 'function' ? new AbortController() : undefined;
		const result = within(gate.promise, controller);
		running.set(collector, result);
		// A timeout leaves the rejected promise installed until the actual work ends.
		void (async () => (controller ? run(controller.signal) : collector()))()
			.then(gate.resolve, gate.reject)
			.finally(() => running.delete(collector));
		return result;
	};
	const within = async (
		samples: Promise<MetricSample[]>,
		controller?: AbortController
	) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				samples,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						reject(new Error('[metrics] a source timed out'));
						controller?.abort();
					}, timeoutMs);
				})
			]);
		} finally {
			clearTimeout(timer);
		}
	};
	const readAll = async (strict: boolean) => {
		const entries = [...collectors];
		const results = await Promise.allSettled(
			entries.map(async ([, collector]) => {
				const done = startMetricsWait('sources');
				try {
					return await start(collector);
				} finally {
					done();
				}
			})
		);
		const up = (source: string, ok: boolean) =>
			gauge('abs_metrics_source_up', ok ? 1 : 0, {
				help: '1 if the source could be read; 0 otherwise',
				labels: { source }
			});
		const flags = entries.map(([key]) => up(key, false));
		const accepted: MetricSample[] = [];
		const admission = createAdmission(
			maxSamples,
			maxBytes - Buffer.byteLength(renderPrometheus(flags))
		);
		let failures = 0;
		let duplicates = 0;
		for (const [i, result] of results.entries()) {
			const key = entries[i]![0];
			try {
				if (result.status === 'rejected') throw result.reason;
				const batch = admission(result.value);
				for (const sample of batch) accepted.push(sample);
				flags[i] = up(key, true);
				recordMetricsSuccess('sources', key);
			} catch (error) {
				failures++;
				if (error instanceof DuplicateSeries) duplicates++;
				recordMetricsFailure('sources', key, error);
			}
		}
		if (!strict)
			recordCollection(
				accepted.filter((row) => Number.isNaN(row.value)).length,
				duplicates
			);
		if (failures && (strict || failures === entries.length))
			throw new Error('Metrics collection failed');
		return strict ? accepted : [...accepted, ...flags];
	};
	return {
		collect: () => readAll(true),
		register: (source, collector) => {
			if (
				typeof source !== 'string' ||
				!source.trim() ||
				source.length > 128 ||
				/[\r\n\0]/.test(source) ||
				typeof collector !== 'function'
			)
				throw new Error('Invalid metrics source');
			if (!collectors.has(source) && collectors.size >= maxSources)
				throw new Error('Too many metrics sources');
			collectors.set(source, collector);
		},
		render: async () => {
			const text = renderPrometheus(await readAll(false));
			if (Buffer.byteLength(text) > maxBytes)
				throw new Error('Metrics output limit exceeded');
			return text;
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
const validLimit = (v: number) =>
	Number.isSafeInteger(v) && v >= 1 && v <= 2147483647;
const checkSample = ({
	name,
	family,
	labels,
	help,
	type,
	value
}: MetricSample) => {
	if (
		typeof name !== 'string' ||
		name.length > 256 ||
		!NAME_PATTERN.test(name)
	)
		throw Error('invalid metric name');
	if (
		family !== undefined &&
		(typeof family !== 'string' ||
			family.length > 256 ||
			!NAME_PATTERN.test(family) ||
			(family !== name &&
				(type !== 'histogram' ||
					![
						family + '_bucket',
						family + '_count',
						family + '_sum'
					].includes(name))))
	)
		throw Error('invalid metric family');
	if (
		!['counter', 'gauge', 'histogram', 'untyped'].includes(type) ||
		typeof value !== 'number' ||
		(help !== undefined &&
			(typeof help !== 'string' ||
				help.length > 4096 ||
				/[\r\0]/.test(help)))
	)
		throw Error('invalid metric metadata');
	if (labels !== undefined) {
		if (
			!labels ||
			typeof labels !== 'object' ||
			Array.isArray(labels) ||
			Object.keys(labels).length > 32
		)
			throw Error('invalid labels');
		for (const [key, v] of Object.entries(labels)) {
			if (
				key.length > 128 ||
				!LABEL_NAME_PATTERN.test(key) ||
				key.startsWith('__')
			)
				throw Error('invalid label name');
			if (typeof v !== 'string' || v.length > 1024 || /[\r\0]/.test(v))
				throw Error('invalid label value');
		}
	}
};
class DuplicateSeries extends Error {}
type Definition = { type: MetricType; help?: string };
const seriesKey = (row: MetricSample) =>
	JSON.stringify([
		row.name,
		Object.entries(row.labels ?? {})
			.filter(([, v]) => v !== '')
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
	]);
const checkDefinition = (row: MetricSample, previous?: Definition) => {
	if (
		previous &&
		(row.type !== previous.type ||
			(row.help !== undefined &&
				previous.help !== undefined &&
				row.help !== previous.help))
	)
		throw Error('Conflicting metric definition');
};
function claimFamily(
	name: string,
	group: string,
	names: Map<string, string>,
	accepted?: ReadonlyMap<string, string>
) {
	for (const key of [name, group]) {
		const owner = names.get(key) ?? accepted?.get(key);
		if (owner !== undefined && owner !== group)
			throw Error('Conflicting metric family');
		names.set(key, group);
	}
}
function createAdmission(remaining: number, bytes: number) {
	const series = new Set<string>();
	const families = new Map<string, Definition>();
	const owners = new Map<string, string>();
	return (input: MetricSample[]) => {
		if (!Array.isArray(input) || input.length > remaining || bytes < 0)
			throw Error('Metrics limit exceeded');
		const pending = new Set<string>(),
			defs = new Map<string, Definition>(),
			names = new Map<string, string>();
		const rows: MetricSample[] = [];
		let used = 0;
		for (const item of input) {
			const { name, type, value, help, family, labels } = item;
			const row = {
				name,
				type,
				value,
				help,
				family,
				labels:
					labels === undefined
						? undefined
						: labels &&
							  typeof labels === 'object' &&
							  !Array.isArray(labels)
							? { ...labels }
							: labels
			};
			checkSample(row);
			const group = family ?? name;
			if (
				group === 'abs_metrics_source_up' ||
				name === 'abs_metrics_source_up'
			)
				throw Error('Reserved metric');
			const key = seriesKey(row);
			if (series.has(key) || pending.has(key))
				throw new DuplicateSeries();
			pending.add(key);
			claimFamily(name, group, names, owners);
			const prev = defs.get(group) ?? families.get(group);
			checkDefinition(row, prev);
			defs.set(group, { type, help: help ?? prev?.help });
			used += Buffer.byteLength(
				name +
					formatLabels(row.labels) +
					' ' +
					formatValue(value) +
					'\n'
			);
			if (!prev)
				used += Buffer.byteLength(
					'# TYPE ' + group + ' ' + type + '\n'
				);
			if (help !== undefined && prev?.help === undefined)
				used += Buffer.byteLength(
					'# HELP ' + group + ' ' + escapeHelp(help) + '\n'
				);
			if (used > bytes) throw Error('Metrics byte limit exceeded');
			rows.push(row);
		}
		for (const key of pending) series.add(key);
		for (const [key, val] of defs) families.set(key, val);
		for (const [key, val] of names) owners.set(key, val);
		remaining -= rows.length;
		bytes -= used;
		return rows;
	};
}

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
	const owners = new Map<string, string>();
	const seen = new Set<string>();

	for (const sample of samples) {
		checkSample(sample);
		const key = seriesKey(sample);
		if (seen.has(key)) throw new DuplicateSeries();
		seen.add(key);
		const family = sample.family ?? sample.name;
		claimFamily(sample.name, family, owners);
		let group = groups.get(family);
		if (group === undefined) {
			group = { rows: [], type: sample.type };
			if (sample.help !== undefined) group.help = sample.help;
			groups.set(family, group);
		}
		checkDefinition(sample, group);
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
	/** Explicitly allow anonymous access to the scrape only. */
	publicScrape?: boolean;
	/** Deadline for each access hook. Default 5000 ms. */
	authorizeTimeoutMs?: number;
	registry: MetricsRegistry;
	/** Serve a Compute dashboard at <path>/compute. Requires authorize. */
	computeDashboard?: boolean;
	/** Default `'/metrics'`. */
	path?: string;
	/**
	 * Request authorization. Runs before collection; return `false`
	 * to reject the scrape. Omit only with publicScrape.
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
 * text. Mount with `app.use(metricsPlugin({ registry, authorize }))`.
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
	const {
		authorize: guard,
		onUnauthorized,
		publicScrape = false,
		authorizeTimeoutMs = 5000,
		computeDashboard = false,
		registry
	} = options;
	if (
		typeof path !== 'string' ||
		!/^\/[A-Za-z0-9_./-]*$/.test(path) ||
		path.includes('//') ||
		path.split('/').some((segment) => segment === '.' || segment === '..')
	)
		throw Error('Invalid metrics path');
	if (
		!validLimit(authorizeTimeoutMs) ||
		typeof computeDashboard !== 'boolean' ||
		typeof publicScrape !== 'boolean' ||
		(onUnauthorized !== undefined && typeof onUnauthorized !== 'function')
	)
		throw Error('Invalid metrics settings');
	if (computeDashboard && typeof guard !== 'function')
		throw Error('Compute dashboard requires authorize');
	if (
		publicScrape
			? guard !== undefined || onUnauthorized !== undefined
			: typeof guard !== 'function'
	)
		throw Error('Choose authorize or publicScrape');
	if (
		!registry ||
		typeof registry.render !== 'function' ||
		typeof registry.collect !== 'function'
	)
		throw Error('Invalid metrics registry');

	let app: ElysiaLike;
	if (options.makeElysia !== undefined) {
		app = options.makeElysia();
	} else {
		const mod = (await import('elysia')) as {
			Elysia: new (init?: { name?: string }) => ElysiaLike;
		};
		app = new mod.Elysia({ name: '@absolutejs/metrics' });
	}
	const deadline = async <T>(fn: () => T | Promise<T>) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				Promise.resolve().then(fn),
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(Error('Authorization timed out')),
						authorizeTimeoutMs
					);
				})
			]);
		} finally {
			clearTimeout(timer);
		}
	};
	const authorize = async (request: Request) => {
		if (publicScrape) return;
		const headers = { 'cache-control': 'no-store' };
		try {
			const answer = await deadline(() => guard!(request));
			if (typeof answer !== 'boolean')
				throw Error('Invalid access decision');
			recordMetricsSuccess('access', 'check');
			if (answer) {
				recordMetricsSuccess('access', 'readers');
				return;
			}
			recordMetricsProblem('access', 'readers', 'rejected');
			if (onUnauthorized) {
				const response = await deadline(() => onUnauthorized(request));
				if (
					response instanceof Response &&
					[401, 403].includes(response.status)
				) {
					const copy = new Response(response.body, response);
					copy.headers.set('cache-control', 'no-store');
					return copy;
				}
			}
			return new Response('Unauthorized', {
				headers: { ...headers, 'www-authenticate': 'Bearer' },
				status: 401
			});
		} catch (error) {
			recordMetricsFailure('access', 'check', error);
			return new Response('Access check unavailable', {
				status: 503,
				headers
			});
		}
	};
	if (computeDashboard) {
		const base = path.replace(/\/$/, '') + '/compute';
		const instance = crypto.randomUUID();
		app.get(
			base,
			async ({ request }) => (await authorize(request)) ?? computePage()
		);
		app.get(base + '/data', async ({ request }) => {
			const denied = await authorize(request);
			if (denied) return denied;
			const headers = { 'cache-control': 'no-store' };
			try {
				const pools = computeFrames(await registry.collect());
				if (!pools.length) throw Error('No Compute data');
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
			const body = await registry.render();
			return new Response(body, {
				headers: {
					'cache-control': 'no-store',
					'content-type': PROMETHEUS_CONTENT_TYPE
				}
			});
		} catch {
			return new Response('# metrics collection failed\n', {
				headers: {
					'cache-control': 'no-store',
					'content-type': PROMETHEUS_CONTENT_TYPE
				},
				status: 503
			});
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
	if (
		!Number.isSafeInteger(snapshot.count) ||
		snapshot.count < 0 ||
		!Number.isFinite(snapshot.sum)
	)
		throw Error('Invalid histogram snapshot');
	if (options.labels?.le !== undefined)
		throw new Error('[metrics] histogram labels cannot define "le"');
	let previousBoundary = -Infinity;
	let previousCount = 0;
	const rows = snapshot.buckets.map((bucket) => {
		if (!Number.isFinite(bucket.le) || bucket.le <= previousBoundary)
			throw new Error('[metrics] histogram boundaries must increase');
		if (
			!Number.isSafeInteger(bucket.count) ||
			bucket.count < previousCount ||
			bucket.count > snapshot.count
		)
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
