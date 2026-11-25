// What a build of code-history keeps, in its repository's .git directory, for
// the next build of that history: the first pass's identity tables, which a
// build of the same versions and more extends, and each file's output in each
// version, which a build reuses where the output's input is the same. A
// change to the code that builds the history, to its dependencies, or to
// Node.js discards it all, and a history that has changed since discards the
// outputs.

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
 * input: the modules it imports, directly or not (which a test checks), the
 * locked dependencies, and their patches. */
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
	"patches/esrecurse@4.3.0.patch",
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
	/** A digest of what decides the output, besides the file's text. */
	input: string;
	/** The output's git blob ID. */
	blob: string;
	/** For a bundle, each binding whose name differs from the one wanted for
	 * it, with the name: [binding, name]. */
	renamed: [number, string][];
}

export interface Cache {
	/** The versions that `tables` cover, oldest first, each as version_key() gives it. */
	versions: string[];
	/** For each bundle path, its identity table. */
	tables: Map<string, IdentityTable>;
	/** Outputs by output_key(), each in the repository's history. */
	outputs: Map<string, OutputRecord>;
}

/** The cache as stored. */
interface Stored {
	/** The digest of SOURCES and Node.js's version that the cache is for. */
	sources: string;
	/** The commit that main pointed at when the cache was saved. */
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
 * @returns a digest of them, which differs for different lists of strings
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
 * @returns the commit that its main branch points at, if it has one
 */
async function head_of(repo: string): Promise<string | undefined> {
	try {
		return (await exec_file("git", ["-C", repo, "rev-parse", "--verify", "--quiet", "main^{commit}"])).stdout.trim();
	} catch {
		return undefined;
	}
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
	const empty: Cache = { versions: [], tables: new Map(), outputs: new Map() };
	let stored: Stored;
	try {
		stored = deserialize(zstdDecompressSync(await readFile(join(repo, ".git", CACHE_FILE)))) as Stored;
	} catch (error) {
		log.info(`${repo}: no cache to use: ${error instanceof Error ? error.message : String(error)}`);
		return empty;
	}
	if (stored.sources !== await sources_digest()) {
		log.info(`${repo}: not using the cache, as the code that builds the history, its dependencies, or Node.js changed`);
		return empty;
	}
	const head = await head_of(repo);
	const outputs = stored.head !== undefined && stored.head === head ? new Map(stored.outputs) : new Map<string, OutputRecord>();
	if (outputs.size === 0 && stored.outputs.length > 0) {
		log.info(`${repo}: not using the cached outputs, as main moved from ${stored.head} to ${head}`);
	}
	const tables = new Map(stored.tables.map(([path, table]) => [path, map_per_version(table, delta_decode)]));
	log.info(`${repo}: cache has identities for ${stored.versions.length} versions and ${outputs.size} outputs`);
	return { versions: stored.versions, tables, outputs };
}

/**
 * Stores the cache, with the commit that main points at now.
 * @param repo a history's git repository, which exists
 * @param cache what to keep; each output must be in the history
 */
export async function save_cache(repo: string, cache: Cache): Promise<void> {
	for (const table of cache.tables.values()) {
		A.eq(table.per_version.length, cache.versions.length, () => `${repo}: an identity table covers other versions than the cache`);
	}
	const stored: Stored = {
		sources: await sources_digest(),
		head:    await head_of(repo),
		versions: cache.versions,
		tables:  [...cache.tables].map(([path, table]) => [path, map_per_version(table, delta_encode)]),
		outputs: [...cache.outputs],
	};
	const path = join(repo, ".git", CACHE_FILE);
	await writeFile(`${path}.tmp`, zstdCompressSync(serialize(stored)));
	await rename(`${path}.tmp`, path);
}
