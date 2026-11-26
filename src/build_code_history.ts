// Builds code-history/, a git repository with one commit per version of the
// Claude Code extension for VS Code, dated at the version's release and
// tagged with the version, e.g. `git diff 2.1.329 2.1.330`. Each commit holds
// the extension's text files, laid out as in the installed extension: the
// bundles (extension.js, webview/index.js, webview/monaco.js from 2.1.331 on,
// and webview/math.js from 2.1.332 on) deminified, the stylesheets formatted,
// and the rest (package.json, ...) as they are.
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
// A build keeps a cache (see code_history_cache.ts) in the history's
// repository, so that the next build matches only new versions, and renames
// only versions in which it wants other names than before.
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
import { blob_id, digest, load_cache, output_key, save_cache, version_key } from "./code_history_cache.ts";
import type { Cache, IdentityTable, OutputRecord } from "./code_history_cache.ts";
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
interface Identities extends IdentityTable {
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
 * @param versions the versions to work on, in order
 * @param lookahead how many versions the window has beyond the one being worked on
 * @param start begins the work for a version, given it and its index in `versions`
 * @returns a function to get the result for the version at an index, which
 * starts the versions that the window now takes in
 */
function prefetching<T>(versions: readonly Version[], lookahead: number, start: (version: Version, v: number) => Promise<T>): (v: number) => Promise<T> {
	/** Results not yet taken, by version index; taken ones are let go, to be collected. */
	const started = new Map<number, Promise<T>>();
	let next = 0;
	return (v: number) => {
		for (; next < Math.min(versions.length, v + lookahead + 1); next++) {
			const promise = start(versions[next]!, next);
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
 * before it that has the bundle, giving each binding an identity, and finds
 * each identity's export name and keys. When the cache's tables cover the
 * first versions, those keep their identities, and the rest continue them.
 * @param versions every version, oldest first
 * @param cache what the last build kept, whose tables this replaces
 * @param pool workers
 * @returns for each bundle path, its identity table; and how many versions
 * this matched, which is 0 if the cache covered them all
 */
async function assign_identities(versions: readonly Version[], cache: Cache, pool: WorkerPool): Promise<{ tables: Map<string, IdentityTable>, matched: number }> {
	const listed = versions.map((version) => version_key(version.version, version.vsix_file));
	const reused = cache.versions.every((key, v) => key === listed[v]) ? cache.versions.length : 0;
	log.info(`identities: ${reused} of ${versions.length} versions from the cache`);
	const tables = new Map<string, IdentityTable>();
	/** For each bundle path, the last version so far that has it: its index, and its preparation. */
	const previous = new Map<string, { v: number, prepared: Promise<Prepared> }>();
	/** The files of the last cached versions that have the bundles, read once each. */
	const cached_files = new Map<number, Promise<Map<string, string>>>();
	for (const [path, source_type] of BUNDLES) {
		const cached = cache.tables.get(path);
		A(reused === 0 || cached !== undefined, () => `the cache has no identities for ${path}`);
		const table = reused > 0 ? cached! : { per_version: [], kinds: [], top_level: [], export_names: [], keys: [] };
		tables.set(path, table);
		const v = table.per_version.findLastIndex((identities) => identities !== undefined);
		if (v !== -1 && reused < versions.length) {
			const label = `${versions[v]!.version}/${path}`;
			let files = cached_files.get(v);
			if (files === undefined) {
				files = read_files(versions[v]!);
				cached_files.set(v, files);
			}
			const prepared = files.then((read) => pool.run<Prepared>({ kind: "prepare", code: read.get(path)!, source_type, label }));
			// A failure surfaces when the next version of the bundle awaits it.
			prepared.catch(() => {});
			previous.set(path, { v, prepared });
		}
	}
	// As many versions ahead as there are workers, up to MAX_LOOKAHEAD: a
	// version is 1 to 3 tasks, and the slowest task of the version being
	// worked on holds up the window.
	const next = prefetching(versions.slice(reused), Math.min(pool.size, MAX_LOOKAHEAD), async (version) => {
		const files = await read_files(version);
		const prepared = new Map<string, Prepared>();
		await Promise.all([...BUNDLES].filter(([path]) => files.has(path)).map(async ([path, source_type]) => {
			prepared.set(path, await pool.run<Prepared>({ kind: "prepare", code: files.get(path)!, source_type, label: `${version.version}/${path}` }));
		}));
		return prepared;
	});
	for (let v = reused; v < versions.length; v++) {
		const prepared = await next(v - reused);
		for (const [path, current] of prepared) {
			const table = tables.get(path)!;
			const { analysis } = current;
			const before = previous.get(path);
			const before_identities = before === undefined ? undefined : table.per_version[before.v]!;
			const before_prepared = before === undefined ? undefined : await before.prepared;
			const matched = before_prepared === undefined ? undefined : match_bindings(before_prepared, current);
			const keys = binding_keys(current);
			const identities = new Int32Array(analysis.bindings.length);
			analysis.bindings.forEach((binding, id) => {
				const old = matched?.b_to_a[id] ?? -1;
				let identity = old === -1 ? -1 : before_identities![old]!;
				if (identity === -1) {
					identity = table.kinds.length;
					table.kinds.push(binding.kind);
					table.top_level.push(binding.scope === analysis.top_scope);
					table.export_names.push(undefined);
					table.keys.push([]);
				}
				identities[id] = identity;
				const known = table.keys[identity]!;
				if (!known.includes(keys[id]!)) {
					known.push(keys[id]!);
				}
				const exported = analysis.export_names.get(id);
				if (table.export_names[identity] === undefined && exported !== undefined && is_usable_name(exported)) {
					table.export_names[identity] = exported;
				}
			});
			table.per_version[v] = identities;
			previous.set(path, { v, prepared: Promise.resolve(current) });
			if (matched !== undefined) {
				const { stats } = matched;
				log.info(`${versions[v]!.version} ${path}: ${stats.bindings_matched} of ${stats.bindings} bindings continue one of ${before_prepared!.analysis.bindings.length}; ${stats.units - stats.units_identical - stats.units_similar} of ${stats.units} units new`);
			} else {
				log.info(`${versions[v]!.version} ${path}: first version, ${analysis.bindings.length} bindings`);
			}
		}
	}
	for (const table of tables.values()) {
		// Versions without the bundle, at the end
		table.per_version.length = versions.length;
	}
	cache.versions = listed;
	cache.tables   = tables;
	return { tables, matched: versions.length - reused };
}

/**
 * The second pass: names each identity, by the name it is exported as, else
 * the name Claude gave the code of its binding in the oldest version that
 * has a name for it, else a placeholder.
 * @param table one bundle path's identity table
 * @param given names Claude gave, by binding key
 * @returns the table, with the names
 */
function name_identities(table: IdentityTable, given: ReadonlyMap<string, string>): Identities {
	const given_names = table.keys.map((keys) => {
		for (const key of keys) {
			const name = given.get(key);
			if (name !== undefined) {
				return name;
			}
		}
		return undefined;
	});
	const names = table.kinds.map((kind, identity) =>
		table.export_names[identity]
		?? given_names[identity]
		?? (table.top_level[identity] ? `${PLACEHOLDERS[kind]}_${identity}` : PLACEHOLDERS[kind]));
	return { ...table, given_names, names };
}

/** A version's files, read ahead, with their analyses, begun as needed. */
interface ReadAhead {
	files: Map<string, string>;
	/**
	 * @param path the path of a bundle that the version has
	 * @returns its analysis, which this begins unless begun already
	 */
	analysis: (path: string) => Promise<Analysis>;
}

/**
 * The third pass: renames and commits each version. A bundle or stylesheet
 * whose output the cache has, made from the same input, keeps it: for a
 * bundle, the input is the names wanted for its bindings.
 * @param versions every version, oldest first
 * @param tables for each bundle path, its identities
 * @param cache what the last build kept, whose outputs and head this replaces with this build's
 * @param pool workers
 * @param writer where the history goes, which this closes
 */
async function commit_versions(versions: readonly Version[], tables: Map<string, Identities>, cache: Cache, pool: WorkerPool, writer: HistoryWriter): Promise<void> {
	// As in assign_identities, though a version is 2 to 8 tasks here
	const lookahead = Math.min(pool.size, MAX_LOOKAHEAD);
	/** For each bundle path, the last version whose bundle to analyze as soon
	 * as it is read, even where the cache has an output for it; past that, such
	 * a bundle is analyzed once its input turns out to differ from the output's. */
	const eager_until = new Map<string, number>();
	/** The versions read ahead and not yet taken, by index. */
	const read_ahead = new Map<number, ReadAhead>();
	const next = prefetching(versions, lookahead, async (version, v): Promise<ReadAhead> => {
		const files = await read_files(version);
		const begun = new Map<string, Promise<Analysis>>();
		const analysis = (path: string) => {
			let result = begun.get(path);
			if (result === undefined) {
				result = pool.run<Analysis>({ kind: "analyze", code: files.get(path)!, source_type: BUNDLES.get(path)!, label: `${version.version}/${path}` });
				// A failure surfaces when the analysis is awaited.
				result.catch(() => {});
				begun.set(path, result);
			}
			return result;
		};
		for (const path of BUNDLES.keys()) {
			if (files.has(path) && (!cache.outputs.has(output_key(version.vsix_file, path)) || v <= (eager_until.get(path) ?? -1))) {
				void analysis(path);
			}
		}
		const entry = { files, analysis };
		read_ahead.set(v, entry);
		return entry;
	});
	/** This build's outputs, by output_key(). */
	const outputs = new Map<string, OutputRecord>();
	/** For each bundle path, the name each identity had last. */
	const last_names = new Map<string, Map<number, string>>([...BUNDLES.keys()].map((path) => [path, new Map()]));
	let reused = 0;
	let committed: Promise<void> = Promise.resolve();
	const in_flight: Promise<void>[] = [];
	for (let v = 0; v < versions.length; v++) {
		if (in_flight.length > lookahead) {
			await in_flight.shift();
		}
		const version = versions[v]!;
		const { files, analysis } = await next(v);
		read_ahead.delete(v);
		const tree = new Map<string, Promise<string | { blob: string }>>();
		/**
		 * @param path a file's path
		 * @param output its output, whose failure surfaces where the commit awaits it
		 */
		const add = (path: string, output: Promise<string | { blob: string }>) => {
			output.catch(() => {});
			tree.set(path, output);
		};
		/**
		 * @param key the output's output_key()
		 * @param record the cache's record of it, which this build keeps
		 * @returns the output, as a blob the history has
		 */
		const reuse = (key: string, record: OutputRecord) => {
			outputs.set(key, record);
			reused++;
			return Promise.resolve({ blob: record.blob });
		};
		// Each bundle's input, with every analysis needed begun before any is awaited
		const bundles = [...tables].filter(([path]) => files.has(path)).map(([path, table]) => {
			const identities = table.per_version[v]!;
			const had = last_names.get(path)!;
			const wanted = Array.from(identities, (identity) => had.get(identity) ?? table.names[identity]!);
			const kept   = Array.from(identities, (identity) => had.has(identity));
			const input  = digest([...wanted, kept.map((k) => k ? "1" : "0").join("")]);
			const key    = output_key(version.vsix_file, path);
			const cached = cache.outputs.get(key);
			if (cached?.input !== input) {
				void analysis(path);
				// The versions after one whose input changed are likely to change too.
				eager_until.set(path, v + (2 * lookahead));
				for (const [ahead, entry] of read_ahead) {
					if (ahead > v && entry.files.has(path)) {
						void entry.analysis(path);
					}
				}
			}
			return { path, identities, had, wanted, kept, input, key, cached };
		});
		for (const { path, identities, had, wanted, kept, input, key, cached } of bundles) {
			let names: string[];
			if (cached?.input === input) {
				names = wanted.slice();
				for (const [id, name] of cached.renamed) {
					names[id] = name;
				}
				add(path, reuse(key, cached));
			} else {
				const label = `${version.version}/${path}`;
				const analyzed = await analysis(path);
				A.eq(identities.length, analyzed.bindings.length, () => `${label}: binding count differs between passes`);
				names = resolve_names(analyzed, wanted, kept);
				const renamed = names.flatMap((name, id): [number, string][] => name === wanted[id] ? [] : [[id, name]]);
				// Only what renaming takes of the analysis, which is much quicker to send
				add(path, pool.run<string>({ kind: "emit", analysis: renamable(analyzed), names, label }).then((output) => {
					outputs.set(key, { input, blob: blob_id(output), renamed });
					return output;
				}));
			}
			identities.forEach((identity, id) => had.set(identity, names[id]!));
		}
		for (const [path, text] of files) {
			if (tables.has(path)) {
				continue;
			}
			if (!/\.css$/i.test(path)) {
				add(path, Promise.resolve(text));
				continue;
			}
			const input  = digest([text]);
			const key    = output_key(version.vsix_file, path);
			const cached = cache.outputs.get(key);
			add(path, cached?.input === input ? reuse(key, cached) : pool.run<string>({ kind: "format_css", code: text, label: `${version.version}/${path}` }).then((output) => {
				outputs.set(key, { input, blob: blob_id(output), renamed: [] });
				return output;
			}));
		}
		const files_done = (async () => new Map(await Promise.all([...tree].map(async ([path, output]) => [path, await output] as const))))();
		files_done.catch(() => {});
		committed = committed.then(async () => {
			const done = await files_done;
			await writer.commit({ tag: version.version, message: `${version.version}\n\nFrom ${version.vsix_file}\n`, time: version.time, files: done });
			log.info(`${version.version}: sent to git`);
		});
		// A failure surfaces where the loop or the end awaits it.
		committed.catch(() => {});
		in_flight.push(committed);
	}
	await committed;
	cache.head    = await writer.close();
	cache.outputs = outputs;
	log.info(`${reused} of ${outputs.size} outputs from the cache`);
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
	await HistoryWriter.init(output_dir);
	const cache = await load_cache(output_dir);
	const given = await load_names();
	const pool  = new WorkerPool(workers);
	try {
		const { tables: identity_tables, matched } = await assign_identities(versions, cache, pool);
		if (matched > 0) {
			// So that a build that fails in the third pass needn't redo the first
			await save_cache(output_dir, cache);
		}
		const tables = new Map<string, Identities>();
		for (const [path, identity_table] of identity_tables) {
			const table = name_identities(identity_table, given);
			tables.set(path, table);
			const named = table.kinds.filter((_, identity) => table.export_names[identity] !== undefined || table.given_names[identity] !== undefined).length;
			log.info(`${path}: ${table.kinds.length} identities, ${named} of them named`);
		}
		const writer = await HistoryWriter.open(output_dir, IDENTITY, versions.map((version) => version.version));
		await commit_versions(versions, tables, cache, pool, writer);
		await save_cache(output_dir, cache);
	} finally {
		await pool.close();
	}
}

await main();
