import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { ZipReader } from "./zip.ts";

const dir = mkdtempSync(join(tmpdir(), "zip-test-"));
afterAll(() => {
	rmSync(dir, { recursive: true });
});

/** Files to archive, by path: one compressible, one not, and an empty one. */
const FILES = new Map([
	["a/text.js", "var a = 1;\n".repeat(10000)],
	["a/b/random.txt", Array.from({ length: 5000 }, (_, i) => ((i * 7919) % 65536).toString(36)).join("")],
	["empty.md", ""],
]);

/**
 * @param name the archive's file name
 * @param options extra options for zip(1), e.g. "-0" to store without compressing
 * @param comment the archive's comment, if any
 * @returns the archive's path
 */
function make_zip(name: string, options: string[], comment?: string): string {
	for (const [path, text] of FILES) {
		execFileSync("mkdir", ["-p", join(dir, "files", path, "..")]);
		writeFileSync(join(dir, "files", path), text);
	}
	const zip = join(dir, name);
	execFileSync("zip", ["-q", "-r", ...options, zip, "."], { cwd: join(dir, "files") });
	if (comment !== undefined) {
		execFileSync("zip", ["-q", "-z", zip], { input: comment });
	}
	return zip;
}

describe("ZipReader", () => {
	test.each([
		["deflated entries", "deflated.zip", []],
		["stored entries", "stored.zip", ["-0"]],
	])("reads %s", async (_, name, options) => {
		const zip = await ZipReader.open(make_zip(name, options));
		try {
			expect(zip.paths().filter((path) => !path.endsWith("/")).toSorted()).toEqual([...FILES.keys()].toSorted());
			for (const [path, text] of FILES) {
				expect((await zip.read(path)).toString("utf8")).toBe(text);
				expect(zip.size(path)).toBe(Buffer.byteLength(text));
			}
			expect(zip.size("missing")).toBeUndefined();
			await expect(zip.read("missing")).rejects.toThrow(/no entry missing/);
		} finally {
			await zip.close();
		}
	});

	test("finds the directory of an archive whose comment holds the end record's signature", async () => {
		const zip = await ZipReader.open(make_zip("comment.zip", [], "a comment with PK\x05\x06 in it, and more than 18 bytes after it"));
		try {
			expect((await zip.read("a/text.js")).toString("utf8")).toBe(FILES.get("a/text.js"));
		} finally {
			await zip.close();
		}
	});

	test("refuses a file that isn't a zip archive", async () => {
		const path = join(dir, "not.zip");
		writeFileSync(path, "not a zip archive");
		await expect(ZipReader.open(path)).rejects.toThrow(/no end of central directory record/);
	});
});
