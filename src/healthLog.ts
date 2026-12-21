// What the registry and the metrics endpoint saw while they ran, for the checks
// in `@absolutejs/metrics/health`: reading each source, how often metrics were
// collected, who was refused, and series that can't be told apart.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. No metric or label is kept.

export type MetricsHealthSeries = 'access' | 'dashboard' | 'sources';

/** A failure's meaning. Refused credentials last until someone acts. */
export type MetricsFailureKind =
	| 'credentials'
	| 'busy'
	| 'timeout'
	| 'down'
	| 'rejected'
	| 'error';

export type MetricsHealthEvent = {
	at: number;
	/** The part, so each is judged by itself. Never anything from a metric. */
	key: string;
	kind: MetricsFailureKind | 'success';
	ok: boolean;
};

export type MetricsHealthCounts = { failed: number; ok: number };

type MetricsHealthLog = {
	/** Every outcome by minute: events are spaced and capped, shares are not. */
	counts: Map<string, Map<number, MetricsHealthCounts>>;
	lastSuccess: Map<string, number>;
	/** When metrics were collected, and what was odd about the series. */
	collections: { at: number; invalid: number; repeated: number }[];
	series: Map<MetricsHealthSeries, MetricsHealthEvent[]>;
	waiting: Map<symbol, { series: MetricsHealthSeries; startedAt: number }>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for('@absolutejs/metrics/health-log');

const isLog = (value: unknown): value is MetricsHealthLog =>
	value instanceof Object &&
	Reflect.get(value, 'series') instanceof Map &&
	Reflect.get(value, 'counts') instanceof Map &&
	Array.isArray(Reflect.get(value, 'collections'));

const sharedLog = () => {
	const existing: unknown = Reflect.get(globalThis, STATE);
	if (isLog(existing)) return existing;
	const fresh: MetricsHealthLog = {
		collections: [],
		counts: new Map(),
		lastSuccess: new Map(),
		series: new Map(),
		waiting: new Map()
	};
	Reflect.set(globalThis, STATE, fresh);

	return fresh;
};

const log = sharedLog();

const count = (
	name: string,
	added: Partial<MetricsHealthCounts>,
	when: number
) => {
	// Bound retained source names across repeated registration and removal.
	if (!log.counts.has(name) && log.counts.size >= 2048) {
		const oldest = log.counts.keys().next().value;
		if (oldest !== undefined) {
			log.counts.delete(oldest);
			log.lastSuccess.delete(oldest);
		}
	}
	const minutes = log.counts.get(name) ?? new Map();
	log.counts.set(name, minutes);
	const minute = Math.floor(when / MINUTE) * MINUTE;
	let counts = minutes.get(minute);
	if (!counts) {
		counts = { failed: 0, ok: 0 };
		minutes.set(minute, counts);
		for (const at of minutes.keys())
			if (at < when - RETENTION_MS) minutes.delete(at);
	}
	counts.failed += added.failed ?? 0;
	counts.ok += added.ok ?? 0;
};

const append = (series: MetricsHealthSeries, event: MetricsHealthEvent) => {
	const events = log.series.get(series) ?? [];
	events.push(event);
	if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
	log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordMetricsSuccess = (
	series: MetricsHealthSeries,
	key: string,
	when = Date.now()
) => {
	const name = `${series}:${key}`;
	count(name, { ok: 1 }, when);
	const last = log.lastSuccess.get(name);
	if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
	log.lastSuccess.set(name, when);
	append(series, { at: when, key, kind: 'success', ok: true });
};

export const recordMetricsProblem = (
	series: MetricsHealthSeries,
	key: string,
	kind: MetricsFailureKind,
	when = Date.now()
) => {
	const name = `${series}:${key}`;
	count(name, { failed: 1 }, when);
	log.lastSuccess.delete(name);
	append(series, { at: when, key, kind, ok: false });
};

/** One collection, with how many series repeated another or weren't a number. */
export const recordCollection = (
	invalid: number,
	repeated: number,
	at = Date.now()
) => {
	log.collections.push({ at, invalid, repeated });
	if (log.collections.length >= MAX_EVENTS * 2)
		log.collections.splice(0, MAX_EVENTS);
};
export const collectionsSince = (since: number) =>
	log.collections.filter((collection) => collection.at >= since);

const read = (value: unknown, name: string): unknown =>
	value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
/* Clients often wrap the reason they failed. */
const causesOf = (error: unknown) => {
	const chain: unknown[] = [];
	for (
		let link = error;
		link instanceof Object &&
		chain.length < MAX_CAUSES &&
		!chain.includes(link);
		link = read(link, 'cause')
	)
		chain.push(link);

	return chain;
};

const kindOf = (error: unknown): MetricsFailureKind => {
	const text = ['name', 'code', 'message']
		.map((name) => read(error, name))
		.filter((part) => typeof part === 'string')
		.join(' ');
	const status = Number(read(error, 'status') ?? read(error, 'statusCode'));
	if (status === 401 || status === 403 || /unauthori[sz]ed/iu.test(text))
		return 'credentials';
	if (
		status === 429 ||
		/EMFILE|ENFILE/u.test(text) ||
		/rate.?limit|too many (?:requests|clients|connections)/iu.test(text)
	)
		return 'busy';
	if (status === 408 || /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text))
		return 'timeout';
	if (
		(status >= 500 && status < 600) ||
		/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|ConnectionRefused|fetch failed|unable to connect|connection (?:closed|ended|terminated)|CONNECTION_/iu.test(
			text
		)
	)
		return 'down';
	if (status >= 400 && status < 500) return 'rejected';

	return 'error';
};

/** The first cause that says more than "it failed". */
export const metricsFailureKind = (error: unknown): MetricsFailureKind =>
	causesOf(error)
		.map(kindOf)
		.find((kind) => kind !== 'error') ?? 'error';

export const recordMetricsFailure = (
	series: MetricsHealthSeries,
	key: string,
	error: unknown
) => recordMetricsProblem(series, key, metricsFailureKind(error));

/** Note that something started; call the result when it is over. */
export const startMetricsWait = (series: MetricsHealthSeries) => {
	const wait = Symbol(series);
	log.waiting.set(wait, { series, startedAt: Date.now() });

	return () => void log.waiting.delete(wait);
};

export const metricsCounts = (
	series: MetricsHealthSeries,
	key: string,
	since: number
) => {
	const total: MetricsHealthCounts = { failed: 0, ok: 0 };
	for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
		if (minute + MINUTE <= since) continue;
		total.failed += counts.failed;
		total.ok += counts.ok;
	}

	return total;
};

export const metricsWaitingSince = (series: MetricsHealthSeries) =>
	[...log.waiting.values()]
		.filter((wait) => wait.series === series)
		.map((wait) => wait.startedAt);

export const metricsHealthEvents = (series: MetricsHealthSeries) => {
	const oldest = Date.now() - RETENTION_MS;

	return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearMetricsHealthLog = () => {
	log.collections.length = 0;
	log.counts.clear();
	log.lastSuccess.clear();
	log.series.clear();
	log.waiting.clear();
};
