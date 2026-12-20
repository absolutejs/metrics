/**
 * `@absolutejs/metrics/health` — the metrics' own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means, and whether the public sees it.
 * All of them are for the team: people using the app notice none of this.
 *
 *   const checker = createHealthChecker({ checks: createMetricsHealthChecks() });
 *
 * Nothing to wire, and quiet is never broken: an app nobody collects metrics
 * from passes. What the metrics say doesn't matter, only that they can be read.
 */
import type {
	CheckResult,
	HealthCheckDefinition,
	HealthDescription,
	HealthStatus
} from '@absolutejs/health';
import {
	collectionsSince,
	metricsCounts,
	metricsHealthEvents,
	metricsWaitingSince,
	type MetricsFailureKind,
	type MetricsHealthEvent,
	type MetricsHealthSeries
} from './healthLog';

export { clearMetricsHealthLog, type MetricsHealthEvent } from './healthLog';

export type MetricsHealthCheckName =
	| 'metrics_sources'
	| 'metrics_collection'
	| 'metrics_access'
	| 'metrics_series'
	| 'metrics_compute_dashboard';

export type MetricsHealthOptions = {
	/** Suggested status page heading, for checks you make public. */
	group?: string;
	/** The window failures are counted over. Default 15 min: scrapes can be
	 *  minutes apart. */
	windowMs?: number;
	/** Failures in a row, with no success between, that fail a check. Default 3.
	 *  Refused credentials fail at once. */
	failAfter?: number;
	/** Share of attempts failing that warns. Default 0.01. */
	warnShare?: number;
	/** Something unanswered for this long warns. Default 1 min. */
	stuckAfterMs?: number;
	/** After the checks are created, how long a failing check passes (with
	 *  `observed.wouldBe`). Default 2 min. */
	graceMs?: number;
	/** Leave out checks for parts the app doesn't use. */
	exclude?: readonly MetricsHealthCheckName[];
	/** Per check: change its title, impact, audience, group or summary. */
	describe?: Partial<
		Record<MetricsHealthCheckName, Partial<HealthDescription>>
	>;
	/** Clock, for tests. */
	now?: () => number;
};

const SOURCE = '@absolutejs/metrics';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_STUCK_MS = MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_WARN_SHARE = 0.01;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;
/* A rhythm is known after this many collections over this long. */
const REGULAR_COLLECTIONS = 10;
const REGULAR_SPAN_MS = 10 * MINUTE;
const MISSED_TIMES = 10;
const MISSED_AT_LEAST_MS = 5 * MINUTE;

/* This stays until someone acts, so one is enough. */
const LASTING: MetricsHealthEvent['kind'] = 'credentials';
const REASONS: Partial<Record<MetricsFailureKind, string>> = {
	busy: ': it is turning requests away',
	credentials: ': the key or password is refused',
	down: ": it can't be reached",
	rejected: ': it refuses what is sent',
	timeout: ": it doesn't answer in time"
};

const verdict = (
	status: HealthStatus,
	message: string,
	observed?: Record<string, unknown>
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly MetricsHealthEvent[]) =>
	events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, word: string) =>
	`${count} ${word}${count === 1 ? '' : 's'}`;

const reason = (events: readonly MetricsHealthEvent[]) => {
	const [first] = events;

	return first &&
		first.kind !== 'success' &&
		events.every((event) => event.kind === first.kind)
		? (REASONS[first.kind] ?? '')
		: '';
};

