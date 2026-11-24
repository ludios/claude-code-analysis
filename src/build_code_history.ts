// Builds code-history/, a git repository with one commit per version of the
// Claude Code extension for VS Code, dated at the version's release and
// tagged with the version, e.g. `git diff 2.1.329 2.1.330`. Each commit holds
// the extension's text files, laid out as in the installed extension: the
// bundles (extension.js, webview/index.js, and, from 2.1.331 on,
// webview/monaco.js) deminified, the stylesheets formatted, and the rest
// (package.json, ...) as they are.
//
// Deminifying renames every binding (declared name) of a bundle and formats
// the code. A binding keeps its name from version to version, even though the
// minifier names everything anew in each build, by continuing the binding it
// matches in the version before (see code_matching.ts). The renamed code is
// verified to be the same program as the original (see deminify.ts), so that
// a commit's files can replace the installed extension's own.
//
// The build makes three passes over the versions: the first matches each
// version's bindings to the version before, giving each binding an identity
// that it keeps while it is matched; the second gives each identity a name,
// from the bundler's exports or from data/code_names.jsonl (written by
// name_code_history.ts); the third renames each version, keeping each
// identity's name from the version before unless a clash forces a change,
// and commits it.
//
// An identity's name from data/code_names.jsonl is the name for its
// binding's code in the oldest version whose code for it has a name. While
// only new releases are named, a binding whose code changes keeps its name.
// Naming an older version, though, can give an identity that has a name
// already the older code's name, in every version. A trial build of some
// versions looks for names only in those versions.

import { availableParallelism, totalmem } from "node:os";
import { Worker } from "node:worker_threads";
import { configure, getConsoleSink, getLogger } from "@logtape/logtape";
import { A } from "ayy";
import { binding_keys, match_bindings } from "./code_matching.ts";
import { load_names } from "./code_names.ts";
import type { Prepared } from "./code_matching.ts";
import type { Reply, Task, TaskResult } from "./code_history_worker.ts";
import { is_usable_name, renamable, resolve_names } from "./deminify.ts";
import type { Analysis, BindingKind } from "./deminify.ts";
import { BUNDLES, load_versions, read_files } from "./extension_versions.ts";
import type { Version } from "./extension_versions.ts";
import { HistoryWriter } from "./git_history.ts";

const OUTPUT_DIR = "code-history";
/** Where a build of only some versions goes, so that it leaves the full history be. */
const TRIAL_OUTPUT_DIR = "code-history-trial";
/** Author and committer of every commit. */
const IDENTITY = "code-history <code-history@localhost>";
/** Memory of a worker, with headroom: deminifying the biggest bundle alone
 * peaks at 1.6 GB, and a worker in a build holds about 2.2 GB. Workers have
 * the process's heap limit, as V8 takes --max-old-space-size for every
 * thread. */
const WORKER_BYTES = 3 * 2 ** 30;
/** Tasks a worker is given at once: the one it runs, and the next, which it
 * holds until then, so that a worker that finishes while the main thread is
 * busy has a task to go on with. */
const TASKS_PER_WORKER = 2;
/** Most versions to start ahead of the one being worked on, which keeps what
 * the main thread holds of them to about 2 GB. */
const MAX_LOOKAHEAD = 16;
/** Placeholder names, by kind: a top-level binding's gets its identity's number. */
const PLACEHOLDERS: Record<BindingKind, string> = {
	function: "fn",
	class:    "Class",
	var:      "v",
	let:      "v",
	const:    "v",
	param:    "p",
	catch:    "error",
	private:  "field",
};

const log = getLogger(["code-history"]);

/** What the first two passes learn about one bundle path's bindings. */
interface Identities {
	/** For each version index, for each of the bundle's bindings in that
	 * version, its identity; undefined where the version lacks the bundle. */
	per_version: (Int32Array | undefined)[];
	/** For each identity, how its binding is declared where it first appears. */
	kinds: BindingKind[];
	/** For each identity, whether its binding is top-level. */
	top_level: boolean[];
	/** For each identity, the name it is first exported as, if any. */
	export_names: (string | undefined)[];
	/** For each identity, the name Claude gave its binding's code in the
	 * oldest version whose code for it has a name, if any. */
	given_names: (string | undefined)[];
	/** For each identity, its name. */
	names: string[];
}

