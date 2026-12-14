import {
	counter,
	gauge,
	histogram,
	type HistogramSnapshot,
	type MetricCollector,
	type MetricSample
} from '../index';

type Workload = {
	outcomes: Readonly<Record<string, number>>;
	queueSeconds: HistogramSnapshot;
	executionSeconds: HistogramSnapshot;
	totalSeconds: HistogramSnapshot;
};

/** Structural subset of @absolutejs/compute 0.3 pool.metrics(). */
export type ComputeMetricsShape = {
	limit: number;
	workers: number;
	active: number;
	pending: number;
	closed: boolean;
	retiring: number;
	maxPending: number;
	backgroundLimit: number;
	backgroundActive: number;
	backgroundPending: number;
	reservationBlocked: boolean;
	timings?: {
		foreground: Workload;
		background: Workload;
		foregroundBusySeconds: number;
		backgroundBusySeconds: number;
	};
};

export type ComputeCollectorOptions = {
	/** Static labels only, e.g. {pool:'reports'}. */
	labels?: Record<string, string>;
};

export function computeCollector(
	source: () => ComputeMetricsShape | Promise<ComputeMetricsShape>,
	options: ComputeCollectorOptions = {}
): MetricCollector {
	const labels = { ...options.labels };
	for (const name of ['workload', 'outcome', 'le']) {
		if (Object.hasOwn(labels, name))
			throw new Error('[metrics] reserved compute label ' + name);
	}
	return async () => {
		const m = await source();
		const samples: MetricSample[] = [];
		const add = (name: string, value: number, help: string) =>
			samples.push(gauge('abs_compute_' + name, value, { labels, help }));
		add('capacity', m.limit, 'Worker capacity for this process');
		add(
			'workers',
			m.workers,
			'Live worker threads including retiring threads'
		);
		add('retiring', m.retiring, 'Threads awaiting exit');
		add(
			'pending_limit',
			m.maxPending,
			'Maximum pending tasks across workloads'
		);
		add(
			'reserved',
			m.limit - m.backgroundLimit,
			'Worker slots reserved for foreground tasks'
		);
		add(
			'reservation_blocked',
			Number(m.reservationBlocked),
			'Background tasks waiting with otherwise available capacity'
		);
		add('closed', Number(m.closed), 'Pool is closed');
		add(
			'timings_enabled',
			Number(!!m.timings),
			'Task outcome and timing collection is enabled'
		);
		for (const workload of ['foreground', 'background'] as const) {
			const bg = workload === 'background';
			const group = { ...labels, workload };
			samples.push(
				gauge(
					'abs_compute_active',
					bg ? m.backgroundActive : m.active - m.backgroundActive,
					{
						labels: group,
						help: 'Dispatched tasks awaiting settlement'
					}
				),
				gauge(
					'abs_compute_pending',
					bg ? m.backgroundPending : m.pending - m.backgroundPending,
					{ labels: group, help: 'Tasks waiting to dispatch' }
				)
			);
			if (!m.timings) continue;
			const data = m.timings[workload];
			samples.push(
				counter(
					'abs_compute_busy_seconds_total',
					bg
						? m.timings.backgroundBusySeconds
						: m.timings.foregroundBusySeconds,
					{
						labels: group,
						help: 'Worker slot seconds from dispatch through settlement including in-flight tasks'
					}
				)
			);
			for (const [outcome, count] of Object.entries(data.outcomes)) {
				samples.push(
					counter('abs_compute_tasks_total', count, {
						labels: { ...group, outcome },
						help: 'Calls by terminal outcome including rejected submissions'
					})
				);
			}
			samples.push(
				...histogram('abs_compute_queue_seconds', data.queueSeconds, {
					labels: group,
					help: 'Time in the pending queue for admitted tasks'
				}),
				...histogram(
					'abs_compute_execution_seconds',
					data.executionSeconds,
					{
						labels: group,
						help: 'Worker handler wall time for tasks returning a handler reply'
					}
				),
				...histogram('abs_compute_total_seconds', data.totalSeconds, {
					labels: group,
					help: 'End-to-end call duration including rejected submissions'
				})
			);
		}
		return samples;
	};
}
