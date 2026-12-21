import type { MetricSample } from './index';
import page from './dashboard/panel.html.txt' with { type: 'text' };
import model from './dashboard/model.js' with { type: 'text' };
import client from './dashboard/client.js' with { type: 'text' };

// The authenticated shell contains no application data. Only same-origin, explicitly
// authorized requests may access the separate numeric feed.
export function computePage() {
	const nonce = crypto.randomUUID();
	const html = page
		.replaceAll('__NONCE__', nonce)
		.replace('__SCRIPT__', () => model + '\n' + client);
	return new Response(html, {
		headers: {
			'content-type': 'text/html; charset=utf-8',
			'cache-control': 'no-store',
			'referrer-policy': 'no-referrer',
			'content-security-policy':
				"default-src 'none'; connect-src 'self'; style-src 'nonce-" +
				nonce +
				"'; script-src 'nonce-" +
				nonce +
				"'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
		}
	});
}

// Reuse the registry contract. Never send arbitrary collector labels, HELP
// text, error messages, or unrelated series to the dashboard.
export function computeFrames(samples: MetricSample[]) {
	const pools = new Map<string, Map<string, number>>();
	for (const { name, labels, value } of samples) {
		if (!name.startsWith('abs_compute_')) continue;
		const field = name.slice('abs_compute_'.length);
		const pool = labels?.pool ?? 'default';
		const workload = labels?.workload;
		let key: string;
		if (
			/^(capacity|workers|retiring|pending_limit|reserved|reservation_blocked|closed|timings_enabled|process_monitoring|group_memory_bytes|group_tasks|group_oom_kills_total|group_throttled_periods_total|group_task_rejections_total)$/.test(
				field
			)
		)
			key = field;
		else if (
			/^process_(state|starts_total|unexpected_exits_total|restarts_total|cpu_seconds|resident_memory_bytes|sample_age_seconds)$/.test(
				field
			)
		) {
			const slot = labels?.process_slot;
			if (!slot || !/^(0|[1-9]\d{0,9})$/.test(slot)) continue;
			key = 'slot.' + slot + '.' + field.slice('process_'.length);
		} else {
			if (workload !== 'foreground' && workload !== 'background')
				continue;
			key = workload + '.' + field;
			if (field === 'tasks_total') {
				if (
					!/^(completed|failed|aborted|OVERLOADED|NO_CAPACITY|CLOSED|TIMEOUT|EXIT|STARTUP)$/.test(
						labels?.outcome ?? ''
					)
				)
					continue;
				key += '.' + labels!.outcome;
			} else if (/^(queue|execution|total)_seconds_bucket$/.test(field)) {
				if (
					labels?.le !== '+Inf' &&
					!Number.isFinite(Number(labels?.le))
				)
					continue;
				key += '.' + labels!.le;
			} else if (!/^(active|pending|busy_seconds_total)$/.test(field))
				continue;
		}
		let series = pools.get(pool);
		if (!series) {
			series = new Map();
			pools.set(pool, series);
		}
		if (series.has(key)) throw new Error('Duplicate Compute series');
		if (!Number.isFinite(value)) throw new Error('Invalid Compute sample');
		series.set(key, value);
	}
	return [...pools]
		.filter(([, data]) => data.has('capacity'))
		.map(([pool, data]) => ({ pool, values: Object.fromEntries(data) }));
}
