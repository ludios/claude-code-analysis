// Builds a self-contained HTML page for judging whether bigger `claude`
// binaries are slower: binary size and the medians of five benchmark
// metrics over time, from data/speed_runs.jsonl (see measure_speed.ts); TUI
// sessions leave out the two wall times. All series share one axis by being
// indexed to the first version that the selected way of running sessions
// measured (= 100). Below the chart, a table shows how each metric changed
// at the largest size steps.

import { readFile, writeFile } from "node:fs/promises";
import { configure, getConsoleSink, getLogger } from "@logtape/logtape";
import { A } from "ayy";
import type { VsixRow } from "./claude_harness.ts";
import { render_chart_page } from "./chart_common.ts";

const INPUT_JSONL = "data/speed_runs.jsonl";
const VSIX_JSONL  = "data/vsix_sizes.jsonl";
const OUTPUT_HTML = "data/speed_chart.html";
const PLATFORM    = "linux-x64";

// Each series keeps its palette slot forever. The slots follow the order
// that the composition chart validated, which skips slot 6 (a green too
// close to slot 3's aqua).
const SERIES = [
	{ key: "file_size",    label: "binary size",       unit: "MB", scale: 1e-6, digits: 0, slot: 1 },
	{ key: "instructions", label: "instructions",      unit: "G",  scale: 1e-9, digits: 2, slot: 2 },
	{ key: "cpu_ms",       label: "CPU time",          unit: "s",  scale: 1e-3, digits: 2, slot: 3 },
	{ key: "session_ms",   label: "session wall time", unit: "s",  scale: 1e-3, digits: 2, slot: 4 },
	{ key: "startup_ms",   label: "startup wall time", unit: "ms", scale: 1,    digits: 0, slot: 5 },
	{ key: "peak_rss",     label: "peak memory",       unit: "MB", scale: 1e-6, digits: 0, slot: 7 },
] as const;

type SeriesKey = typeof SERIES[number]["key"];

/** A way the sessions were run. */
interface Variant {
	/** variant_of() of its runs */
	key: string;
	label: string;
	/** Series that its runs do not measure meaningfully. */
	omits: readonly SeriesKey[];
}

// A TUI's startup lasts as long as whatever animation the version plays
// (a 3 s one in 2.1.78-2.1.92, a logo from 2.1.246 on), and most of a TUI
// session's wall time is the harness waiting for the output to go quiet.
const TUI_OMITS: readonly SeriesKey[] = ["session_ms", "startup_ms"];

/** Ways the sessions were run, in selector order. */
const VARIANTS: readonly Variant[] = [
	{ key: "headless warm", label: "headless (stream-json), binary in page cache",           omits: [] },
	{ key: "tui warm",      label: "interactive TUI, binary in page cache",                  omits: TUI_OMITS },
	{ key: "headless cold", label: "headless (stream-json), binary evicted from page cache", omits: [] },
	{ key: "tui cold",      label: "interactive TUI, binary evicted from page cache",        omits: TUI_OMITS },
];

/** Rows in the table of size steps. */
const STEP_COUNT = 10;

const log = getLogger(["chart"]);

/** One row of data/speed_runs.jsonl, as far as this page reads it. */
interface RunRow {
	version: string;
	release_date: string;
	file_size: number;
	host: string;
	jobs: number;
	mode: "headless" | "tui";
	cold: boolean;
	instructions: number;
	cpu_ms: number;
	session_ms: number;
	startup_ms: number;
	peak_rss: number;
	tool_errors: number;
}

