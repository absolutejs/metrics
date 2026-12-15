// In-memory, per-tab sliding window. Start over on process changes, gaps,
// pool reconfiguration, or a counter decreasing between observations.
export const workloads = ['foreground', 'background'];
export function append(history, frame) {
	const last = history.at(-1);
	if (
		last &&
		(frame.instance !== last.instance ||
			frame.at <= last.at ||
			frame.at - last.at > 15000 ||
			['capacity', 'reserved', 'timings_enabled'].some(
				(k) => frame.v[k] !== last.v[k]
			) ||
			Object.keys(last.v).some(
				(k) =>
					/busy_seconds_total|tasks_total|_bucket/.test(k) &&
					(frame.v[k] === undefined || frame.v[k] < last.v[k])
			))
	)
		history.length = 0;
	history.push(frame);
	while (history.length > 61 || frame.at - history[0].at > 300000)
		history.shift();
}
export function percentile(start, end, work, phase, q) {
	const prefix = work + '.' + phase + '_seconds_bucket.';
	const count = (k) => end[k] - start[k];
	const n = count(prefix + '+Inf');
	if (!(n > 0)) return null;
	let lo = 0,
		prev = 0;
	const bounds = Object.keys(end)
		.filter((k) => k.startsWith(prefix) && k !== prefix + '+Inf')
		.sort((a, b) => endBound(a) - endBound(b));
	function endBound(k) {
		return Number(k.slice(prefix.length));
	}
	for (const k of bounds) {
		const hi = endBound(k),
			c = count(k);
		if (!Number.isFinite(c) || c < prev || c > n) return null;
		if (c >= q * n)
			return {
				ms: 1000 * (lo + ((hi - lo) * (q * n - prev)) / (c - prev)),
				n
			};
		lo = hi;
		prev = c;
	}
	return { ms: lo * 1000, n, overflow: true };
}
export function interval(a, b) {
	const seconds = (b.at - a.at) / 1000;
	const delta = (key) => b.v[key] - a.v[key];
	const busy = workloads.map(
		(w) => delta(w + '.busy_seconds_total') / seconds
	);
	const sum = (field) =>
		workloads.reduce((n, w) => n + delta(w + '.tasks_total.' + field), 0);
	return {
		busy,
		seconds,
		util: b.v.capacity ? (busy[0] + busy[1]) / b.v.capacity : null,
		done: sum('completed'),
		rejects: sum('OVERLOADED') + sum('NO_CAPACITY'),
		timeouts: sum('TIMEOUT'),
		failed: sum('failed') + sum('EXIT') + sum('STARTUP')
	};
}
export function advice(rows) {
	const v = rows.at(-1).v;
	if (v.closed)
		return [
			'Pool closed',
			'Check the application lifecycle before changing capacity.'
		];
	if (!v.capacity)
		return [
			'No worker capacity',
			'Check memory, CPU limits and the process count before starting Queue.'
		];
	if (v.reserved === v.capacity)
		return [
			'All slots reserved',
			'Lower the reservation or use a separate pool if background tasks should run.'
		];
	if (!v.timings_enabled)
		return [
			'Enable timing collection',
			'Set metrics: true on the Compute pool for latency, outcomes and utilization.'
		];
	if (rows.length < 2)
		return [
			'Collecting a baseline',
			'The next sample will show changes in the worker counters.'
		];
	const span = interval(rows[0], rows.at(-1));
	if (span.rejects)
		return [
			'Check rejected work',
			span.rejects +
				' calls hit overload or capacity limits. Check the pending limit and worker budget before increasing concurrency.'
		];
	if (span.timeouts || span.failed)
		return [
			'Inspect failures',
			'Compare queue and handler latency before adjusting deadlines or worker capacity.'
		];
	if (rows.length < 7 || span.seconds < 30)
		return [
			'Watching the pool',
			'Wait for 30 seconds of samples before adjusting the reservation.'
		];
	const held = rows.filter((x) => x.v.reservation_blocked).length;
	const waiting = rows.filter((x) => x.v['foreground.pending'] > 0).length;
	if (waiting >= rows.length / 3 && span.util >= 0.8)
		return [
			'Foreground work is waiting',
			'Test lower Queue concurrency or isolate background work. Compare foreground p95 before and after.'
		];
	if (
		v.reserved &&
		held >= rows.length / 2 &&
		!waiting &&
		!rows.some((x) => x.v['foreground.active'] > 0)
	) {
		const fg = percentile(rows[0].v, v, 'foreground', 'queue', 0.95);
		if (!fg || (!fg.overflow && fg.ms < 5))
			return [
				'Review reserved slots',
				'Background work waited with free capacity on ' +
					Math.round((100 * held) / rows.length) +
					'% of samples. Test a smaller reservation under typical foreground traffic.'
			];
	}
	if (!span.done)
		return [
			'Waiting for activity',
			'No completions in this window. Run a representative workload before tuning.'
		];
	return [
		'Keep observing',
		'No sustained pressure detected in this window. Compare queue p95 to your latency target before changing the pool.'
	];
}

// Two adjacent samples of the same child are required for a CPU rate.
// A portable worker may be reporting the same old measurement twice.
export function processRows(rows) {
	const now = rows.at(-1),
		prev = rows.at(-2);
	const names = [
		'Stopped',
		'Starting',
		'Idle',
		'Foreground',
		'Background',
		'Retiring'
	];
	return Object.keys(now.v)
		.filter((k) => /^slot\.\d+\.state$/.test(k))
		.map((k) => {
			const prefix = k.slice(0, -5);
			const get = (field) => now.v[prefix + field];
			const old = (field) => prev?.v[prefix + field];
			const elapsed =
				(now.at - prev?.at) / 1000 -
				get('sample_age_seconds') +
				old('sample_age_seconds');
			const cpu = get('cpu_seconds') - old('cpu_seconds');
			const same =
				prev &&
				prev.instance === now.instance &&
				get('starts_total') === old('starts_total');
			return {
				slot: Number(k.split('.')[1]),
				state: names[get('state')] ?? '—',
				rss: get('resident_memory_bytes') / 1048576,
				cpu: same && elapsed > 0.1 && cpu >= 0 ? cpu / elapsed : null,
				seconds: get('cpu_seconds'),
				age: get('sample_age_seconds'),
				exits: get('unexpected_exits_total'),
				restarts: get('restarts_total')
			};
		})
		.sort((a, b) => a.slot - b.slot);
}