/** A task waiting for, or getting, a worker. */
interface Pending {
	task: Task;
	resolve: (result: TaskResult) => void;
	reject: (error: Error) => void;
}

/** A worker thread of a pool. */
interface PoolWorker {
	thread: Worker;
	/** The tasks given to it, oldest first, which it does in order. */
	given: Pending[];
}

/** Runs tasks on a fixed number of worker threads. A worker that dies fails
 * its tasks, and every task after them. */
class WorkerPool {
	/** How many workers it has. */
	readonly size: number;
	readonly #workers: PoolWorker[] = [];
	readonly #queue: Pending[] = [];
	#failure: Error | undefined;
	#closing = false;

	/**
	 * @param size how many workers to start
	 */
	constructor(size: number) {
		this.size = size;
		for (let i = 0; i < size; i++) {
			const worker: PoolWorker = { thread: new Worker(new URL("./code_history_worker.ts", import.meta.url)), given: [] };
			worker.thread.on("message", (message: Reply) => {
				const pending = worker.given.shift();
				if (pending === undefined) {
					// A worker that dies after replying can have its tasks failed first.
					A(this.#failure !== undefined, "a worker answered a task it wasn't given");
					return;
				}
				if (message.ok) {
					pending.resolve(message.result);
				} else {
					pending.reject(new Error(message.error));
				}
				this.#dispatch();
			});
			worker.thread.on("error", (error: Error) => this.#fail(worker, error));
			worker.thread.on("exit", (code: number) => this.#fail(worker, new Error(`a worker exited with ${code}`)));
			this.#workers.push(worker);
		}
	}

	/**
	 * @param task what to do
	 * @returns the task's result, once a worker has done it, after the task
	 * that the worker was given before it, if any
	 */
	run<T extends TaskResult>(task: Task): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			this.#queue.push({ task, resolve: resolve as (result: TaskResult) => void, reject });
			this.#dispatch();
		});
	}

	#dispatch(): void {
		if (this.#failure !== undefined) {
			for (const pending of this.#queue.splice(0)) {
				pending.reject(this.#failure);
			}
			return;
		}
		while (this.#queue.length > 0) {
			// The least busy worker, so that an idle one goes first
			const worker = this.#workers.reduce((least, other) => other.given.length < least.given.length ? other : least);
			if (worker.given.length >= TASKS_PER_WORKER) {
				return;
			}
			const pending = this.#queue.shift()!;
			worker.given.push(pending);
			worker.thread.postMessage(pending.task);
		}
	}

	/**
	 * @param worker a worker that died
	 * @param error why
	 */
	#fail(worker: PoolWorker, error: Error): void {
		if (this.#closing) {
			return;
		}
		this.#failure ??= error;
		for (const pending of worker.given.splice(0)) {
			pending.reject(error);
		}
		this.#dispatch();
	}

	async close(): Promise<void> {
		this.#closing = true;
		await Promise.all(this.#workers.map((worker) => worker.thread.terminate()));
	}
}

/**
 * Starts tasks for the versions in a window ahead of the one being worked
 * on, so that workers stay busy.
 * @param versions every version
 * @param lookahead how many versions the window has beyond the one being worked on
 * @param start begins the work for a version
 * @returns a function to get a version's result, which starts the window's next version
 */
function prefetching<T>(versions: readonly Version[], lookahead: number, start: (version: Version) => Promise<T>): (v: number) => Promise<T> {
	/** Results not yet taken, by version index; taken ones are let go, to be collected. */
	const started = new Map<number, Promise<T>>();
	let next = 0;
	return (v: number) => {
		for (; next < Math.min(versions.length, v + lookahead + 1); next++) {
			const promise = start(versions[next]!);
			// Failures surface when the version's result is awaited.
			promise.catch(() => {});
			started.set(next, promise);
		}
		const result = started.get(v);
		A(result !== undefined, () => `version ${v} taken twice or out of order`);
		started.delete(v);
		return result;
	};
}

/**
 * The first pass: matches each version of each bundle to the last version
 * before it that has the bundle, and finds each identity's export name and
 * name from Claude.
 * @param versions every version, oldest first
 * @param given names Claude gave, by binding key
 * @param pool workers
 * @returns for each bundle path, what the pass learned
 */
