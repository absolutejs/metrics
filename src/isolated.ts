import { createPool, defineTask } from '@absolutejs/compute';
import type { MetricSample } from './index';

export type IsolatedCollectorOptions = {
	/** Trusted file URL. The module is imported inside the worker only. */
	module: URL | string;
	timeoutMs?: number;
	maxReplyBytes?: number;
} & (
	| {
			isolation?: 'capped';
			parent: string;
			memoryMiB?: number;
			cpuPercent?: number;
			maxTasks?: number;
	  }
	| {
			isolation: 'trusted-thread' | 'trusted-process';
			parent?: never;
			memoryMiB?: never;
			cpuPercent?: never;
			maxTasks?: never;
	  }
);

export function createIsolatedCollector(options: IsolatedCollectorOptions) {
	const mode = options.isolation === undefined ? 'capped' : options.isolation;
	if (
		mode !== 'capped' &&
		mode !== 'trusted-process' &&
		mode !== 'trusted-thread'
	)
		throw new TypeError('Invalid collector isolation');
	if (
		mode !== 'capped' &&
		['parent', 'memoryMiB', 'cpuPercent', 'maxTasks'].some(
			(k) => k in options
		)
	)
		throw new TypeError('Resource limits require capped mode');
	const url = new URL(options.module);
	if (url.protocol !== 'file:')
		throw new TypeError('Expected a local collector module');
	const task = defineTask(url.href, (_: undefined): MetricSample[] => {
		throw new Error('Worker required');
	});
	const pool = createPool({
		isolation: mode === 'trusted-thread' ? 'thread' : 'process',
		processLimits:
			mode === 'capped'
				? {
						parent: options.parent!,
						memoryMiB: options.memoryMiB ?? 128,
						cpuPercent: options.cpuPercent ?? 50,
						maxTasks: options.maxTasks ?? 48
					}
				: undefined,
		maxWorkers: 1,
		maxPending: 1,
		sanitizeErrors: true,
		maxReplyBytes: options.maxReplyBytes ?? 262144,
		timeoutMs: options.timeoutMs ?? 5000
	});
	const run = async (signal?: AbortSignal) => {
		try {
			const samples = await pool.run(task, undefined, { signal });
			if (!Array.isArray(samples)) throw new Error();
			return samples;
		} catch {
			throw new Error('Isolated collector failed');
		}
	};
	const collect = () => run();
	Object.defineProperty(
		collect,
		Symbol.for('absolutejs.metrics.runWithSignal'),
		{ value: run }
	);
	return Object.assign(collect, { close: () => pool.close() });
}