/** The dataset embedded into the page. */
interface ChartData {
	/** Unix timestamps in seconds, one per version, strictly increasing. */
	timestamps: number[];
	versions: string[];
	/** Series labels, units, display digits, and palette slots, in SERIES order. */
	labels: string[];
	units: string[];
	digits: number[];
	slots: number[];
	/** Labels of the variants with data, in selector order. */
	variants: string[];
	/** [variant][series]: whether the variant measures the series. */
	measures: boolean[][];
	/** [variant][series][version]: median over repetitions, in the series'
	 * unit; null where a version has no runs of the variant, and throughout
	 * a series that the variant does not measure. */
	values: (number | null)[][][];
	/** [variant][version]: number of repetitions. */
	reps: number[][];
}

/** @returns the key in VARIANTS for the way the run was done */
function variant_of(row: RunRow): string {
	return `${row.mode} ${row.cold ? "cold" : "warm"}`;
}

/** @returns the median of a non-empty list */
function median(xs: number[]): number {
	A.gt(xs.length, 0, "median of nothing");
	const sorted = xs.toSorted((a, b) => a - b);
	const mid    = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * @param rows parsed runs without tool errors, any order
 * @returns dataset ready for embedding, oldest version first
 */
function build_chart_data(rows: RunRow[]): ChartData {
	A.gt(rows.length, 0, `no usable rows in ${INPUT_JSONL}`);
	const versions = new Map<string, { time_ms: number, size: number }>();
	const runs     = new Map<string, RunRow[]>();
	for (const row of rows) {
		const time_ms = Date.parse(row.release_date);
		A(Number.isFinite(time_ms), () => `${row.version}: bad release_date ${row.release_date}`);
		const seen = versions.get(row.version);
		if (seen === undefined) {
			versions.set(row.version, { time_ms, size: row.file_size });
		} else {
			A.eq(seen.time_ms, time_ms, () => `${row.version}: runs disagree on the release time`);
			A.eq(seen.size, row.file_size, () => `${row.version}: runs disagree on the binary size`);
		}
		const key = `${variant_of(row)} ${row.version}`;
		runs.set(key, [...runs.get(key) ?? [], row]);
	}
	const ordered = [...versions.entries()].toSorted((a, b) => a[1].time_ms - b[1].time_ms);
	for (let i = 1; i < ordered.length; i++) {
		A.lt(ordered[i - 1]![1].time_ms, ordered[i]![1].time_ms, () => `versions ${ordered[i - 1]![0]} and ${ordered[i]![0]} share a release time`);
	}
	const unknown = [...new Set(rows.map(variant_of))].filter((key) => !VARIANTS.some((variant) => variant.key === key));
	A.eq(unknown.join(", "), "", "runs of variants missing from VARIANTS");
	// Timings are comparable only between runs on one host with one --jobs.
	for (const variant of VARIANTS) {
		const conditions = new Set(rows.filter((row) => variant_of(row) === variant.key).map((row) => `${row.host} --jobs ${row.jobs}`));
		A.lte(conditions.size, 1, () => `${variant.key} runs come from several setups: ${[...conditions].join("; ")}`);
	}
	const present = VARIANTS.filter((variant) => rows.some((row) => variant_of(row) === variant.key));
	const runs_of = (variant: string, version: string) => runs.get(`${variant} ${version}`) ?? [];
	return {
		timestamps: ordered.map(([, v]) => Math.floor(v.time_ms / 1000)),
		versions:   ordered.map(([version]) => version),
		labels:     SERIES.map((s) => s.label),
		units:      SERIES.map((s) => s.unit),
		digits:     SERIES.map((s) => s.digits),
		slots:      SERIES.map((s) => s.slot),
		variants:   present.map((variant) => variant.label),
		measures:   present.map((variant) => SERIES.map((s) => !variant.omits.includes(s.key))),
		values:     present.map((variant) => SERIES.map((s) => ordered.map(([version]) => {
			const of_version = runs_of(variant.key, version);
			return of_version.length === 0 || variant.omits.includes(s.key) ? null : median(of_version.map((run) => run[s.key])) * s.scale;
		}))),
		reps:       present.map((variant) => ordered.map(([version]) => runs_of(variant.key, version).length)),
	};
}

const CLIENT_JS = `
const variant_el = document.getElementById("variant");
for (const [v, label] of DATA.variants.entries()) {
	variant_el.add(new Option(label, String(v)));
}
variant_el.addEventListener("change", () => {
	if (plot !== null) {
		rebuild_plot();
	}
	render_notes();
});

/** @returns the selected variant's [series][version] values, each as a percentage of its first non-null value */
function indexed() {
	return DATA.values[Number(variant_el.value)].map((values) => {
		const base = values.find((value) => value !== null);
		return values.map((value) => value === null ? null : value / base * 100);
	});
}

/** @returns the indexes of the versions that the selected variant measured */
function measured() {
	const reps = DATA.reps[Number(variant_el.value)];
	return DATA.versions.map((_, idx) => idx).filter((idx) => reps[idx] > 0);
}

/**
 * @param s index of a series
 * @param value a value of that series, in its unit, or null
 * @returns the value with its unit, or a dash for null
 */
function fmt_value(s, value) {
	return value === null ? "\\u2014" : value.toFixed(DATA.digits[s]) + " " + DATA.units[s];
}

/**
 * @param before a positive value
 * @param after a later value of the same series
 * @returns the change from before to after in whole percent, signed, e.g. "+12%"
 */
function fmt_change(before, after) {
	const pct = Math.round((after / before - 1) * 100);
	return (pct > 0 ? "+" : pct < 0 ? "\\u2212" : "") + Math.abs(pct) + "%";
}

/**
 * @param shown per series, whether it is shown; all if null
 * @returns the plot of the selected variant
 */
function make_plot(shown) {
	shown = shown ?? DATA.labels.map(() => true);
	const opts = {
		width:  chart_el.clientWidth,
		height: 420,
		scales: {
			y: { range: (u, min, max) => [0, max * 1.04] },
		},
		axes: [
			{
				stroke: css_var("--text-muted"),
				grid:   { stroke: css_var("--gridline"), width: 1 },
				ticks:  { stroke: css_var("--baseline"), width: 1 },
			},
			{
				label:     "relative to v" + DATA.versions[measured()[0]] + " (= 100)",
				labelSize: 24,
				stroke:    css_var("--text-muted"),
				grid:      { stroke: css_var("--gridline"), width: 1 },
				ticks:     { show: false },
			},
		],
		series: [
			{},
			...DATA.labels.map((label, s) => ({
				label,
				show:     shown[s],
				stroke:   css_var("--series-" + DATA.slots[s]),
				width:    2,
				spanGaps: true,
			})),
		],
		cursor: {
			points: { size: 8 },
			y:      false,
		},
		legend: { live: false },
		hooks: {
			setCursor: [place_tooltip],
		},
	};
	const u = new uPlot(opts, [DATA.timestamps, ...indexed()], chart_el);
	// The legend lists only the series that the variant measures.
	const rows = u.root.querySelectorAll(".u-legend .u-series");
	for (const [s, measured] of DATA.measures[Number(variant_el.value)].entries()) {
		rows[s].style.display = measured ? "" : "none";
	}
	return u;
}

/**
 * @param v index of a variant
 * @returns indexes of the series, other than binary size, that it measures
 */
function metrics_of(v) {
	return DATA.labels.map((_, s) => s).filter((s) => s > 0 && DATA.measures[v][s]);
}

/**
 * @param u the plot
 * @param idx index of the version under the cursor
 */
function build_tooltip(u, idx) {
	tooltip_el.replaceChildren();
	const variant = Number(variant_el.value);
	const reps    = DATA.reps[variant][idx];
	const version = document.createElement("div");
	version.className   = "tt-version";
	version.textContent = "v" + DATA.versions[idx];
	const date = document.createElement("div");
	date.className   = "tt-date";
	date.textContent = fmt_date(DATA.timestamps[idx]) + " \\u00b7 " + (reps === 0 ? "not run this way" : "median of " + reps + (reps === 1 ? " run" : " runs"));
	const table = document.createElement("table");
	const index = u.data.slice(1);
	for (let s = 0; s < DATA.labels.length; s++) {
		if (!u.series[s + 1].show || reps === 0 || !DATA.measures[variant][s]) {
			continue;
		}
		const row = table.insertRow();
		const key = document.createElement("span");
		key.className = "tt-key";
		key.style.background = css_var("--series-" + DATA.slots[s]);
		row.insertCell().appendChild(key);
		const name = row.insertCell();
		name.className          = "tt-name";
		name.style.paddingRight = "8px";
		name.textContent        = DATA.labels[s];
		const value = row.insertCell();
		value.className   = "tt-value";
		value.textContent = fmt_value(s, DATA.values[variant][s][idx]);
		const relative = row.insertCell();
		relative.className   = "tt-name";
		relative.textContent = "= " + index[s][idx].toFixed(0);
	}
	tooltip_el.append(version, date, table);
}

/** Fill the table of the largest size steps for the selected variant. */
function render_notes() {
	const variant = Number(variant_el.value);
	const values  = DATA.values[variant];
	const metrics = metrics_of(variant);
	const idx     = measured();
	const steps  = idx.slice(1)
		.map((b, k) => ({ a: idx[k], b, delta: Math.round(values[0][b] - values[0][idx[k]]) }))
		.filter((step) => step.delta !== 0)
		.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta))
		.slice(0, ${STEP_COUNT});
	document.getElementById("steps-intro").textContent = "The " + steps.length + " largest changes in binary size between consecutive versions measured this way, and how each median changed at the same step. Each step also changes the code, so no one step separates the effect of size from that of the code; but if size itself cost much speed or memory, the steps would show it consistently.";

	const table = document.getElementById("steps");
	table.replaceChildren();
	const head = table.createTHead().insertRow();
	for (const title of ["From", "To", "size change", ...metrics.map((s) => DATA.labels[s] + " change")]) {
		const th = document.createElement("th");
		th.textContent = title;
		head.appendChild(th);
	}
	const body = table.createTBody();
	for (const { a, b, delta } of steps) {
		const row = body.insertRow();
		row.insertCell().textContent = DATA.versions[a];
		row.insertCell().textContent = DATA.versions[b];
		row.insertCell().textContent = (delta > 0 ? "+" : "\\u2212") + Math.abs(delta) + " " + DATA.units[0];
		for (const s of metrics) {
			row.insertCell().textContent = fmt_change(values[s][a], values[s][b]);
		}
	}
}
render_notes();`;

const TABLE_JS = `
	const head = table_el.createTHead();
	const top  = head.insertRow();
	const sub  = head.insertRow();
	for (const title of ["Version", "Released", "size (MB)"]) {
		const th = document.createElement("th");
		th.textContent = title;
		th.rowSpan     = 2;
		top.appendChild(th);
	}
	for (const [v, label] of DATA.variants.entries()) {
		const th = document.createElement("th");
		th.textContent = label;
		th.colSpan     = metrics_of(v).length;
		top.appendChild(th);
		for (const s of metrics_of(v)) {
			const sub_th = document.createElement("th");
			sub_th.textContent     = DATA.labels[s] + " (" + DATA.units[s] + ")";
			sub_th.style.textAlign = "right";
			sub.appendChild(sub_th);
		}
	}
	const body = table_el.createTBody();
	for (let idx = DATA.versions.length - 1; idx >= 0; idx--) {
		const row = body.insertRow();
		row.insertCell().textContent = DATA.versions[idx];
		row.insertCell().textContent = fmt_date(DATA.timestamps[idx]);
		const size = DATA.values.map((values) => values[0][idx]).find((value) => value !== null);
		row.insertCell().textContent = size.toFixed(DATA.digits[0]);
		for (let v = 0; v < DATA.variants.length; v++) {
			for (const s of metrics_of(v)) {
				const value = DATA.values[v][s][idx];
				row.insertCell().textContent = value === null ? "\\u2014" : value.toFixed(DATA.digits[s]);
			}
		}
	}`;

/**
 * @param data the charted dataset
 * @returns the versions in VSIX_JSONL with a PLATFORM binary that were
 *   released within the charted span but are not charted, oldest first
 */
async function uncharted_versions(data: ChartData): Promise<string[]> {
	const charted  = new Set(data.versions);
	const first_ms = data.timestamps[0]! * 1000;
	const last_ms  = data.timestamps.at(-1)! * 1000 + 999;
	return (await readFile(VSIX_JSONL, "utf8")).trimEnd().split("\n")
		.map((line) => JSON.parse(line) as VsixRow)
		.filter((row) => row.platform === PLATFORM && row.claude_size !== null && !charted.has(row.version))
		.filter((row) => Date.parse(row.release_date) >= first_ms && Date.parse(row.release_date) <= last_ms)
		.toSorted((a, b) => Date.parse(a.release_date) - Date.parse(b.release_date))
		.map((row) => row.version);
}

async function main(): Promise<void> {
	await configure({
		sinks:   { console: getConsoleSink() },
		loggers: [
			{ category: "chart",             sinks: ["console"], lowestLevel: "info" },
			{ category: ["logtape", "meta"], sinks: ["console"], lowestLevel: "warning" },
		],
	});
	const jsonl = await readFile(INPUT_JSONL, "utf8");
	const rows  = jsonl.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as RunRow);
	// A run with a failed tool call did less than the script.
	const clean = rows.filter((row) => row.tool_errors === 0);
	if (clean.length < rows.length) {
		log.warn(`leaving out ${rows.length - clean.length} runs with tool errors`);
	}
	const data      = build_chart_data(clean);
	const uncharted = await uncharted_versions(data);
	const page = await render_chart_page({
		title:         "Is a bigger claude slower?",
		subtitle_html: `Each linux-x64 binary runs the same scripted coding session (9 turns of shell commands, file reads, edits, writes, three subagents, and long streamed Markdown answers) against a local stand-in for the API, so that the numbers measure the binary rather than the API. The stand-in replies at once; in TUI sessions, it pauses 2 ms between the streamed pieces of a reply, so that the TUI draws the reply as it arrives. Lines are medians, indexed to the first version measured. <label>Sessions: <select id="variant"></select></label>`,
		footer_html:   `Generated by src/build_speed_chart.ts from data/speed_runs.jsonl, written by src/measure_speed.ts; all runs of one kind come from one host. Instructions (user-space, in billions) and CPU time are counted by <code>perf stat</code> over the binary and every process it starts (shells, git, ripgrep), through its exit; memory is the binary's own peak resident set once the last turn is done. Startup ends at the first scripted request. TUI sessions have no wall times here: a TUI's startup lasts as long as whatever animation the version plays (a 3 s one in 2.1.78\u20132.1.92, a logo from 2.1.246 on), and most of a TUI session's wall time is the harness waiting for the output to go quiet.${uncharted.length === 0 ? "" : ` Released in this span but not charted, for lack of runs: ${uncharted.join(", ")} (measure_speed.ts skips binaries that crash at startup on the benchmark host).`}`,
		notes_html:    `<h2>Where the size jumped</h2>
<p class="subtitle" id="steps-intro"></p>
<div class="table-view"><div class="table-scroll"><table id="steps"></table></div></div>`,
		table_summary: "Data table (medians)",
		data,
		client_js:     CLIENT_JS,
		table_js:      TABLE_JS,
	});
	await writeFile(OUTPUT_HTML, page);
	log.info(`wrote ${OUTPUT_HTML}: ${data.versions.length} versions x ${data.variants.length} variants`);
}

await main();
