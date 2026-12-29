const from = '@absolutejs/metrics';
const collectors = [
	'audit',
	'compute',
	'dispatch',
	'egress',
	'errors',
	'handoff',
	'logs',
	'queue',
	'rate-limit',
	'router',
	'runtime',
	'secrets',
	'sync'
].map((sub) => ({
	from: from + '/' + sub,
	name: (sub === 'rate-limit' ? 'rateLimit' : sub) + 'Collector'
}));
collectors.push({ from: from + '/queue', name: 'wakeSchedulerCollector' });
const targets = [
	{
		from,
		name: 'createMetricsRegistry',
		methods: ['register', 'unregister']
	},
	...[
		'counter',
		'gauge',
		'histogram',
		'metricsPlugin',
		'renderPrometheus'
	].map((name) => ({ from, name })),
	{ from: from + '/isolated', name: 'createIsolatedCollector' },
	{ from: from + '/health', name: 'createMetricsHealthChecks' },
	...collectors
];
function inspectMetrics(r, { absent, unknown }) {
	const { call: c, get, errors, pending, warnings, prod } = r;
	const { method, name } = c;
	const input = get('$self');
	function check(k, value, test, optional = false) {
		if (value === unknown) pending.add(k);
		else if (!(optional && value === absent) && !test(value))
			errors.add('Check ' + k);
	}
	const limit = (k) => {
		r.limit(k);
		r.range(k, 2147483647);
	};
	const text = (x) => typeof x === 'string' && x.trim() !== '';
	const count = (x) => Number.isSafeInteger(x) && x >= 0;
	const metric = (x) =>
		text(x) && x.length <= 256 && /^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(x);
	const label = (k) =>
		text(k) &&
		k.length <= 128 &&
		!k.startsWith('__') &&
		/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(k);
	function labels(index, reserved = []) {
		const items = c.argumentMembers(index, 'labels', 'registry');
		if (!items) {
			check(
				'labels',
				c.argumentLiteral(index, 'labels'),
				() => false,
				true
			);
			return;
		}
		if (items.length > (name === 'histogram' ? 31 : 32))
			errors.add('Reduce the number of labels');
		for (const item of items) {
			if (!label(item.name) || reserved.includes(item.name))
				errors.add('Use valid nonreserved labels');
			check(
				'label value',
				item.literal('$self'),
				(v) =>
					typeof v === 'string' &&
					v.length <= 1024 &&
					!/[\r\0]/.test(v)
			);
		}
	}
	if (collectors.some((x) => x.name === name)) {
		check('snapshot callback', c.argumentCallback(0), (x) => x === true);
		if (
			[
				'computeCollector',
				'rateLimitCollector',
				'queueCollector',
				'wakeSchedulerCollector'
			].includes(name)
		)
			labels(
				1,
				name === 'computeCollector' ? ['outcome', 'workload', 'le'] : []
			);
		return;
	}
	if (method) {
		check(
			'source name',
			input,
			(v) => text(v) && v.length <= 128 && !/[\r\n\0]/.test(v)
		);
		if (method === 'register') {
			const f = c.argumentAdapters(1, false)?.[0];
			if (
				!collectors.some(
					(x) => x.name === f?.name && x.from === f?.from
				) &&
				!(
					f?.name === 'createIsolatedCollector' &&
					f.from === from + '/isolated'
				)
			)
				check('collector', c.argumentCallback(1), (v) => v === true);
		}
		return;
	}
	if (name === 'createMetricsHealthChecks') {
		for (const k of ['windowMs', 'failAfter', 'stuckAfterMs']) r.limit(k);
		r.limit('graceMs', 0);
		r.callback('now', true);
		r.optionalText('group');
		check(
			'warnShare',
			get('warnShare'),
			(x) => Number.isFinite(x) && x >= 0 && x <= 1,
			true
		);
		return;
	}
	if (name === 'createMetricsRegistry') {
		if (c.invalidOptions) errors.add('Use registry options');
		for (const k of ['maxSources', 'maxSamples', 'maxBytes', 'timeoutMs'])
			limit(k);
		return;
	}
	if (name === 'metricsPlugin') {
		const registry = c.factory('registry');
		if (
			registry?.from !== from ||
			registry.name !== 'createMetricsRegistry'
		)
			r.methods('registry', 'render', 'collect');
		limit('authorizeTimeoutMs');
		for (const k of ['computeDashboard', 'publicScrape'])
			check(k, get(k), (v) => typeof v === 'boolean', true);
		const open = get('publicScrape');
		r.callback('makeElysia', true);
		r.callback('onUnauthorized', true);
		if (open === true) {
			if (get('computeDashboard') === true)
				errors.add('Protect the compute dashboard with authorize');
			for (const k of ['authorize', 'onUnauthorized']) {
				if (c.callback(k) === unknown) pending.add(k);
				else if (c.callback(k) !== absent)
					errors.add('Remove ' + k + ' for public scrapes');
			}
			if (prod) warnings.add('Confirm anonymous access to metrics');
		} else
			r.callback(
				'authorize',
				open === unknown && get('computeDashboard') !== true
			);
		check(
			'path',
			get('path'),
			(v) =>
				text(v) &&
				/^\/[A-Za-z0-9_./-]*$/.test(v) &&
				!v.includes('//') &&
				!v.split('/').some((x) => x === '.' || x === '..'),
			true
		);
		return;
	}
	if (name === 'createIsolatedCollector') {
		check('module', get('module'), (v) => {
			try {
				return text(v) && new URL(v).protocol === 'file:';
			} catch {
				return false;
			}
		});
		const mode = get('isolation');
		check(
			'isolation',
			mode,
			(x) => ['capped', 'trusted-thread', 'trusted-process'].includes(x),
			true
		);
		limit('timeoutMs');
		limit('maxReplyBytes');
		const trusted = ['trusted-thread', 'trusted-process'].includes(mode);
		if (trusted) {
			for (const k of ['parent', 'memoryMiB', 'cpuPercent', 'maxTasks'])
				if (get(k) !== absent && get(k) !== unknown)
					errors.add('Only capped collectors accept ' + k);
			if (prod)
				warnings.add(
					'Verify trust before running an uncapped collector'
				);
		} else {
			if (mode !== unknown) r.text('parent');
			else r.optionalText('parent');
			for (const k of ['memoryMiB', 'cpuPercent', 'maxTasks']) r.limit(k);
		}
		return;
	}
	if (name === 'renderPrometheus') {
		const entries = c.members('$self', 'list');
		if (!entries) {
			check('samples', input, () => false);
			return;
		}
		for (const item of entries) {
			check('sample name', item.literal('name'), metric);
			check('sample type', item.literal('type'), (x) =>
				['histogram', 'gauge', 'counter', 'untyped'].includes(x)
			);
			check(
				'sample value',
				item.literal('value'),
				(v) => typeof v === 'number'
			);
		}
		return;
	}
	check('metric name', input, metric);
	if (input === 'abs_metrics_source_up')
		warnings.add('Registry status names are reserved');
	check(
		'help',
		c.argumentLiteral(2, 'help'),
		(v) => typeof v === 'string' && v.length <= 4096 && !/[\r\0]/.test(v),
		true
	);
	labels(2, name === 'histogram' ? ['le'] : []);
	if (name !== 'histogram') {
		const value = c.argumentLiteral(1);
		check('metric value', value, (x) => typeof x === 'number');
		if (name === 'counter' && typeof value === 'number' && value < 0)
			warnings.add('Use a gauge for negative values');
		return;
	}
	if (text(input) && input.length > 249)
		errors.add('Leave room for the histogram suffix');
	const total = c.argumentLiteral(1, 'count');
	check('count', total, count);
	check('sum', c.argumentLiteral(1, 'sum'), Number.isFinite);
	const buckets = c.argumentMembers(1, 'buckets', 'list');
	if (!buckets) {
		check('buckets', c.argumentLiteral(1, 'buckets'), () => false);
		return;
	}
	let prev = -Infinity,
		n = 0;
	for (const b of buckets) {
		const le = b.literal('le'),
			value = b.literal('count');
		check('bucket boundary', le, (x) => Number.isFinite(x) && x > prev);
		check(
			'cumulative count',
			value,
			(x) => count(x) && x >= n && (!count(total) || x <= total)
		);
		if (Number.isFinite(le)) prev = le;
		if (count(value)) n = value;
	}
}
export default {
	contract: 1,
	check(context) {
		if (!context.reviewSource)
			return [
				{
					id: 'source',
					label: 'metrics diagnostics',
					status: 'skip',
					detail: 'Use Doctor 0.147.0 or later for package source checks.'
				}
			];
		return context.reviewSource(targets, inspectMetrics);
	}
};