async function assign_identities(versions: readonly Version[], given: ReadonlyMap<string, string>, pool: WorkerPool): Promise<Map<string, Identities>> {
	const result = new Map<string, Identities>();
	for (const path of BUNDLES.keys()) {
		result.set(path, { per_version: [], kinds: [], top_level: [], export_names: [], given_names: [], names: [] });
	}
	const previous = new Map<string, { prepared: Prepared, identities: Int32Array }>();
	// As many versions ahead as there are workers, up to MAX_LOOKAHEAD: a
	// version is 1 to 3 tasks, and the slowest task of the version being
	// worked on holds up the window.
	const next = prefetching(versions, Math.min(pool.size, MAX_LOOKAHEAD), async (version) => {
		const files = await read_files(version);
		const prepared = new Map<string, Prepared>();
		await Promise.all([...BUNDLES].filter(([path]) => files.has(path)).map(async ([path, source_type]) => {
			prepared.set(path, await pool.run<Prepared>({ kind: "prepare", code: files.get(path)!, source_type, label: `${version.version}/${path}` }));
		}));
		return prepared;
	});
	for (let v = 0; v < versions.length; v++) {
		const prepared = await next(v);
		for (const [path, current] of prepared) {
			const table = result.get(path)!;
			const { analysis } = current;
			const before = previous.get(path);
			const matched = before === undefined ? undefined : match_bindings(before.prepared, current);
			const keys = binding_keys(current);
			const identities = new Int32Array(analysis.bindings.length);
			analysis.bindings.forEach((binding, id) => {
				const old = matched?.b_to_a[id] ?? -1;
				let identity = old === -1 ? -1 : before!.identities[old]!;
				if (identity === -1) {
					identity = table.kinds.length;
					table.kinds.push(binding.kind);
					table.top_level.push(binding.scope === analysis.top_scope);
					table.export_names.push(undefined);
					table.given_names.push(undefined);
				}
				identities[id] = identity;
				table.given_names[identity] ??= given.get(keys[id]!);
				const exported = analysis.export_names.get(id);
				if (table.export_names[identity] === undefined && exported !== undefined && is_usable_name(exported)) {
					table.export_names[identity] = exported;
				}
			});
			table.per_version[v] = identities;
			previous.set(path, { prepared: current, identities });
			if (matched !== undefined) {
				const { stats } = matched;
				log.info(`${versions[v]!.version} ${path}: ${stats.bindings_matched} of ${stats.bindings} bindings continue one of ${before!.prepared.analysis.bindings.length}; ${stats.units - stats.units_identical - stats.units_similar} of ${stats.units} units new`);
			} else {
				log.info(`${versions[v]!.version} ${path}: first version, ${analysis.bindings.length} bindings`);
			}
		}
	}
	return result;
}

/**
 * The second pass: names each identity, by the name it is exported as, else
 * the name Claude gave it, else a placeholder.
 * @param table one bundle path's identities
 */
function name_identities(table: Identities): void {
	table.names = table.kinds.map((kind, identity) =>
		table.export_names[identity]
		?? table.given_names[identity]
		?? (table.top_level[identity] ? `${PLACEHOLDERS[kind]}_${identity}` : PLACEHOLDERS[kind]));
}

/**
 * The third pass: renames and commits each version.
 * @param versions every version, oldest first
 * @param tables for each bundle path, its identities
 * @param pool workers
 * @param output_dir where the history goes
 */
