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

const states = [
	'stopped',
	'starting',
	'idle',
	'foreground',
	'background',
	'retiring'
] as const;

/** Structural subset of pool.metrics(), including optional process samples. */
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
	processGroup?: {
		memoryBytes?: number;
		tasks?: number;
		oomKills?: number;
		throttledPeriods?: number;
		taskRejections?: number;
	};
	processes?: readonly {
		slot: number;
		state: (typeof states)[number];
		starts: number;
		unexpectedExits: number;
		restarts: number;
		usage?: { rssBytes: number; cpuSeconds: number; ageSeconds: number };
	}[];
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
		add('workers', m.workers, 'Live workers including retiring workers');
		add('retiring', m.retiring, 'Workers awaiting exit');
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
		if (m.processGroup) {
			const group = m.processGroup;
			if (group.memoryBytes !== undefined)
				add(
					'group_memory_bytes',
					group.memoryBytes,
					'Memory charged to the worker cgroup'
				);
			if (group.tasks !== undefined)
				add(
					'group_tasks',
					group.tasks,
					'Worker cgroup tasks including threads'
				);
			for (const [name, value, help] of [
				[
					'oom_kills',
					group.oomKills,
					'Kernel OOM kills in the worker cgroup'
				],
				[
					'throttled_periods',
					group.throttledPeriods,
					'CPU periods throttled in the worker cgroup'
				],
				[
					'task_rejections',
					group.taskRejections,
					'Kernel task creation rejections in the worker cgroup'
				]
			] as const) {
				if (value !== undefined)
					samples.push(
						counter('abs_compute_group_' + name + '_total', value, {
							labels,
							help
						})
					);
			}
		}
		if (m.processes) {
			if (Object.hasOwn(labels, 'process_slot'))
				throw new Error(
					'[metrics] reserved compute label process_slot'
				);
			add('process_monitoring', 1, 'Per-slot process monitoring enabled');
			for (const proc of m.processes) {
				if (
					!Number.isSafeInteger(proc.slot) ||
					proc.slot < 0 ||
					proc.slot >= m.limit ||
					!states.includes(proc.state)
				)
					throw new Error('[metrics] invalid process slot');
				const group = { ...labels, process_slot: String(proc.slot) };
				const emit = (
					name: string,
					value: number,
					help: string,
					kind: typeof gauge = gauge
				) =>
					samples.push(
						kind('abs_compute_process_' + name, value, {
							labels: group,
							help
						})
					);
				emit(
					'state',
					states.indexOf(proc.state),
					'0 stopped, 1 starting, 2 idle, 3 foreground, 4 background, 5 retiring'
				);
				emit(
					'starts_total',
					proc.starts,
					'Child processes started in this slot',
					counter
				);
				emit(
					'unexpected_exits_total',
					proc.unexpectedExits,
					'Child exits without scheduler retirement',
					counter
				);
				emit(
					'restarts_total',
					proc.restarts,
					'Replacement starts after unexpected exits',
					counter
				);
				if (proc.usage) {
					emit(
						'resident_memory_bytes',
						proc.usage.rssBytes,
						'Resident memory of this child at last sample'
					);
					emit(
						'cpu_seconds',
						proc.usage.cpuSeconds,
						'User and system CPU seconds of the current child since launch'
					);
					emit(
						'sample_age_seconds',
						proc.usage.ageSeconds,
						'Seconds since the last resource sample'
					);
				}
			}
		}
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
