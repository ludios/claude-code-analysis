// Benchmarks each linux-x64 `claude` binary, as shipped, on the same
// scripted coding session (see speed_script.ts), against a local stand-in
// for the Anthropic API that plays the model and answers without delay.
// The binary runs headless, speaking the stream-json protocol that the VS
// Code extension uses, or with --tui, interactively in a pseudo-terminal
// with each prompt typed in. It runs with `--model sonnet`, each version's
// own Sonnet. Before a session, the whole binary is read into the page
// cache, or with --cold, evicted from it. Each session runs under `perf
// stat`, which counts CPU time and instructions for the binary and every
// process it starts. One row per session is appended to
// data/speed_runs.jsonl; sessions already there (from the same host and
// --jobs) are not run again.
//
// Needs the .vsix files that `pnpm run download` fetches, and room for the
// extracted binaries (~70 GB for all versions) in ~/.cache.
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
import { appendFile, mkdir, mkdtemp, open, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { availableParallelism, homedir, hostname } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { configure, getConsoleSink, getLogger } from "@logtape/logtape";
import { A } from "ayy";
import { API_KEY, enter_sandbox, for_each_pooled, seed_config, start_mock_api, TuiSession } from "./claude_harness.ts";
import type { VsixRow } from "./claude_harness.ts";
import { ScriptedModel, write_project } from "./speed_script.ts";
import type { MessagesBody } from "./speed_script.ts";

const INPUT_JSONL  = "data/vsix_sizes.jsonl";
const OUTPUT_JSONL = "data/speed_runs.jsonl";
const VSIX_DIR     = "vsix";
const PLATFORM     = "linux-x64";
const BINARY_ENTRY = "extension/resources/native-binary/claude";
/** Extracted binaries, kept between runs of this script; must be on a disk,
 * not a tmpfs, for --cold to work. */
const BINARY_CACHE = join(homedir(), ".cache", "claude-speed-bin");
/** How long `claude --version` may take before a binary counts as broken. */
const PREFLIGHT_TIMEOUT_MS = 10_000;
/** Where each session's home and project go: in memory, so that disk
 * latency does not add noise to the timings. */
const SESSION_ROOT = "/dev/shm";

/** What perf counts, for the binary and all its descendants. */
const PERF_EVENTS = ["task-clock", "instructions:u", "cycles:u", "page-faults", "major-faults"];
const SESSION_TIMEOUT_MS = 180_000;
/** How many times a session may be tried before the run fails. */
const SESSION_ATTEMPTS   = 3;
const EXIT_TIMEOUT_MS    = 20_000;
/** How long the binary's process may take to appear after spawning perf. */
const FIND_TIMEOUT_MS    = 10_000;
/** Terminal size of TUI sessions. */
const TUI_SIZE = { cols: 120, rows: 40 };
/** The TUI counts as ready for the first prompt once its output has been
 * quiet this long, and as done drawing a turn after this. */
const READY_QUIET_MS   = 1000;
const TURN_QUIET_MS    = 500;
/** After quiet output, the binary must use at most this share of one CPU
 * over this window to count as done drawing a turn. */
const IDLE_WINDOW_MS   = 300;
const IDLE_CPU_SHARE   = 0.1;
const READY_TIMEOUT_MS = 30_000;
/** Pause after each streamed content delta in TUI sessions, so that the TUI
 * draws the answers as they stream in, as from the real API (only faster),
 * rather than all at once. */
const TUI_PACE_MS      = 2;
/** How long a typed prompt may take to produce its turn's first request. */
const SUBMIT_WAIT_MS  = 10_000;
const SUBMIT_ATTEMPTS = 3;
/** If set, the Messages requests of each session, and the stdout of
 * headless sessions, are saved in a subdirectory of this directory per
 * session. */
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
	/** Sessions allowed to run at the same time (--jobs). */
	jobs: number;
	/** Headless with stream-json, or the interactive TUI. */
	mode: Mode;
	/** Whether the binary was evicted from the page cache before the session. */
	cold: boolean;
	/** From spawn until the first scripted Messages request arrives
	 * (headless), or until the TUI's last output before it stayed quiet for
	 * READY_QUIET_MS (tui). */
	startup_ms: number;
	/** CPU time of the binary's own process (all threads, no descendants)
	 * at clock-tick resolution, sampled just after the first scripted
	 * request arrives (headless) or once the TUI has been quiet for
	 * READY_QUIET_MS (tui). */
	startup_cpu_ms: number;
	/** Per user turn: from sending the prompt until its result arrives
	 * (headless), or from Enter until the TUI's last output after the turn's
	 * last step was sent (tui). */
	turns_ms: number[];
	/** From spawn until every turn is done and every step of the script
	 * (including those of subagents run in the background) is answered;
	 * for tui, this includes the waits for quiet and the typing. */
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
	/** Resident memory of the binary's own process when startup_cpu_ms is sampled. */
	startup_rss: number;
	/** Peak resident memory of the binary's own process (VmHWM, not counting
	 * the processes it starts), read once all turns are done. */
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
 * Make sure that the binaries' ELF interpreter, /lib64/ld-linux-x86-64.so.2,
 * exists. Where it does not (e.g. NixOS), it is made to exist in this
 * process's mount namespace, as a link to the loader this node uses; the
 * binaries then run as shipped, without patching them.
 */
async function link_loader(): Promise<void> {
	if (await stat("/lib64/ld-linux-x86-64.so.2").then(() => true, () => false)) {
		return;
	}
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
 * Read a whole file into the page cache, so that the next run finds all of
 * it in memory.
 * @param path the file
 */
async function load_into_cache(path: string): Promise<void> {
	await exec_file("dd", [`if=${path}`, "of=/dev/null", "bs=16M", "status=none"]);
	const { stdout } = await exec_file("fincore", ["--bytes", "--noheadings", "--output", "RES", path]);
	A.gte(Number(stdout.trim()), (await stat(path)).size, () => `${path} is not wholly in the page cache after reading it`);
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
 * Send a signal to a process unless it has already exited.
 * @param pid the process
 * @param signal e.g. "SIGKILL"
 */
function kill_if_running(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
			throw error;
		}
	}
}

/**
 * Find the process that runs an executable among a process's descendants,
 * waiting for it to appear.
 * @param root_pid where to start looking
 * @param exe_path the executable, as an absolute path without symlinks
 * @returns its PID
 */
async function find_process(root_pid: number, exe_path: string): Promise<number> {
	const deadline = performance.now() + FIND_TIMEOUT_MS;
	while (performance.now() < deadline) {
		const queue = [root_pid];
		for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
			if (await readlink(`/proc/${pid}/exe`).catch(() => "") === exe_path) {
				return pid;
			}
			const children = await readFile(`/proc/${pid}/task/${pid}/children`, "utf8").catch(() => "");
			queue.push(...children.split(" ").filter((child) => child.trim() !== "").map(Number));
		}
		await sleep(5);
	}
	throw new Error(`no process under ${root_pid} ran ${exe_path} within ${FIND_TIMEOUT_MS} ms`);
}

