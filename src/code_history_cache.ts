// What a build of code-history keeps, in its repository's git directory, for
// the next build of that history: the first pass's identity tables, which a
// build of the same versions and more extends, and the outputs of the
// bundles and stylesheets in each version, which a build reuses where the
// output's input is the same. A change to the code that builds the history,
// to its locked dependencies, or to Node.js discards it all, and a main that
// has moved since discards the outputs.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { deserialize, serialize } from "node:v8";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { getLogger } from "@logtape/logtape";
import { A } from "ayy";
import type { BindingKind } from "./deminify.ts";

/** Files whose contents decide what build_code_history.ts makes of its
 * input: the modules it imports, directly or not (which a test checks), and
 * the lockfile, which has the dependencies' versions and their patches'
 * digests. */
export const SOURCES = [
	"src/build_code_history.ts",
	"src/code_history_cache.ts",
	"src/code_history_worker.ts",
	"src/code_matching.ts",
	"src/code_names.ts",
	"src/deminify.ts",
	"src/extension_versions.ts",
	"src/git_history.ts",
	"src/zip.ts",
	"pnpm-lock.yaml",
];
/** The cache's file in the repository's .git directory. */
const CACHE_FILE = "code-history-cache";

const exec_file = promisify(execFile);
const log = getLogger(["code-history"]);

/** The first pass's identities of one bundle path's bindings, as far as they
 * depend only on the versions' code. */
export interface IdentityTable {
	/** For each version index, for each of the bundle's bindings in that
	 * version, its identity; undefined where the version lacks the bundle. */
	per_version: (Int32Array | undefined)[];
	/** For each identity, how its binding is declared where it first appears. */
	kinds: BindingKind[];
	/** For each identity, whether its binding is top-level. */
	top_level: boolean[];
	/** For each identity, the name it is first exported as, if any. */
	export_names: (string | undefined)[];
	/** For each identity, the keys (see binding_keys) of its binding in the
	 * versions it is in, in order of first appearance, without repeats. */
	keys: string[][];
}

/** A file's output in one version. */
export interface OutputRecord {
	/** A digest of what decides the output, besides the package and path:
	 * for a stylesheet, its text; for a bundle, the names wanted for its
	 * bindings, and which of them the bindings had before. */
	input: string;
	/** The output's git blob ID. */
	blob: string;
	/** For a bundle, each binding whose name differs from the one wanted for
	 * it, with the name: [index of the binding in the bundle's analysis,
	 * name]; for a stylesheet, none. */
	renamed: [number, string][];
}

export interface Cache {
	/** The digest of SOURCES and Node.js's version as the build began, which
	 * is what the cache is for, even if a file changes during the build. */
	sources: string;
	/** The commit that the history's main points at, which has each output. */
	head: string | undefined;
	/** The versions that `tables` cover, oldest first, each as version_key() gives it. */
	versions: string[];
	/** For each bundle path, its identity table. */
	tables: Map<string, IdentityTable>;
	/** Outputs by output_key(), each in the repository's history. */
	outputs: Map<string, OutputRecord>;
}

/** The cache as stored. */
interface Stored {
	sources: string;
	head: string | undefined;
	versions: string[];
	/** IdentityTable, with per_version delta-encoded (see delta_encode). */
	tables: [string, IdentityTable][];
	outputs: [string, OutputRecord][];
}

/**
 * @param version a version's number
 * @param vsix_file the package that its files come from
 * @returns how the cache names the version: the same only for the same files
 */
export function version_key(version: string, vsix_file: string): string {
	return `${version} ${vsix_file}`;
}

/**
 * @param vsix_file the package that a version's files come from
 * @param path a file's path in the extension
 * @returns how the cache names the file's output in that version
 */
export function output_key(vsix_file: string, path: string): string {
	return `${vsix_file}/${path}`;
}

/**
 * @param parts strings that decide something
 * @returns a digest of them, of each one's UTF-8 and its length, so that
 * the boundaries between them count
 */
export function digest(parts: readonly string[]): string {
	const hash = createHash("sha256");
	for (const part of parts) {
		hash.update(`${Buffer.byteLength(part)}:`).update(part);
	}
	return hash.digest("base64url");
}

/**
 * @param content a file's content
 * @returns its git blob ID
 */