export const createMetricsHealthChecks = (
	options: MetricsHealthOptions = {}
) => {
	const now = options.now ?? Date.now;
	const createdAt = now();
	const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
	const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
	const warnShare = options.warnShare ?? DEFAULT_WARN_SHARE;
	const stuckAfterMs = options.stuckAfterMs ?? DEFAULT_STUCK_MS;
	const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
	const excluded = new Set(options.exclude ?? []);

	const graced = (result: CheckResult): CheckResult =>
		result.status !== 'pass' && now() - createdAt < graceMs
			? verdict('pass', `Starting: ${result.message}`, {
					...result.observed,
					wouldBe: result.status
				})
			: result;

	const checks: HealthCheckDefinition[] = [];
	const add = (
		name: MetricsHealthCheckName,
		description: HealthDescription,
		check: () => CheckResult
	) => {
		if (excluded.has(name)) return;
		const audience =
			options.describe?.[name]?.audience ??
			description.audience ??
			'team';
		checks.push({
			check: async () => graced(check()),
			describe: {
				...(options.group &&
					audience === 'public' && { group: options.group }),
				...description,
				...options.describe?.[name],
				audience,
				source: SOURCE
			},
			kind: 'readiness',
			name
		});
	};

	/* Each part is judged by itself, so one that always fails can't hide behind
	 * the others. */
	const judge = (
		series: MetricsHealthSeries,
		words: { failed: string; working: string },
		only?: readonly string[]
	) => {
		const since = now() - windowMs;
		const events = metricsHealthEvents(series).filter(
			(event) => event.at >= since && (!only || only.includes(event.key))
		);
		const steps = [...new Set(events.map((event) => event.key))].map(
			(key) => {
				const own = events.filter((event) => event.key === key);
				const counts = metricsCounts(series, key, since);

				return {
					counts,
					failures: own.filter((event) => !event.ok),
					row: failuresInRow(own),
					share:
						counts.failed / Math.max(1, counts.failed + counts.ok)
				};
			}
		);
		const worst = steps.toSorted((a, b) => b.row.length - a.row.length);
		const stuck = metricsWaitingSince(series).filter(
			(startedAt) => now() - startedAt >= stuckAfterMs
		).length;
		const observed = {
			failures: steps.reduce((sum, step) => sum + step.counts.failed, 0),
			failuresInRow: worst[0]?.row.length ?? 0,
			stuck,
			successes: steps.reduce((sum, step) => sum + step.counts.ok, 0),
			windowMs
		};
		const lasting = worst.find(({ row }) => row.at(-1)?.kind === LASTING);
		if (lasting)
			return verdict(
				'fail',
				`${words.failed}${reason(lasting.row.slice(-1))}`,
				observed
			);
		const [longest] = worst;
		if (longest && longest.row.length >= failAfter)
			return verdict(
				'fail',
				`${words.failed} ${plural(longest.row.length, 'time')} in a row${reason(longest.row)}`,
				observed
			);
		const message = (step: (typeof steps)[number]) =>
			`${words.failed} ${plural(step.counts.failed, 'time')} in the last ${windowMs / MINUTE} min${reason(step.failures)}`;
		const broken = steps.find(
			({ counts, share }) =>
				counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE &&
				share >= BROKEN_SHARE
		);
		if (broken) return verdict('fail', message(broken), observed);
		const some = steps.find(
			({ failures, share }) => failures.length > 0 && share >= warnShare
		);
		if (some) return verdict('warn', message(some), observed);
		if (stuck > 0)
			return verdict(
				'warn',
				`${words.failed}: ${stuck} unanswered for over ${Math.round(stuckAfterMs / 1_000)} seconds`,
				observed
			);

		return verdict('pass', words.working, observed);
	};

	add(
		'metrics_sources',
		{
			impact: 'degraded',
			summary:
				"Some metrics can't be read, so dashboards have gaps and alerts on them stay silent. `abs_metrics_source_up` is 0 for the source.",
			title: 'Reading metrics'
		},
		() =>
			judge('sources', {
				failed: 'Reading the metrics of a source failed',
				working: 'Every source can be read'
			})
	);

	add(
		'metrics_collection',
		{
			impact: 'degraded',
			summary:
				"Metrics were collected on a regular beat and now they aren't. The monitoring system may be down or may no longer reach the app.",
			title: 'Collecting metrics'
		},
		() => {
			const times = collectionsSince(now() - HOUR).map(({ at }) => at);
			const first = times.at(0);
			const last = times.at(-1);
			if (
				first === undefined ||
				last === undefined ||
				times.length < REGULAR_COLLECTIONS ||
				last - first < REGULAR_SPAN_MS
			)
				return verdict('pass', 'No regular collection to miss', {
					collections: times.length
				});
			const gaps = times
				.slice(1)
				.map((at, index) => at - (times[index] ?? at))
				.toSorted((a, b) => a - b);
			const usualGapMs = gaps[Math.floor(gaps.length / 2)] ?? 0;
			const sinceLastMs = now() - last;
			const observed = {
				collections: times.length,
				sinceLastMs,
				usualGapMs
			};
			// Someone may have stopped it on purpose, so this never fails.

			return sinceLastMs >
				Math.max(usualGapMs * MISSED_TIMES, MISSED_AT_LEAST_MS)
				? verdict(
						'warn',
						`No metrics collected for ${Math.round(sinceLastMs / MINUTE)} min, usually every ${Math.max(1, Math.round(usualGapMs / 1_000))} seconds`,
						observed
					)
				: verdict('pass', 'Metrics are collected regularly', observed);
		}
	);

	add(
		'metrics_access',
		{
			impact: 'degraded',
			summary:
				"The monitoring system can't read the metrics: its token is refused, or the app's own check of it breaks.",
			title: 'Access to metrics'
		},
		() => {
			const own = judge(
				'access',
				{
					failed: 'Checking who may read the metrics failed',
					working: 'Metrics can be read by those allowed to'
				},
				['check']
			);
			if (own.status !== 'pass') return own;
			// Anyone can knock, so this says what to look at and never fails.
			const { failed: refused, ok: allowed } = metricsCounts(
				'access',
				'readers',
				now() - windowMs
			);
			const observed = { ...own.observed, allowed, refused };

			return refused >= failAfter && allowed === 0
				? verdict(
						'warn',
						`All ${refused} requests for the metrics were refused in the last ${windowMs / MINUTE} min`,
						observed
					)
				: verdict('pass', own.message ?? '', observed);
		}
	);

	add(
		'metrics_series',
		{
			impact: 'degraded',
			summary:
				"Some metrics can't be told apart (two sources use the same name and labels) or have no number, so dashboards show the wrong thing. Give each source its own labels.",
			title: 'Metrics mixed up'
		},
		() => {
			const last = collectionsSince(now() - windowMs).at(-1);
			const observed = {
				invalid: last?.invalid ?? 0,
				repeated: last?.repeated ?? 0
			};
			if (observed.repeated > 0)
				return verdict(
					'warn',
					`Not told apart: ${plural(observed.repeated, 'metric')} with the name and labels of another`,
					observed
				);
			if (observed.invalid > 0)
				return verdict(
					'warn',
					`${plural(observed.invalid, 'metric')} without a number`,
					observed
				);

			return verdict('pass', 'Every metric can be told apart', observed);
		}
	);

	add(
		'metrics_compute_dashboard',
		{
			impact: 'degraded',
			summary: 'The live Compute dashboard has no data to show.',
			title: 'Compute dashboard'
		},
		() =>
			judge('dashboard', {
				failed: 'Reading the data for the Compute dashboard failed',
				working: 'The Compute dashboard has its data'
			})
	);

	return checks;
};
