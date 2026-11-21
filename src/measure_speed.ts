// Benchmarks each linux-x64 `claude` binary, as shipped, on the same
// scripted coding session (see speed_script.ts), against a local stand-in
// for the Anthropic API that plays the model and answers instantly. The
// binary runs headless with stream-json input and output, as the VS Code
// extension runs it, or with --tui, interactively in a pseudo-terminal
// with each prompt typed in; with --cold, the binary is first evicted from
// the page cache. Each session runs under `perf stat`, which counts CPU
// time and instructions for the binary and every process it starts. One
// row per session is appended to data/speed_runs.jsonl; sessions already
// there are not run again.
//
// Sessions run one at a time by default: running several at once inflates
// their CPU times (16 at once on 16 cores doubled them), though not their
// instruction counts.
//
// Run this through `pnpm run speed`, which puts it in private network, PID,
// and mount namespaces: the binary can reach nothing but the stand-in; as
// PID 1, this process takes every session still running down with it; and
// the binaries' loader path can be provided without changing the system.

import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFile, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { availableParallelism, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { configure, getConsoleSink, getLogger } from "@logtape/logtape";
import { A } from "ayy";
import { API_KEY, enter_sandbox, seed_config, start_mock_api, TuiSession } from "./claude_harness.ts";
import type { VsixRow } from "./claude_harness.ts";
import { ScriptedModel, write_project } from "./speed_script.ts";
import type { MessagesBody } from "./speed_script.ts";

const INPUT_JSONL  = "data/vsix_sizes.jsonl";
const OUTPUT_JSONL = "data/speed_runs.jsonl";
const VSIX_DIR     = "vsix";
const PLATFORM     = "linux-x64";
const BINARY_ENTRY = "extension/resources/native-binary/claude";
/** Extracted binaries, kept between runs of this script. */
const BINARY_CACHE = join(tmpdir(), "claude-speed-bin");
/** How long `claude --version` may take before a binary counts as broken. */
const PREFLIGHT_TIMEOUT_MS = 10_000;
/** Where each session's home and project go: in memory, so that disk
 * latency does not add noise to the timings. */
const SESSION_ROOT = "/dev/shm";

/** What perf counts, for the binary and all its descendants. */
const PERF_EVENTS = ["task-clock", "instructions:u", "cycles:u", "page-faults", "major-faults"];
const SESSION_TIMEOUT_MS = 180_000;
const EXIT_TIMEOUT_MS    = 20_000;
/** Terminal size of TUI sessions. */
const TUI_SIZE = { cols: 120, rows: 40 };
/** The TUI counts as ready for the first prompt once its output has been
 * quiet this long, and as done drawing a turn after this. */
const READY_QUIET_MS   = 1000;
const TURN_QUIET_MS    = 500;
const READY_TIMEOUT_MS = 30_000;
/** How long a typed prompt may take to produce its turn's first request. */
const SUBMIT_WAIT_MS  = 10_000;
const SUBMIT_ATTEMPTS = 3;
/** If set, every Messages request of every session, and the stdout of
 * headless sessions, are saved in this directory. */
const DUMP_DIR = process.env["SPEED_DUMP"];

/** How a session is driven. */
type Mode = "headless" | "tui";

const log = getLogger(["speed"]);
const exec_file = promisify(execFile);

/** Measurements of one session; times in ms, sizes in bytes. */
interface RunRow {
	version: string;
	release_date: string;
	/** Size of the binary as shipped. */
	file_size: number;
	/** Repetition number, from 0. */
	rep: number;
	/** Machine the session ran on; timings are comparable only within one. */
	host: string;
	/** Sessions running at the same time, including this one. */
	jobs: number;
	/** Headless with stream-json, or the interactive TUI. */
	mode: Mode;
	/** Whether the binary was evicted from the page cache before the session. */
	cold: boolean;
	/** From spawn until the first scripted Messages request arrives
	 * (headless), or until the TUI is drawn and idle (tui). */
	startup_ms: number;
	/** CPU time of the binary's own process (all threads, no descendants)
	 * by then, at clock-tick resolution. */
	startup_cpu_ms: number;
	/** Per user turn: from sending the prompt until the result arrives
	 * (headless), or until the TUI has drawn the turn's last step (tui). */
	turns_ms: number[];
	/** From spawn until every turn is done and every step of the script
	 * (including those of subagents run in the background) is answered. */
	session_ms: number;
	/** From closing stdin (headless) or the first Ctrl-C (tui) until the
	 * binary exits. */
	exit_ms: number;
	/** perf's task-clock: CPU time of the binary and its descendants. */
	cpu_ms: number;
	/** User-space instructions retired by the binary and its descendants. */
	instructions: number;
	cycles: number;
	page_faults: number;
	major_faults: number;
	/** Resident memory of the binary at the end of startup. */
	startup_rss: number;
	/** Peak resident memory of the binary (VmHWM) once all turns are done. */
	peak_rss: number;
	/** Anonymous and file-backed resident memory once all turns are done. */
	end_rss_anon: number;
	end_rss_file: number;
	/** Messages requests answered with a step of the script. */
	scripted_requests: number;
	/** Messages requests answered with a ToolSearch call that loads a step's tools. */
	tool_searches: number;
	/** Other Messages requests (titles, topics, warmups), answered "ok". */
	side_requests: number;
	/** Tool results that the binary flagged as errors. */
	tool_errors: number;
}

/**
 * Make the binaries' ELF interpreter, /lib64/ld-linux-x86-64.so.2, exist
 * in this process's mount namespace, as a link to the loader this node
 * uses. The binaries then run as shipped, where the path does not exist
 * (e.g. NixOS), without patching them.
 */
async function link_loader(): Promise<void> {
	const { stdout } = await exec_file("patchelf", ["--print-interpreter", process.execPath]);
	A((await stat("/lib64").catch(() => undefined))?.isDirectory() === true, "/lib64 is not a directory to mount over");
	await exec_file("mount", ["-t", "tmpfs", "-o", "size=1m", "tmpfs", "/lib64"]);
	await exec_file("ln", ["-s", stdout.trim(), "/lib64/ld-linux-x86-64.so.2"]);
}

/**
 * Extract a version's claude binary into BINARY_CACHE, unless it is there
 * already.
 * @param row the version's linux-x64 package
 * @returns path of the binary
 */
async function cached_binary(row: VsixRow): Promise<string> {
	const path = join(BINARY_CACHE, `claude-${row.version}`);
	if ((await stat(path).catch(() => undefined))?.size === row.claude_size) {
		return path;
	}
	const file = await open(`${path}.tmp`, "w", 0o755);
	try {
		const unzip = spawn("unzip", ["-p", join(VSIX_DIR, row.vsix_file), BINARY_ENTRY], { stdio: ["ignore", file.fd, "inherit"] });
		const [code] = await once(unzip, "exit") as [number | null];
		A.eq(code, 0, () => `unzip of ${row.vsix_file} failed`);
	} finally {
		await file.close();
	}
	A.eq((await stat(`${path}.tmp`)).size, row.claude_size, () => `${row.vsix_file}: extracted size differs from ${INPUT_JSONL}`);
	await rename(`${path}.tmp`, path);
	return path;
}

/**
 * @param pid a process
 * @returns its memory figures from /proc/PID/status, in bytes
 */
async function memory_of(pid: number): Promise<{ VmHWM: number, VmRSS: number, RssAnon: number, RssFile: number }> {
	const status = await readFile(`/proc/${pid}/status`, "utf8");
	const field  = (name: string) => {
		const kb = status.match(new RegExp(`^${name}:\\s+(\\d+) kB$`, "m"))?.[1];
		A(kb !== undefined, () => `/proc/${pid}/status has no ${name}`);
		return Number(kb) * 1024;
	};
	return { VmHWM: field("VmHWM"), VmRSS: field("VmRSS"), RssAnon: field("RssAnon"), RssFile: field("RssFile") };
}

/**
 * @param pid a process
 * @param ticks_per_s the kernel's USER_HZ
 * @returns user and system CPU time of all its threads so far, from /proc/PID/stat
 */
async function cpu_ms_of(pid: number, ticks_per_s: number): Promise<number> {
	const stat_line = await readFile(`/proc/${pid}/stat`, "utf8");
	// Fields after the parenthesized command name, from field 3 (state) on.
	const fields = stat_line.slice(stat_line.lastIndexOf(")") + 2).split(" ");
	return (Number(fields[11]) + Number(fields[12])) * 1000 / ticks_per_s;
}

/**
 * Drop a file's pages from the page cache, so that the next run reads it
 * from disk.
 * @param path the file
 */
async function evict_from_cache(path: string): Promise<void> {
	await exec_file("dd", [`if=${path}`, "iflag=nocache", "count=0", "status=none"]);
	const { stdout } = await exec_file("fincore", ["--bytes", "--noheadings", "--output", "RES", path]);
	A.eq(stdout.trim(), "0", () => `${path} is still in the page cache after eviction`);
}

/**
 * @param path output of `perf stat -x,`
 * @returns counter values by event name
 */
async function read_perf(path: string): Promise<Map<string, number>> {
	const counters = new Map<string, number>();
	for (const line of (await readFile(path, "utf8")).split("\n")) {
		const [value, , event] = line.split(",");
		if (event !== undefined && PERF_EVENTS.includes(event)) {
			A(/^[\d.]+$/.test(value!), () => `perf counted no ${event}: ${line}`);
			counters.set(event, Number(value));
		}
	}
	A.eq(counters.size, PERF_EVENTS.length, () => `perf output lacks some of ${PERF_EVENTS.join(", ")}`);
	return counters;
}

/**
 * @param promise what to wait for
 * @param ms how long to wait
 * @param what names the awaited thing in the timeout error
 * @returns the promise's value; rejects if it takes longer than ms
 */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * @param pid a process
 * @returns the PID of its only child, once it has one
 */
async function only_child(pid: number): Promise<number> {
	for (let attempt = 0; attempt < 200; attempt++) {
		const children = (await readFile(`/proc/${pid}/task/${pid}/children`, "utf8")).trim();
		if (children !== "") {
			A(!children.includes(" "), () => `process ${pid} has several children: ${children}`);
			return Number(children);
		}
		await sleep(5);
	}
	throw new Error(`process ${pid} started no child`);
}

/** CPU time and resident memory of the claude process. */
interface Usage {
	cpu_ms: number;
	rss: number;
}

/** Drives a running binary through the script's turns. */
interface Driver {
	/** PID of the claude process itself, not of perf or script(1). */
	readonly claude_pid: number;
	/** @returns the performance.now() time at which the binary was ready for the first prompt */
	ready(): Promise<number>;
	/**
	 * Run one turn of the script.
	 * @param index which turn
	 * @returns the turn's duration in ms
	 */
	run_turn(index: number): Promise<number>;
	/** End the session and wait for the binary to exit. */
	close(): Promise<void>;
}

/**
 * The binary run headless, as the VS Code extension runs it: prompts go in
 * and results come out as stream-json.
 */
class HeadlessDriver implements Driver {
	static readonly ARGS = ["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", "bypassPermissions", "--model", "sonnet"];
	readonly claude_pid: number;
	readonly #child: ChildProcess;
	readonly #exited: Promise<unknown>;
	readonly #model: ScriptedModel;
	readonly #label: string;
	#stderr = "";
	/** The turn waiting for its result, if any. */
	#pending: PromiseWithResolvers<void> | undefined;

	/**
	 * @param child perf, running the binary
	 * @param claude_pid PID of the binary
	 * @param model the model answering the session
	 * @param label for messages
	 */
	private constructor(child: ChildProcess, claude_pid: number, model: ScriptedModel, label: string) {
		this.#child     = child;
		this.#exited    = once(child, "exit");
		this.claude_pid = claude_pid;
		this.#model     = model;
		this.#label     = label;
		child.stderr!.on("data", (chunk: Buffer) => {
			this.#stderr = (this.#stderr + chunk.toString("utf8")).slice(-4000);
		});
		let buffered = "";
		child.stdout!.on("data", (chunk: Buffer) => {
			buffered += chunk.toString("utf8");
			for (let newline = buffered.indexOf("\n"); newline !== -1; newline = buffered.indexOf("\n")) {
				this.#on_line(buffered.slice(0, newline));
				buffered = buffered.slice(newline + 1);
			}
		});
		void this.#exited.then(() => this.#pending?.reject(new Error(`exited during a turn:\n${this.#stderr}`)));
	}

	/**
	 * @param perf_argv perf stat and its options, up to and including "--"
	 * @param binary_path the claude executable
	 * @param cwd working directory
	 * @param env complete environment
	 * @param model the model answering the session
	 * @param label for messages
	 */
	static async start(perf_argv: string[], binary_path: string, cwd: string, env: Record<string, string>, model: ScriptedModel, label: string): Promise<HeadlessDriver> {
		const child = spawn(perf_argv[0]!, [...perf_argv.slice(1), binary_path, ...HeadlessDriver.ARGS], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
		return new HeadlessDriver(child, await only_child(child.pid!), model, label);
	}

	async ready(): Promise<number> {
		return performance.now();
	}

	async run_turn(index: number): Promise<number> {
		A.eq(this.#pending, undefined, "a turn is already running");
		this.#pending = Promise.withResolvers<void>();
		const sent_at = performance.now();
		this.#child.stdin!.write(`${JSON.stringify({ type: "user", message: { role: "user", content: this.#model.turns[index]!.prompt } })}\n`);
		await this.#pending.promise;
		return performance.now() - sent_at;
	}

	async close(): Promise<void> {
		this.#child.stdin!.end();
		if (await within(this.#exited, EXIT_TIMEOUT_MS, "exit").then(() => true, () => false)) {
			return;
		}
		log.warn(`${this.#label}: no exit ${EXIT_TIMEOUT_MS} ms after stdin closed; terminating`);
		process.kill(this.claude_pid, "SIGTERM");
		await this.#exited;
	}

	/** @param line one stream-json message from the binary */
	#on_line(line: string): void {
		if (DUMP_DIR !== undefined) {
			void appendFile(join(DUMP_DIR, "stdout.jsonl"), `${line}\n`);
		}
		let message: { type: string, subtype?: string, is_error?: boolean, origin?: { kind: string } };
		try {
			message = JSON.parse(line) as typeof message;
		} catch {
			log.warn("{label}: stdout line is not JSON: {line}", () => ({ label: this.#label, line: line.slice(0, 1000) }));
			return;
		}
		if (message.type !== "result") {
			return;
		}
		const pending = this.#pending;
		this.#pending = undefined;
		if (pending === undefined && message.origin?.kind === "task-notification") {
			// The model's answer to a background subagent finishing.
			log.debug("{label}: result for a task notification", { label: this.#label });
		} else if (pending === undefined) {
			log.warn("{label}: result outside a turn: {line}", () => ({ label: this.#label, line: line.slice(0, 1000) }));
		} else if (message.subtype !== "success" || message.is_error === true) {
			pending.reject(new Error(`turn failed: ${line.slice(0, 500)}`));
		} else {
			pending.resolve();
		}
	}
}

/**
 * The binary run interactively in a pseudo-terminal, with each prompt typed
 * in; a turn lasts until the model has sent the turn's last step and the
 * TUI has finished drawing it.
 */
class TuiDriver implements Driver {
	static readonly ARGS = ["--dangerously-skip-permissions", "--model", "sonnet"];
	readonly claude_pid: number;
	readonly #session: TuiSession;
	readonly #model: ScriptedModel;
	readonly #label: string;

	/**
	 * @param session the running TUI
	 * @param claude_pid PID of the binary
	 * @param model the model answering the session
	 * @param label for messages
	 */
	private constructor(session: TuiSession, claude_pid: number, model: ScriptedModel, label: string) {
		this.#session   = session;
		this.claude_pid = claude_pid;
		this.#model     = model;
		this.#label     = label;
	}

	/**
	 * @param perf_argv perf stat and its options, up to and including "--"
	 * @param binary_path the claude executable
	 * @param cwd working directory
	 * @param env complete environment, without TERM
	 * @param model the model answering the session
	 * @param label for messages
	 */
	static async start(perf_argv: string[], binary_path: string, cwd: string, env: Record<string, string>, model: ScriptedModel, label: string): Promise<TuiDriver> {
		const session = new TuiSession([...perf_argv, binary_path, ...TuiDriver.ARGS], cwd, { ...env, TERM: "xterm-256color" }, log, TUI_SIZE);
		// script(1) runs a shell that execs perf, which runs the binary.
		const perf_pid = await only_child(session.pid);
		return new TuiDriver(session, await only_child(perf_pid), model, label);
	}

	async ready(): Promise<number> {
		return await this.#session.wait_until_quiet(READY_QUIET_MS, READY_TIMEOUT_MS);
	}

	async run_turn(index: number): Promise<number> {
		// A dialog shown at startup (e.g. 2.1.42's "Welcome to Opus 4.6" effort
		// choice) takes the keys, and Enter picks its default; the prompt box
		// is empty afterwards, so submit again.
		for (let attempt = 1; attempt <= SUBMIT_ATTEMPTS; attempt++) {
			const sent_at = performance.now();
			this.#session.type(this.#model.turns[index]!.prompt);
			await sleep(100);
			this.#session.type("\r");
			if (await this.#session.wait_for(this.#model.turn_started[index]!.promise, SUBMIT_WAIT_MS) !== undefined) {
				const ended_at = await this.#session.wait_for(this.#model.turn_ended[index]!.promise, SESSION_TIMEOUT_MS);
				A(ended_at !== undefined, () => `${this.#label}: turn ${index} did not end:\n${this.#session.tail()}`);
				return await this.#session.wait_until_quiet(TURN_QUIET_MS, READY_TIMEOUT_MS, ended_at) - sent_at;
			}
			log.warn(`${this.#label}: turn ${index} did not start after submit ${attempt}; submitting again:\n${this.#session.tail()}`);
			await this.#session.wait_until_quiet(READY_QUIET_MS, READY_TIMEOUT_MS);
		}
		throw new Error(`turn ${index} did not start after ${SUBMIT_ATTEMPTS} submits:\n${this.#session.tail()}`);
	}

	async close(): Promise<void> {
		await this.#session.close(EXIT_TIMEOUT_MS);
	}
}

/**
 * Run the scripted session once with one binary, in a fresh home and
 * project, and measure it.
 * @param binary_path runnable claude executable
 * @param label version and repetition, for messages
 * @param mode how to drive the binary
 * @param cold whether to evict the binary from the page cache first
 * @param ticks_per_s the kernel's USER_HZ
 * @returns the measurements, without the identifying fields
 */
async function run_session(binary_path: string, label: string, mode: Mode, cold: boolean, ticks_per_s: number): Promise<Omit<RunRow, "version" | "release_date" | "file_size" | "rep" | "host" | "jobs">> {
	const dir  = await mkdtemp(join(SESSION_ROOT, "claude-speed-"));
	const home = join(dir, "home");
	const cwd  = join(dir, "cwd");
	await mkdir(home);
	await mkdir(cwd);
	await write_project(cwd);
	await writeFile(join(home, ".claude.json"), JSON.stringify(seed_config(cwd, true)));

	const model   = new ScriptedModel(cwd, (message) => log.warn(`${label}: tool error ${message}`));
	// Rejected when the model cannot answer a request, which fails the session.
	const failure = Promise.withResolvers<never>();
	const { server, base_url } = await start_mock_api((raw, body) => {
		let answer: ReturnType<ScriptedModel["respond"]> | undefined;
		try {
			answer = model.respond(body as MessagesBody);
			return answer.events;
		} catch (error) {
			failure.reject(error);
			throw error;
		} finally {
			if (DUMP_DIR !== undefined) {
				const at = answer === undefined ? "unanswerable" : answer.position === undefined ? "side" : `${answer.position.kind}${answer.position.index}_${answer.position.step}`;
				void writeFile(join(DUMP_DIR, `${performance.now().toFixed(1)}-${at}.json`), raw);
			}
		}
	}, log);
	const perf_out  = join(dir, "perf.csv");
	const perf_argv = ["perf", "stat", "-x,", "-o", perf_out, "-e", PERF_EVENTS.join(","), "--"];
	const env = {
		PATH:                                     process.env["PATH"] ?? "/usr/bin:/bin",
		HOME:                                     home,
		SHELL:                                    (await exec_file("sh", ["-c", "command -v bash"])).stdout.trim(),
		ANTHROPIC_BASE_URL:                       base_url,
		ANTHROPIC_API_KEY:                        API_KEY,
		DISABLE_AUTOUPDATER:                      "1",
		// Without a network, telemetry setup stalls some versions' startup.
		DISABLE_TELEMETRY:                        "1",
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
	};
	if (cold) {
		await evict_from_cache(binary_path);
	}
	const spawned_at = performance.now();
	let driver: Driver | undefined;
	try {
		driver = await (mode === "headless" ? HeadlessDriver : TuiDriver).start(perf_argv, binary_path, cwd, env, model, label);
		const pid   = driver.claude_pid;
		const usage = async (): Promise<Usage> => ({ cpu_ms: await cpu_ms_of(pid, ticks_per_s), rss: (await memory_of(pid)).VmRSS });
		const turns_ms: number[] = [];
		const run_turns = async () => {
			const ready_at = await driver!.ready();
			// Headless, the binary does its startup work once the first prompt is in.
			const startup = (mode === "headless" ? model.turn_started[0]!.promise : Promise.resolve(ready_at))
				.then(async (at) => ({ ms: at - spawned_at, ...await usage() }));
			for (let index = 0; index < model.turns.length; index++) {
				turns_ms.push(await driver!.run_turn(index));
			}
			await model.all_answered.promise;
			return await startup;
		};
		const startup    = await within(Promise.race([run_turns(), failure.promise]), SESSION_TIMEOUT_MS, "session");
		const session_ms = performance.now() - spawned_at;
		const memory     = await memory_of(pid);

		const closed_at = performance.now();
		await driver.close();
		const exit_ms  = performance.now() - closed_at;
		const counters = await read_perf(perf_out);
		return {
			mode,
			cold,
			startup_ms:        startup.ms,
			startup_cpu_ms:    startup.cpu_ms,
			turns_ms,
			session_ms,
			exit_ms,
			cpu_ms:            counters.get("task-clock")!,
			instructions:      counters.get("instructions:u")!,
			cycles:            counters.get("cycles:u")!,
			page_faults:       counters.get("page-faults")!,
			major_faults:      counters.get("major-faults")!,
			startup_rss:       startup.rss,
			peak_rss:          memory.VmHWM,
			end_rss_anon:      memory.RssAnon,
			end_rss_file:      memory.RssFile,
			scripted_requests: model.stats.scripted,
			tool_searches:     model.stats.tool_searches,
			side_requests:     model.stats.side,
			tool_errors:       model.stats.tool_errors,
		};
	} finally {
		// After a failure, take down whatever is left of the session.
		if (driver !== undefined && await stat(`/proc/${driver.claude_pid}`).then(() => true, () => false)) {
			process.kill(driver.claude_pid, "SIGKILL");
		}
		server.closeAllConnections();
		server.close();
		await rm(dir, { recursive: true, force: true });
	}
}

/**
 * Run a task for each item, a given number at a time. After a failure, the
 * other workers finish their current item but start no more.
 * @param items the inputs, taken in order
 * @param workers how many tasks to run at a time
 * @param task what to do with each item
 */
async function for_each_pooled<T>(items: T[], workers: number, task: (item: T) => Promise<void>): Promise<void> {
	let next   = 0;
	let failed = false;
	const worker = async () => {
		while (!failed && next < items.length) {
			const item = items[next++]!;
			try {
				await task(item);
			} catch (error) {
				failed = true;
				throw error;
			}
		}
	};
	const outcomes = await Promise.allSettled(Array.from({ length: workers }, worker));
	for (const outcome of outcomes) {
		if (outcome.status === "rejected") {
			throw outcome.reason;
		}
	}
}

/** @returns the items in random order */
function shuffled<T>(items: T[]): T[] {
	const out = [...items];
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[out[i], out[j]] = [out[j]!, out[i]!];
	}
	return out;
}

async function main(): Promise<void> {
	await configure({
		sinks:   { console: getConsoleSink() },
		loggers: [
			{ category: "speed",             sinks: ["console"], lowestLevel: "info" },
			{ category: ["logtape", "meta"], sinks: ["console"], lowestLevel: "warning" },
		],
	});
	const { values } = parseArgs({
		options: {
			reps:     { type: "string", default: "3" },
			jobs:     { type: "string", default: "1" },
			versions: { type: "string" },
			out:      { type: "string", default: OUTPUT_JSONL },
			cold:     { type: "boolean", default: false },
			tui:      { type: "boolean", default: false },
		},
	});
	const reps = Number(values.reps);
	const jobs = Number(values.jobs);
	A(Number.isInteger(reps) && reps >= 1, () => `--reps must be a positive integer, not ${values.reps}`);
	A(Number.isInteger(jobs) && jobs >= 1, () => `--jobs must be a positive integer, not ${values.jobs}`);
	const mode: Mode = values.tui ? "tui" : "headless";
	await enter_sandbox("speed");

	const only = values.versions === undefined ? undefined : new Set(values.versions.split(","));
	const rows = (await readFile(INPUT_JSONL, "utf8")).trimEnd().split("\n")
		.map((line) => JSON.parse(line) as VsixRow)
		.filter((row) => row.platform === PLATFORM && row.claude_size !== null && (only?.has(row.version) ?? true));
	A.gt(rows.length, 0, () => `no ${PLATFORM} rows with a claude binary in ${INPUT_JSONL} match`);

	// A finished session is final; run more with a higher --reps.
	const done = new Set(
		(await readFile(values.out, "utf8").catch(() => "")).split("\n").filter((line) => line !== "")
			.map((line) => JSON.parse(line) as RunRow).map((run) => `${run.version} ${run.rep} ${run.mode} ${run.cold}`),
	);
	// Repetitions run in rounds, each over every version in a random order,
	// so that drifts in machine load do not line up with versions.
	const pending = Array.from({ length: reps }, (_, rep) => shuffled(rows.filter((row) => !done.has(`${row.version} ${rep} ${mode} ${values.cold}`))).map((row) => ({ row, rep }))).flat();
	log.info(`running ${pending.length} ${values.cold ? "cold" : "warm"} ${mode} sessions over ${rows.length} versions, ${jobs} at a time`);

	// Extracting first keeps the writes of new binaries out of the sessions.
	await link_loader();
	await mkdir(BINARY_CACHE, { recursive: true });
	const binaries = new Map<string, string>();
	await for_each_pooled([...new Set(pending.map(({ row }) => row))], availableParallelism(), async (row) => {
		const binary = await cached_binary(row);
		// Some versions cannot start here at all (2.1.243 segfaults with glibc 2.44).
		try {
			await exec_file(binary, ["--version"], { timeout: PREFLIGHT_TIMEOUT_MS, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: SESSION_ROOT } });
			binaries.set(row.version, binary);
		} catch (error) {
			log.warn(`skipping ${row.version}: \`claude --version\` failed: ${String(error)}`);
		}
	});
	await exec_file("sync");
	const runnable = pending.filter(({ row }) => binaries.has(row.version));

	const ticks_per_s = Number((await exec_file("getconf", ["CLK_TCK"])).stdout);
	A.gt(ticks_per_s, 0, "getconf CLK_TCK gave no tick rate");
	let finished = 0;
	await for_each_pooled(runnable, jobs, async ({ row, rep }) => {
		const label = `${row.version} rep ${rep}`;
		try {
			const session = await run_session(binaries.get(row.version)!, label, mode, values.cold, ticks_per_s);
			const run: RunRow = { version: row.version, release_date: row.release_date, file_size: row.claude_size!, rep, host: hostname(), jobs, ...session };
			await appendFile(values.out, `${JSON.stringify(run)}\n`);
		} catch (error) {
			throw new Error(`${label} failed`, { cause: error });
		}
		finished++;
		if (finished % 10 === 0) {
			log.info(`[${finished}/${runnable.length}] sessions done`);
		}
	});
	log.info(`appended ${finished} sessions to ${values.out}`);
}

await main();