export function blob_id(content: string): string {
	const bytes = Buffer.from(content);
	return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/**
 * @param values a sequence of integers
 * @returns each value minus the one before it (the first, minus 0), which
 * compresses much better for identities, as these mostly go up by 1
 */
function delta_encode(values: Int32Array): Int32Array {
	return values.map((value, i) => value - (i === 0 ? 0 : values[i - 1]!));
}

/**
 * @param deltas what delta_encode gave
 * @returns the values it was given
 */
function delta_decode(deltas: Int32Array): Int32Array {
	const values = new Int32Array(deltas.length);
	let sum = 0;
	deltas.forEach((delta, i) => {
		sum += delta;
		values[i] = sum;
	});
	return values;
}

/** @returns the digest of SOURCES and Node.js's version */
async function sources_digest(): Promise<string> {
	return digest([process.version, ...await Promise.all(SOURCES.map((path) => readFile(path, "utf8")))]);
}

/**
 * @param repo a git repository
 * @returns the commit that its main branch points at, if it has a main
 */
async function head_of(repo: string): Promise<string | undefined> {
	let result: { stdout: string };
	try {
		result = await exec_file("git", ["-C", repo, "rev-parse", "--verify", "--quiet", "refs/heads/main^{commit}"]);
	} catch (error) {
		// With --quiet, only a missing main gives exit code 1 and no output.
		const { code, stdout } = error as { code?: unknown, stdout?: unknown };
		if (code === 1 && stdout === "") {
			return undefined;
		}
		throw error;
	}
	return result.stdout.trim();
}

/**
 * @param repo a git repository
 * @returns the path of the cache's file in it
 */
async function cache_path(repo: string): Promise<string> {
	const { stdout } = await exec_file("git", ["-C", repo, "rev-parse", "--absolute-git-dir"]);
	return join(stdout.trim(), CACHE_FILE);
}

/**
 * @param table an identity table
 * @param transform what to do to each version's identities
 * @returns the table with its per_version transformed
 */
function map_per_version(table: IdentityTable, transform: (identities: Int32Array) => Int32Array): IdentityTable {
	return { ...table, per_version: table.per_version.map((identities) => identities === undefined ? undefined : transform(identities)) };
}

/**
 * @param repo a history's git repository, which exists
 * @returns what the last build of the history kept, as far as this build can
 * use it
 */
export async function load_cache(repo: string): Promise<Cache> {
	const sources = await sources_digest();
	const head = await head_of(repo);
	const empty: Cache = { sources, head, versions: [], tables: new Map(), outputs: new Map() };
	let bytes: Buffer;
	try {
		bytes = await readFile(await cache_path(repo));
	} catch (error) {
		if ((error as { code?: unknown }).code !== "ENOENT") {
			throw error;
		}
		log.info(`${repo}: no cache yet`);
		return empty;
	}
	let stored: Stored;
	try {
		stored = deserialize(zstdDecompressSync(bytes)) as Stored;
	} catch (error) {
		log.warn(`${repo}: not using the cache, which is damaged: ${error instanceof Error ? error.message : String(error)}`);
		return empty;
	}
	if (stored.sources !== sources) {
		log.info(`${repo}: not using the cache, as the code that builds the history, its dependencies, or Node.js changed`);
		return empty;
	}
	let outputs = new Map(stored.outputs);
	if (stored.head !== head) {
		log.info(`${repo}: not using the cached outputs, as main moved from ${stored.head} to ${head}`);
		outputs = new Map();
	}
	const tables = new Map(stored.tables.map(([path, table]) => [path, map_per_version(table, delta_decode)]));
	log.info(`${repo}: cache has identities for ${stored.versions.length} versions and ${outputs.size} outputs`);
	return { sources, head, versions: stored.versions, tables, outputs };
}

/**
 * @param repo a history's git repository, which exists
 * @param cache what to keep, with each output in the history at cache.head
 */
export async function save_cache(repo: string, cache: Cache): Promise<void> {
	for (const table of cache.tables.values()) {
		A.eq(table.per_version.length, cache.versions.length, () => `${repo}: an identity table covers other versions than the cache`);
	}
	const stored: Stored = {
		sources:  cache.sources,
		head:     cache.head,
		versions: cache.versions,
		tables:   [...cache.tables].map(([path, table]) => [path, map_per_version(table, delta_encode)]),
		outputs:  [...cache.outputs],
	};
	const path = await cache_path(repo);
	// Unique, so that two builds don't write one file
	const temporary = `${path}.${process.pid}.tmp`;
	await writeFile(temporary, zstdCompressSync(serialize(stored)));
	await rename(temporary, path);
}
