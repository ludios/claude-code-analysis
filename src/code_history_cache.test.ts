import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { load_cache, save_cache, SOURCES } from "./code_history_cache.ts";
import type { Cache } from "./code_history_cache.ts";

const dir = mkdtempSync(join(tmpdir(), "code-history-cache-test-"));
afterAll(() => {
	rmSync(dir, { recursive: true });
});

/**
 * @param repo a git repository
 * @param message the commit's message
 */
function commit(repo: string, message: string): void {
	execFileSync("git", ["-C", repo, "-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "--quiet", "--allow-empty", "-m", message]);
}

describe("SOURCES", () => {
	test("lists each module that build_code_history.ts imports, directly or not", () => {
		const found = new Set<string>();
		const queue = ["src/build_code_history.ts"];
		while (queue.length > 0) {
			const path = queue.pop()!;
			if (found.has(path)) {
				continue;
			}
			found.add(path);
			// Imports, and the worker that build_code_history.ts starts by URL
			for (const [, name] of readFileSync(path, "utf8").matchAll(/(?:from |new URL\()"\.\/([\w.]+\.ts)"/g)) {
				queue.push(`src/${name}`);
			}
		}
		expect(SOURCES.filter((path) => path.startsWith("src/")).toSorted()).toEqual([...found].toSorted());
	});
});

describe("the cache", () => {
	test("keeps what was saved, and the outputs only while main stays", async () => {
		const repo = join(dir, "repo");
		execFileSync("git", ["-c", "init.defaultBranch=main", "init", "--quiet", repo]);
		commit(repo, "first");
		const cache: Cache = {
			versions: ["1.0.0 a.vsix", "1.0.1 b.vsix"],
			tables:   new Map([["extension.js", {
				per_version:  [Int32Array.of(0, 1, 2), Int32Array.of(2, 0, 3, 1)],
				kinds:        ["var", "function", "param", "const"],
				top_level:    [true, true, false, true],
				export_names: [undefined, "activate", undefined, undefined],
				keys:         [["k0"], ["k1", "k1b"], ["k2"], ["k3"]],
			}]]),
			outputs: new Map([["b.vsix/extension.js", { input: "i", blob: "0".repeat(40), renamed: [[2, "p_2"]] }]]),
		};
		await save_cache(repo, cache);
		expect(await load_cache(repo)).toEqual(cache);

		commit(repo, "second");
		expect(await load_cache(repo)).toEqual({ ...cache, outputs: new Map() });
	});

	test("is empty where none was saved", async () => {
		const repo = join(dir, "empty");
		execFileSync("git", ["-c", "init.defaultBranch=main", "init", "--quiet", repo]);
		expect(await load_cache(repo)).toEqual({ versions: [], tables: new Map(), outputs: new Map() });
	});
});
