// Writes a series of commits, each the whole tree of one snapshot, as the
// main branch of a git repository, with a tag on each commit. git does all
// the writing, through git fast-import, so that the commit IDs depend only on
// the snapshots, wherever git runs. The repository is the writer's: each
// write replaces main, checks it out, and drops the histories main had
// before, so that work on the history belongs in a clone of it.

import { execFile, spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Writable } from "node:stream";
import { promisify } from "node:util";
import { getLogger } from "@logtape/logtape";
import { A } from "ayy";

const log = getLogger(["git-history"]);
const exec_file = promisify(execFile);

/** One commit of a history. */
export interface HistoryCommit {
	/** Tag to put on the commit. */
	tag: string;
	message: string;
	/** Author and committer time, in whole seconds since the Unix epoch. */
	time: number;
	/** The commit's whole tree, by path: each file's content, or `{blob}`
	 * with the (SHA-1, hexadecimal) ID of a blob with its content that the
	 * repository has already. */
	files: ReadonlyMap<string, string | { blob: string }>;
}

/**
 * @param data the payload of a fast-import data command
 * @returns the command, with the payload's exact byte count
 */
function data_command(data: string): Buffer {
	const bytes = Buffer.from(data);
	return Buffer.concat([Buffer.from(`data ${bytes.length}\n`), bytes, Buffer.from("\n")]);
}

/** Streams commits into a repository's main branch, oldest first. */
export class HistoryWriter {
	readonly #dir: string;
	/** Author and committer, e.g. "prompt-history <prompt-history@localhost>". */
	readonly #identity: string;
	readonly #importer: ChildProcessByStdio<Writable, null, null>;
	readonly #exited: Promise<[number | null]>;
	/** Tags of snapshots no longer in the history, to delete once it is written. */
	readonly #stale: string[];
	#commits = 0;

	private constructor(dir: string, identity: string, stale: string[]) {
		this.#dir      = dir;
		this.#identity = identity;
		this.#stale    = stale;
		// --force, for when a change to the snapshots rewrites history
		this.#importer = spawn("git", ["-C", dir, "fast-import", "--quiet", "--force", "--done"], { stdio: ["pipe", "inherit", "inherit"] });
		this.#exited   = once(this.#importer, "close") as Promise<[number | null]>;
		// A failure to start git surfaces in close().
		this.#exited.catch(() => {});
		// Should fast-import quit early, writing fails with EPIPE; its exit code tells.
		this.#importer.stdin.on("error", () => {});
	}

	/**
	 * Creates the repository, unless it exists.
	 * @param dir where the repository goes
	 */
	static async init(dir: string): Promise<void> {
		A(!existsSync(dir) || existsSync(join(dir, ".git")), () => `${dir} is not a git repository; not importing into it`);
		// Unlike --initial-branch, this doesn't warn when the repository exists
		// already. Object IDs are SHA-1, as for HistoryCommit.files, whatever
		// git's default.
		await exec_file("git", ["-c", "init.defaultBranch=main", "init", "--quiet", "--object-format=sha1", dir]);
	}

	/**
	 * Creates the repository if needed. close() deletes the tags of snapshots
	 * that the history no longer has.
	 * @param dir where the repository goes
	 * @param identity author and committer of every commit, as "Name <email>"
	 * @param tags the tags of every commit that the history will have
	 * @returns a writer for the history's commits
	 */
	static async open(dir: string, identity: string, tags: readonly string[]): Promise<HistoryWriter> {
		await HistoryWriter.init(dir);
		const keep = new Set(tags);
		const { stdout } = await exec_file("git", ["-C", dir, "for-each-ref", "--format=%(refname:strip=2)", "refs/tags"]);
		const stale = stdout.split("\n").filter((tag) => tag !== "" && !keep.has(tag));
		return new HistoryWriter(dir, identity, stale);
	}

	/**
	 * @param commit the next commit, holding its whole tree
	 */
	async commit(commit: HistoryCommit): Promise<void> {
		A(Number.isInteger(commit.time) && commit.time >= 0, () => `${commit.tag}: commit time ${commit.time} is not whole seconds since the epoch`);
		const mark = ++this.#commits;
		const who  = `${this.#identity} ${commit.time} +0000`;
		const chunks = [
			Buffer.from(`commit refs/heads/main\nmark :${mark}\nauthor ${who}\ncommitter ${who}\n`),
			data_command(commit.message),
			Buffer.from("deleteall\n"),
		];
		for (const [path, content] of commit.files) {
			// fast-import takes these unquoted, except with a newline or a leading quote
			A(/^[^\n"][^\n]*$/.test(path), () => `${commit.tag}: path ${JSON.stringify(path)} needs quoting`);
			if (typeof content === "string") {
				chunks.push(Buffer.from(`M 100644 inline ${path}\n`), data_command(content));
			} else {
				A(/^[0-9a-f]{40}$/.test(content.blob), () => `${commit.tag}: ${path}: ${content.blob} is not a blob ID`);
				chunks.push(Buffer.from(`M 100644 ${content.blob} ${path}\n`));
			}
		}
		chunks.push(Buffer.from(`\nreset refs/tags/${commit.tag}\nfrom :${mark}\n\n`));
		if (!this.#importer.stdin.write(Buffer.concat(chunks))) {
			// Should fast-import quit instead of draining, close() says so.
			await Promise.race([once(this.#importer.stdin, "drain").catch(() => {}), this.#exited.catch(() => {})]);
		}
	}

	/**
	 * Waits for git to finish writing, deletes stale tags, checks out main,
	 * and drops the objects of the histories main had before.
	 * @returns the commit that main points at
	 */
	async close(): Promise<string> {
		this.#importer.stdin.end("done\n");
		const [code] = await this.#exited;
		A.eq(code, 0, () => `git fast-import into ${this.#dir} failed`);
		const stale = this.#stale;
		if (stale.length > 0) {
			log.info(`${this.#dir}: deleting the tags of ${stale.length} snapshots no longer in the history: ${stale.slice(0, 5).join(", ")}${stale.length > 5 ? ", ..." : ""}`);
			await exec_file("git", ["-C", this.#dir, "tag", "--delete", ...stale]);
		}
		// Rather than reset --hard, which would keep HEAD where someone left it, e.g. on an old version
		await exec_file("git", ["-C", this.#dir, "checkout", "--quiet", "--force", "main"]);
		// Each rewrite of main would otherwise stay reachable from the reflogs.
		await exec_file("git", ["-C", this.#dir, "reflog", "expire", "--expire=now", "refs/heads/main", "HEAD"]);
		await exec_file("git", ["-C", this.#dir, "gc", "--prune=now", "--quiet"]);
		const { stdout } = await exec_file("git", ["-C", this.#dir, "rev-parse", "--verify", "refs/heads/main^{commit}"]);
		return stdout.trim();
	}
}