/** CPU time and resident memory of the claude process. */
interface Usage {
	cpu_ms: number;
	rss: number;
}

/** What a driver needs to launch the binary. */
interface Launch {
	/** perf stat and its options, up to and including "--". */
	perf_argv: string[];
	/** The claude executable, as an absolute path without symlinks. */
	binary_path: string;
	cwd: string;
	/** Complete environment of the session. */
	env: Record<string, string>;
	/** Answers the session's Messages requests. */
	model: ScriptedModel;
	/** Version and repetition, for messages. */
	label: string;
	/** Where to save the binary's stdout, if anywhere. */
	dump_dir: string | undefined;
	/** The kernel's USER_HZ, for reading CPU times from /proc. */
	ticks_per_s: number;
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
 * The binary run headless, speaking stream-json on stdin and stdout as it
 * does for the VS Code extension (minus the extension's control messages).
 * A turn ends with the first successful result after the model has sent
 * the turn's last step; earlier results answer something else, such as
 * the notification that a background subagent has finished.
 */
class HeadlessDriver implements Driver {
	static readonly ARGS = ["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--include-partial-messages", "--permission-mode", "bypassPermissions", "--model", "sonnet"];
	readonly claude_pid: number;
	readonly #child: ChildProcess;
	readonly #exited: Promise<unknown>;
	readonly #launch: Launch;
	#has_exited = false;
	#stderr     = "";
	/** The turn waiting for its result, if any. */
	#pending: { index: number, done: PromiseWithResolvers<void> } | undefined;

	/**
	 * @param child perf, running the binary
	 * @param claude_pid PID of the binary
	 * @param launch how the binary was launched
	 */
	private constructor(child: ChildProcess, claude_pid: number, launch: Launch) {
		this.#child     = child;
		this.#exited    = once(child, "exit");
		this.claude_pid = claude_pid;
		this.#launch    = launch;
		child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
			this.#stderr = (this.#stderr + chunk).slice(-4000);
		});
		let buffered = "";
		child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
			buffered += chunk;
			for (let newline = buffered.indexOf("\n"); newline !== -1; newline = buffered.indexOf("\n")) {
				this.#on_line(buffered.slice(0, newline));
				buffered = buffered.slice(newline + 1);
			}
		});
		// A prompt written after the binary exited fails with EPIPE; the exit
		// itself is what gets reported.
		child.stdin!.on("error", () => {});
		void this.#exited.then(() => {
			this.#has_exited = true;
			this.#pending?.done.reject(new Error(`exited during turn ${this.#pending.index}:\n${this.#stderr}`));
		});
	}

	/**
	 * Start the binary under perf.
	 * @param launch how to launch it
	 * @returns the driver, once the binary's process exists
	 */
	static async start(launch: Launch): Promise<HeadlessDriver> {
		const child = spawn(launch.perf_argv[0]!, [...launch.perf_argv.slice(1), launch.binary_path, ...HeadlessDriver.ARGS], { cwd: launch.cwd, env: launch.env, stdio: ["pipe", "pipe", "pipe"] });
		try {
			return new HeadlessDriver(child, await find_process(child.pid!, launch.binary_path), launch);
		} catch (error) {
			child.kill("SIGKILL");
			throw error;
		}
	}

	async ready(): Promise<number> {
		return performance.now();
	}

	async run_turn(index: number): Promise<number> {
		A.eq(this.#pending, undefined, "a turn is already running");
		A(!this.#has_exited, () => `${this.#launch.label}: exited before turn ${index}:\n${this.#stderr}`);
		this.#pending = { index, done: Promise.withResolvers<void>() };
		const sent_at = performance.now();
		this.#child.stdin!.write(`${JSON.stringify({ type: "user", message: { role: "user", content: this.#launch.model.turns[index]!.prompt } })}\n`);
		await this.#pending.done.promise;
		return performance.now() - sent_at;
	}

	async close(): Promise<void> {
		this.#child.stdin!.end();
		for (const signal of ["SIGTERM", "SIGKILL"] as const) {
			if (await within(this.#exited, EXIT_TIMEOUT_MS, "exit").then(() => true, () => false)) {
				return;
			}
			log.warn(`${this.#launch.label}: still running ${EXIT_TIMEOUT_MS} ms after stdin closed; sending ${signal}`);
			kill_if_running(this.claude_pid, signal);
		}
		await this.#exited;
	}

	/** @param line one stream-json message from the binary */
	#on_line(line: string): void {
		if (this.#launch.dump_dir !== undefined) {
			appendFile(join(this.#launch.dump_dir, "stdout.jsonl"), `${line}\n`).catch((error: unknown) => log.warn(`dump: ${String(error)}`));
		}
		let message: { type: string, subtype?: string, is_error?: boolean, origin?: { kind: string } };
		try {
			message = JSON.parse(line) as typeof message;
		} catch {
			log.warn("{label}: stdout line is not JSON: {line}", () => ({ label: this.#launch.label, line: line.slice(0, 1000) }));
			return;
		}
		if (message.type !== "result") {
			return;
		}
		const pending = this.#pending;
		if (message.subtype !== "success" || message.is_error === true) {
			this.#pending = undefined;
			const error = new Error(`${this.#launch.label}: failed result: ${line.slice(0, 500)}`);
			if (pending === undefined) {
				throw error;
			}
			pending.done.reject(error);
			return;
		}
		// A background subagent's report gets a result of its own, which can
		// arrive while the pending turn's last reply is still being read.
		if (message.origin?.kind === "task-notification") {
			return;
		}
		if (pending !== undefined && this.#launch.model.has_ended(pending.index)) {
			this.#pending = undefined;
			pending.done.resolve();
			return;
		}
		log.warn("{label}: result before the end of a turn: {line}", () => ({ label: this.#launch.label, line: line.slice(0, 1000) }));
	}
}

/**
 * The binary run interactively in a pseudo-terminal, with each prompt typed
 * in; a turn lasts from Enter until the model has sent the turn's last step
 * and the TUI's output has then gone quiet.
 */
class TuiDriver implements Driver {
	static readonly ARGS = ["--dangerously-skip-permissions", "--model", "sonnet"];
	readonly claude_pid: number;
	readonly #session: TuiSession;
	readonly #launch: Launch;

	/**
	 * @param session the running TUI
	 * @param claude_pid PID of the binary
	 * @param launch how the binary was launched
	 */
	private constructor(session: TuiSession, claude_pid: number, launch: Launch) {
		this.#session   = session;
		this.claude_pid = claude_pid;
		this.#launch    = launch;
	}

	/**
	 * Start the binary under perf in a pseudo-terminal.
	 * @param launch how to launch it; its env lacks TERM
	 * @returns the driver, once the binary's process exists
	 */
	static async start(launch: Launch): Promise<TuiDriver> {
		const session = new TuiSession([...launch.perf_argv, launch.binary_path, ...TuiDriver.ARGS], launch.cwd, { ...launch.env, TERM: "xterm-256color" }, log, TUI_SIZE);
		try {
			return new TuiDriver(session, await find_process(session.pid, launch.binary_path), launch);
		} catch (error) {
			await session.close(EXIT_TIMEOUT_MS);
			throw error;
		}
	}

	async ready(): Promise<number> {
		return await this.#session.wait_until_quiet(READY_QUIET_MS, READY_TIMEOUT_MS);
	}

	async run_turn(index: number): Promise<number> {
		// A dialog shown at startup (e.g. 2.1.42's "Welcome to Opus 4.6" effort
		// choice) takes the keys, and Enter picks its default; the prompt box
		// is empty afterwards, so submit again.
		for (let attempt = 1; attempt <= SUBMIT_ATTEMPTS; attempt++) {
			this.#session.type(this.#launch.model.turns[index]!.prompt);
			await sleep(100);
			const sent_at = performance.now();
			this.#session.type("\r");
			if (await this.#session.wait_for(this.#launch.model.turn_started[index]!.promise, SUBMIT_WAIT_MS) !== undefined) {
				const ended_at = await this.#session.wait_for(this.#launch.model.turn_ended[index]!.promise, SESSION_TIMEOUT_MS);
				A(ended_at !== undefined, () => `${this.#launch.label}: turn ${index} did not end:\n${this.#session.tail()}`);
				return await this.#settled(ended_at) - sent_at;
			}
			log.warn(`${this.#launch.label}: turn ${index} did not start after submit ${attempt}; submitting again:\n${this.#session.tail()}`);
			await this.#session.wait_until_quiet(READY_QUIET_MS, READY_TIMEOUT_MS);
		}
		throw new Error(`turn ${index} did not start after ${SUBMIT_ATTEMPTS} submits:\n${this.#session.tail()}`);
	}

	async close(): Promise<void> {
		await this.#session.close(EXIT_TIMEOUT_MS);
	}

	/**
	 * Wait until the TUI is done with a turn: its output has been quiet for
	 * TURN_QUIET_MS, and the binary then stays nearly idle for IDLE_WINDOW_MS.
	 * Quiet output alone is not enough, since one redraw by a slow renderer
	 * (2.1.16) can take longer than TURN_QUIET_MS.
	 * @param since_ms a performance.now() time; output before it does not count
	 * @returns the performance.now() time of the last output
	 */
	async #settled(since_ms: number): Promise<number> {
		const deadline = performance.now() + READY_TIMEOUT_MS;
		for (let after = since_ms; ; after = 0) {
			const last_output = await this.#session.wait_until_quiet(TURN_QUIET_MS, READY_TIMEOUT_MS, after);
			const cpu_before  = await cpu_ms_of(this.claude_pid, this.#launch.ticks_per_s);
			await sleep(IDLE_WINDOW_MS);
			const cpu_used = await cpu_ms_of(this.claude_pid, this.#launch.ticks_per_s) - cpu_before;
			if (cpu_used <= IDLE_WINDOW_MS * IDLE_CPU_SHARE && await this.#session.wait_until_quiet(TURN_QUIET_MS, READY_TIMEOUT_MS) === last_output) {
				return last_output;
			}
			A.lt(performance.now(), deadline, () => `${this.#launch.label}: TUI still busy after ${READY_TIMEOUT_MS} ms:\n${this.#session.tail()}`);
		}
	}
}

/**
 * Run the scripted session once with one binary, in a fresh home and
 * project, and measure it.
 * @param binary_path claude executable, as an absolute path without symlinks
 * @param label version and repetition, for messages
 * @param mode how to drive the binary
 * @param cold whether to evict the binary from the page cache first, rather than load all of it in
 * @param ticks_per_s the kernel's USER_HZ
 * @returns the measurements, without the identifying fields
 */
async function run_session(binary_path: string, label: string, mode: Mode, cold: boolean, ticks_per_s: number): Promise<Omit<RunRow, "version" | "release_date" | "file_size" | "rep" | "host" | "jobs">> {
	const dir      = await mkdtemp(join(SESSION_ROOT, "claude-speed-"));
	const dump_dir = DUMP_DIR === undefined ? undefined : join(DUMP_DIR, label.replaceAll(" ", "-"));
	let server: Server | undefined;
	let driver: Driver | undefined;
	try {
		const home = join(dir, "home");
		const cwd  = join(dir, "cwd");
		await mkdir(home);
		await mkdir(cwd);
		await write_project(cwd);
		await writeFile(join(home, ".claude.json"), JSON.stringify(seed_config(cwd, true)));
		if (dump_dir !== undefined) {
			await mkdir(dump_dir, { recursive: true });
		}

		const model   = new ScriptedModel(cwd, (message) => log.warn(`${label}: tool error ${message}`));
		// Rejected when the model cannot answer a request, which fails the session.
		const failure = Promise.withResolvers<never>();
		let base_url: string;
		({ server, base_url } = await start_mock_api((raw, body) => {
			let answer: ReturnType<ScriptedModel["respond"]> | undefined;
			try {
				answer = model.respond(body as MessagesBody);
				return answer.events;
			} catch (error) {
				failure.reject(error);
				throw error;
			} finally {
				if (dump_dir !== undefined) {
					const at = answer === undefined ? "unanswerable" : answer.position === undefined ? "side" : `${answer.position.kind}${answer.position.index}_${answer.position.step}`;
					writeFile(join(dump_dir, `${performance.now().toFixed(3)}-${at}.json`), raw).catch((error: unknown) => log.warn(`dump: ${String(error)}`));
				}
			}
		}, log, mode === "tui" ? TUI_PACE_MS : undefined));
		const perf_out = join(dir, "perf.csv");
		const shell    = (await exec_file("sh", ["-c", "command -v bash"])).stdout.trim();
		const launch: Launch = {
			perf_argv: ["perf", "stat", "-x,", "-o", perf_out, "-e", PERF_EVENTS.join(","), "--"],
			binary_path,
			cwd,
			env:       {
				PATH:                                     process.env["PATH"] ?? "/usr/bin:/bin",
				HOME:                                     home,
				SHELL:                                    shell,
				ANTHROPIC_BASE_URL:                       base_url,
				ANTHROPIC_API_KEY:                        API_KEY,
				DISABLE_AUTOUPDATER:                      "1",
				// Without a network, telemetry setup stalls some versions' startup.
				DISABLE_TELEMETRY:                        "1",
				CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
			},
			model,
			label,
			dump_dir,
			ticks_per_s,
		};
		if (cold) {
			await evict_from_cache(binary_path);
		} else {
			await load_into_cache(binary_path);
		}

		const spawned_at = performance.now();
		driver = await (mode === "headless" ? HeadlessDriver : TuiDriver).start(launch);
		const pid   = driver.claude_pid;
		const usage = async (at: number): Promise<Usage & { ms: number }> => {
			const cpu_ms = await cpu_ms_of(pid, ticks_per_s);
			const memory = await memory_of(pid);
			return { ms: at - spawned_at, cpu_ms, rss: memory.VmRSS };
		};
		const turns_ms: number[] = [];
		const run_turns = async () => {
			const ready_at = await driver!.ready();
			// Headless, the binary does its startup work once the first prompt is in.
			const startup = (mode === "headless" ? model.turn_started[0]!.promise : Promise.resolve(ready_at)).then(usage);
			// Awaited only after the turns; until then, keep a failure from going unhandled.
			startup.catch(() => {});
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
		if (driver !== undefined) {
			kill_if_running(driver.claude_pid, "SIGKILL");
		}
		server?.closeAllConnections();
		server?.close();
		await rm(dir, { recursive: true, force: true });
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
	A(Number.isInteger(reps), () => `--reps must be an integer, not ${values.reps}`);
	A(Number.isInteger(jobs), () => `--jobs must be an integer, not ${values.jobs}`);
	A.gte(reps, 1, "--reps must be positive");
	A.gte(jobs, 1, "--jobs must be positive");
	// A session running a binary keeps its pages in memory, so another
	// session evicting the same binary cannot start cold.
	A(!values.cold || jobs === 1, "--cold needs --jobs 1");
	const mode: Mode = values.tui ? "tui" : "headless";
	await enter_sandbox("speed");

	const only = values.versions === undefined ? undefined : new Set(values.versions.split(","));
	const rows = (await readFile(INPUT_JSONL, "utf8")).trimEnd().split("\n")
		.map((line) => JSON.parse(line) as VsixRow)
		.filter((row) => row.platform === PLATFORM && row.claude_size !== null && (only?.has(row.version) ?? true));
	A.gt(rows.length, 0, () => `no ${PLATFORM} rows with a claude binary in ${INPUT_JSONL} match`);

	// A finished session is final; run more with a higher --reps. Sessions
	// run on another host, or with another --jobs, do not count.
	const host = hostname();
	const key  = (version: string, rep: number) => `${version} ${rep} ${host} ${jobs} ${mode} ${values.cold}`;
	const out  = await readFile(values.out, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") {
			throw error;
		}
		return "";
	});
	const done = new Set(out.split("\n").filter((line) => line !== "").map((line) => {
		const run = JSON.parse(line) as RunRow;
		return `${run.version} ${run.rep} ${run.host} ${run.jobs} ${run.mode} ${run.cold}`;
	}));
	// Repetitions run in rounds, each over every version in a random order,
	// so that drifts in machine load do not line up with versions.
	const pending = Array.from({ length: reps }, (_, rep) => shuffled(rows.filter((row) => !done.has(key(row.version, rep)))).map((row) => ({ row, rep }))).flat();
	log.info(`running ${pending.length} ${values.cold ? "cold" : "warm"} ${mode} sessions over ${rows.length} versions, ${jobs} at a time`);
	if (pending.length === 0) {
		return;
	}

	// Extracting first keeps the writes of new binaries out of the sessions.
	await link_loader();
	await mkdir(BINARY_CACHE, { recursive: true });
	const binaries = new Map<string, string>();
	await for_each_pooled([...new Set(pending.map(({ row }) => row))], availableParallelism(), async (row) => {
		const binary = await realpath(await cached_binary(row));
		// Some versions crash at startup here (2.1.243 segfaults with glibc
		// 2.44); any other failure is not the version's.
		try {
			await exec_file(binary, ["--version"], { timeout: PREFLIGHT_TIMEOUT_MS, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: SESSION_ROOT } });
			binaries.set(row.version, binary);
		} catch (error) {
			const { signal, killed } = error as { signal?: NodeJS.Signals | null, killed?: boolean };
			if (signal === undefined || signal === null || killed === true) {
				throw new Error(`${row.version}: \`claude --version\` failed`, { cause: error });
			}
			log.warn(`skipping ${row.version}: \`claude --version\` died of ${signal}`);
		}
	});
	A.gt(binaries.size, 0, "no runnable binaries");
	await exec_file("sync");
	const runnable = pending.filter(({ row }) => binaries.has(row.version));

	const ticks_per_s = Number((await exec_file("getconf", ["CLK_TCK"])).stdout);
	A.gt(ticks_per_s, 0, "getconf CLK_TCK gave no tick rate");
	let finished = 0;
	await for_each_pooled(runnable, jobs, async ({ row, rep }) => {
		const label = `${row.version} rep ${rep}`;
		// A session that fails is run again, a few times, so that one flaky
		// session does not end a run of hours.
		for (let attempt = 1; ; attempt++) {
			try {
				const session = await run_session(binaries.get(row.version)!, label, mode, values.cold, ticks_per_s);
				const run: RunRow = { version: row.version, release_date: row.release_date, file_size: row.claude_size!, rep, host, jobs, ...session };
				await appendFile(values.out, `${JSON.stringify(run)}\n`);
				break;
			} catch (error) {
				if (attempt === SESSION_ATTEMPTS) {
					throw new Error(`${label} failed ${attempt} times`, { cause: error });
				}
				log.warn(`${label}: attempt ${attempt} failed; trying again. ${String(error)}`);
			}
		}
		finished++;
		if (finished % 10 === 0) {
			log.info(`[${finished}/${runnable.length}] sessions done`);
		}
	});
	log.info(`appended ${finished} sessions to ${values.out}`);
}

await main();