async function commit_versions(versions: readonly Version[], tables: Map<string, Identities>, pool: WorkerPool, output_dir: string): Promise<void> {
	const writer = await HistoryWriter.open(output_dir, IDENTITY, versions.map((version) => version.version));
	// As in assign_identities, though a version is 2 to 8 tasks here
	const lookahead = Math.min(pool.size, MAX_LOOKAHEAD);
	const next = prefetching(versions, lookahead, async (version) => {
		const files = await read_files(version);
		const analyses = new Map<string, Analysis>();
		await Promise.all([...BUNDLES].filter(([path]) => files.has(path)).map(async ([path, source_type]) => {
			analyses.set(path, await pool.run<Analysis>({ kind: "analyze", code: files.get(path)!, source_type, label: `${version.version}/${path}` }));
		}));
		return { files, analyses };
	});
	/** For each bundle path, the name each identity had last. */
	const last_names = new Map<string, Map<number, string>>([...BUNDLES.keys()].map((path) => [path, new Map()]));
	let committed: Promise<void> = Promise.resolve();
	const in_flight: Promise<void>[] = [];
	for (let v = 0; v < versions.length; v++) {
		if (in_flight.length > lookahead) {
			await in_flight.shift();
		}
		const version = versions[v]!;
		const { files, analyses } = await next(v);
		const outputs = new Map<string, Promise<string>>();
		for (const [path, text] of files) {
			const label = `${version.version}/${path}`;
			const analysis = analyses.get(path);
			if (analysis === undefined) {
				outputs.set(path, path.endsWith(".css") ? pool.run<string>({ kind: "format_css", code: text, label }) : Promise.resolve(text));
				continue;
			}
			const table = tables.get(path)!;
			const identities = table.per_version[v]!;
			A.eq(identities.length, analysis.bindings.length, () => `${label}: binding count differs between passes`);
			const had = last_names.get(path)!;
			const wanted = Array.from(identities, (identity) => had.get(identity) ?? table.names[identity]!);
			const names = resolve_names(analysis, wanted, Array.from(identities, (identity) => had.has(identity)));
			identities.forEach((identity, id) => had.set(identity, names[id]!));
			// Only what renaming takes of the analysis, which is much quicker to send
			outputs.set(path, pool.run<string>({ kind: "emit", analysis: renamable(analysis), names, label }));
		}
		const tree = (async () => new Map(await Promise.all([...outputs].map(async ([path, output]) => [path, await output] as const))))();
		tree.catch(() => {});
		committed = committed.then(async () => {
			await writer.commit({ tag: version.version, message: `${version.version}\n\nFrom ${version.vsix_file}\n`, time: version.time, files: await tree });
			log.info(`${version.version}: sent to git`);
		});
		// A failure surfaces where the loop or the end awaits it.
		committed.catch(() => {});
		in_flight.push(committed);
	}
	await committed;
	await writer.close();
}

async function main(): Promise<void> {
	await configure({
		sinks:   { console: getConsoleSink() },
		loggers: [
			{ category: "code-history",      sinks: ["console"], lowestLevel: "info" },
			{ category: "git-history",       sinks: ["console"], lowestLevel: "info" },
			{ category: "code-names",        sinks: ["console"], lowestLevel: "info" },
			{ category: ["logtape", "meta"], sinks: ["console"], lowestLevel: "warning" },
		],
	});
	const only = process.argv[2];
	let versions = await load_versions();
	if (only !== undefined) {
		// e.g. "2.1.300-": the versions from 2.1.300 on, into TRIAL_OUTPUT_DIR, for trying changes quickly
		const from = versions.findIndex((version) => version.version === only.replace(/-$/, ""));
		A.neq(from, -1, () => `no version ${only}`);
		versions = only.endsWith("-") ? versions.slice(from) : versions.slice(from, from + 1);
	}
	const memory  = Math.min(totalmem(), process.constrainedMemory() || Infinity);
	const workers = Math.max(1, Math.min(availableParallelism() - 1, Math.floor((memory * 0.6) / WORKER_BYTES)));
	const output_dir = only === undefined ? OUTPUT_DIR : TRIAL_OUTPUT_DIR;
	log.info(`${versions.length} versions from ${versions[0]!.version} to ${versions.at(-1)!.version}, ${workers} workers, into ${output_dir}`);
	const pool = new WorkerPool(workers);
	try {
		const given  = await load_names();
		const tables = await assign_identities(versions, given, pool);
		for (const [path, table] of tables) {
			name_identities(table);
			const named = table.kinds.filter((_, identity) => table.export_names[identity] !== undefined || table.given_names[identity] !== undefined).length;
			log.info(`${path}: ${table.kinds.length} identities, ${named} of them named`);
		}
		await commit_versions(versions, tables, pool, output_dir);
	} finally {
		await pool.close();
	}
}

await main();
