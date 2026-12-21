const $ = (id) => document.getElementById(id);
const show = (id, value) => ($(id).textContent = value);
const histories = new Map();
let token = '',
	generation = 0,
	timer,
	paused = false,
	updated;
const pct = (value) =>
	Number.isFinite(value) ? (value * 100).toFixed(1) + '%' : '—';
const num = (x) =>
	Number.isFinite(x)
		? x.toLocaleString('en-US', { maximumFractionDigits: 2 })
		: '—';
function status(label, kind = '') {
	show('status', label);
	$('status').className = kind;
}
function message(text) {
	show('message', text);
	$('message').hidden = !text;
}
function stop() {
	clearTimeout(timer);
	generation++;
	token = '';
	paused = false;
	histories.clear();
	$('pool').replaceChildren();
	$('login').hidden = false;
	$('logout').hidden = $('dashboard').hidden = true;
	$('submit').disabled = false;
	show('pause', 'Pause');
	show('error', '');
	status('Offline');
}
$('logout').onclick = stop;
$('connect').onsubmit = (e) => {
	e.preventDefault();
	token = $('token').value.trim();
	$('token').value = '';
	$('submit').disabled = true;
	show('error', '');
	status('Connecting');
	poll(++generation);
};
$('pause').onclick = () => {
	paused = !paused;
	clearTimeout(timer);
	generation++;
	show('pause', paused ? 'Resume' : 'Pause');
	if (paused) status('Paused');
	else poll(generation);
};
async function poll(id) {
	try {
		const url = new URL(location.href);
		url.search = url.hash = '';
		url.pathname = url.pathname.replace(/\/$/, '') + '/data';
		const response = await fetch(url, {
			headers: token ? { authorization: 'Bearer ' + token } : {},
			credentials: token ? 'omit' : 'same-origin',
			redirect: 'error',
			cache: 'no-store',
			signal: AbortSignal.timeout(8000)
		});
		if (id !== generation) return;
		if (response.status === 401 || response.status === 403) {
			stop();
			show(
				'error',
				'Access denied. Check the token and server configuration.'
			);
			return;
		}
		if (!response.ok) throw Error();
		const data = await response.json();
		if (id !== generation) return;
		const selected = $('pool').value;
		const names = new Set(data.pools.map((p) => p.pool));
		for (const key of histories.keys())
			if (!names.has(key)) histories.delete(key);
		for (const { pool, values } of data.pools) {
			if (!histories.has(pool)) histories.set(pool, []);
			append(histories.get(pool), {
				instance: data.instance,
				at: data.at,
				v: values
			});
		}
		$('pool').replaceChildren(
			...Array.from(names, (n) => new Option(n, n))
		);
		if (names.has(selected)) $('pool').value = selected;
		updated = new Date().toLocaleTimeString();
		$('login').hidden = true;
		$('dashboard').hidden = $('logout').hidden = false;
		$('panels').hidden = !names.size;
		message(
			names.size
				? ''
				: 'No Compute pools registered. Register computeCollector(pool.metrics) in this registry.'
		);
		status('Live', 'live');
		render();
	} catch {
		if (id !== generation) return;
		if (!$('login').hidden) {
			stop();
			show('error', 'Connection failed. Check the metrics service.');
			return;
		}
		message(
			'Data is stale. Retrying in five seconds. Check the connection and use unique pool labels.'
		);
		status('Stale', 'warn');
	}
	if (id === generation && !paused) timer = setTimeout(() => poll(id), 5000);
}
function chart(id, rows, series, unit) {
	const el = $(id),
		ctx = el.getContext('2d'),
		w = el.clientWidth,
		h = el.clientHeight,
		dpr = Math.min(2, devicePixelRatio || 1);
	el.width = w * dpr;
	el.height = h * dpr;
	ctx.scale(dpr, dpr);
	const l = 54,
		r = w - 8,
		b = h - 26,
		top = 10;
	const max =
		unit === '%'
			? 100
			: Math.max(
					1,
					Math.ceil(
						Math.max(0, ...series.flat().filter(Number.isFinite)) *
							1.1
					)
				);
	const span = Math.max(15000, rows.at(-1).at - rows[0].at);
	const x = (i) => r - ((rows.at(-1).at - rows[i + 1].at) / span) * (r - l);
	const y = (v) => b - (Math.min(max, v) / max) * (b - top);
	ctx.font = '11px system-ui';
	ctx.fillStyle = '#99acbf';
	ctx.textAlign = 'right';
	for (let i = 0; i <= 4; i++) {
		const n = (i * max) / 4;
		ctx.fillText(num(n) + unit, l - 7, y(n) + 3);
		ctx.strokeStyle = '#253140';
		ctx.beginPath();
		ctx.moveTo(l, y(n));
		ctx.lineTo(r, y(n));
		ctx.stroke();
	}
	ctx.fillText(paused ? 'Paused' : 'Latest', r, b + 20);
	ctx.textAlign = 'left';
	ctx.fillText('−' + Math.round(span / 1000) + 's', l, b + 20);
	series.forEach((line, k) => {
		ctx.strokeStyle = ctx.fillStyle = k ? '#b49bff' : '#56e2c2';
		ctx.lineWidth = 2;
		ctx.lineJoin = 'round';
		let prev = false;
		ctx.beginPath();
		line.forEach((v, i) => {
			if (Number.isFinite(v)) {
				if (prev) ctx.lineTo(x(i), y(v));
				else ctx.moveTo(x(i), y(v));
				prev = true;
			} else prev = false;
		});
		ctx.stroke();
		line.forEach((v, i) => {
			if (Number.isFinite(v)) {
				ctx.beginPath();
				ctx.arc(x(i), y(v), 2.4, 0, Math.PI * 2);
				ctx.fill();
			}
		});
	});
	if (!series.flat().some(Number.isFinite)) {
		ctx.fillStyle = '#9cacc0';
		ctx.textAlign = 'center';
		ctx.fillText(
			!rows.at(-1).v.timings_enabled
				? 'Timings disabled'
				: rows.length < 2
					? 'Waiting for next sample'
					: 'No measured activity',
			w / 2,
			h / 2
		);
	}
}
function addRow(id, cells, k) {
	const tr = $(id).insertRow();
	cells.forEach((value, i) => {
		const cell = tr.insertCell();
		cell.textContent = value;
		if (id === 'slots')
			cell.dataset.heading =
				$('slotTable').tHead.rows[0].cells[i].textContent;
		if (!i) cell.className = k ? 'bg' : 'fg';
	});
}
function render() {
	const all = histories.get($('pool').value);
	if (!all?.length) {
		show('scope', 'No active sources');
		return;
	}
	const end = all.at(-1);
	const rows = all.filter(
		(x) => end.at - x.at <= Number($('window').value) * 1000
	);
	const v = end.v,
		first = rows[0],
		stats = interval(first, end),
		ready = rows.length > 1 && v.timings_enabled;
	$('processes').hidden = !v.process_monitoring;
	$('slots').replaceChildren();
	if (v.process_monitoring) {
		const slots = processRows(rows);
		const group = [
			['Memory (MiB)', v.group_memory_bytes / 1048576],
			['OS tasks', v.group_tasks],
			['Throttled periods', v.group_throttled_periods_total],
			['OOM kills', v.group_oom_kills_total],
			['Task rejections', v.group_task_rejections_total]
		].filter(([, value]) => Number.isFinite(value));
		$('limits').hidden = !group.length;
		show(
			'limits',
			group.map(([name, value]) => name + ' ' + num(value)).join(' · ')
		);
		$('slotTable').hidden = !slots.length;
		show(
			'sampleNote',
			slots.length
				? 'CPU is measured between samples. 100% uses one core. Exits and restarts count unexpected losses and their replacements since pool creation.'
				: 'Waiting for the first child process.'
		);
		for (const s of slots)
			addRow(
				'slots',
				[
					String(s.slot),
					s.state,
					num(s.rss),
					pct(s.cpu),
					num(s.seconds),
					num(s.age),
					num(s.exits),
					num(s.restarts)
				],
				s.state === 'Background'
			);
	}
	const phase = $('phase').value;
	show(
		'scope',
		'Updated ' +
			updated +
			' · ' +
			Math.round(stats.seconds) +
			's observed · 5s sampling'
	);
	show('util', ready ? pct(stats.util) : '—');
	show('busy', v.workers + ' live · ' + v.retiring + ' retiring');
	show(
		'active',
		v['foreground.active'] + v['background.active'] + ' / ' + v.capacity
	);
	show('reserve', v.reserved + ' reserved for foreground');
	show('pending', v['foreground.pending'] + v['background.pending']);
	show(
		'waiting',
		v['background.pending'] + ' background · limit ' + v.pending_limit
	);
	show('rate', ready ? num(stats.done / stats.seconds) : '—');
	show(
		'outcomes',
		ready
			? stats.rejects + ' rejected · ' + stats.timeouts + ' timed out'
			: 'Awaiting measurements'
	);
	const [heading, detail] = advice(rows);
	show('advice', heading);
	show('detail', detail);
	show('phaseTitle', $('phase').selectedOptions[0].text + ' · milliseconds');
	$('latencies').replaceChildren();
	$('calls').replaceChildren();
	const busy = [],
		lat = [];
	workloads.forEach((work, k) => {
		const label = k ? 'Background' : 'Foreground';
		const points = [0.5, 0.95, 0.99].map((q) =>
			percentile(first.v, v, work, phase, q)
		);
		addRow(
			'latencies',
			[
				label,
				ready ? (points[0]?.n ?? 0) : '—',
				...points.map((x) =>
					x ? (x.overflow ? '>' : '') + num(x.ms) : '—'
				)
			],
			k
		);
		const count = (name) => {
			const key = work + '.tasks_total.' + name;
			return v[key] - first.v[key];
		};
		addRow(
			'calls',
			[
				label,
				...[
					count('completed'),
					count('OVERLOADED') + count('NO_CAPACITY'),
					count('TIMEOUT'),
					count('failed') +
						count('EXIT') +
						count('STARTUP') +
						count('CLOSED'),
					count('aborted')
				].map((n) => (ready ? num(n) : '—'))
			],
			k
		);
		busy.push(
			rows
				.slice(1)
				.map(
					(b, i) => (interval(rows[i], b).busy[k] * 100) / v.capacity
				)
		);
		lat.push(
			rows.slice(1).map((b, i) => {
				const p = percentile(rows[i].v, b.v, work, phase, 0.95);
				return p && !p.overflow ? p.ms : null;
			})
		);
	});
	chart('useChart', rows, busy, '%');
	chart('latChart', rows, lat, '');
}
for (const name of ['pool', 'window', 'phase']) $(name).onchange = render;
window.addEventListener('resize', render);
window.addEventListener('pagehide', stop);
