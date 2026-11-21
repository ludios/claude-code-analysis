// The names that Claude gave the bindings of the extension's bundles, kept
// in data/code_names.jsonl by each binding's key (see binding_keys in
// code_matching.ts), which depends only on the code declaring the binding.
// A change to how code_matching.ts canonicalizes code changes the keys, so
// that the file's keys need recomputing with it.

import { appendFile, open, readFile } from "node:fs/promises";
import { getLogger } from "@logtape/logtape";
import { A } from "ayy";
import { is_identifier, is_usable_name } from "./deminify.ts";

const NAMES_JSONL = "data/code_names.jsonl";

const log = getLogger(["code-names"]);

/** One line of data/code_names.jsonl. */
interface NameRow {
	key: string;
	name: string;
}

/**
 * @param name a name Claude gave
 * @returns the name, with "_" after a name that can't name a binding, e.g.
 * "default_" or "undefined_"; or undefined if it isn't an identifier, or is
 * a placeholder such as "_123"
 */
export function normalized_name(name: string): string | undefined {
	if (!is_identifier(name) || /^_\d+$/.test(name)) {
		return undefined;
	}
	return is_usable_name(name) ? name : `${name}_`;
}

/**
 * @returns each named binding's name, by its key; where a key appears more
 * than once, its last name
 */
export async function load_names(): Promise<Map<string, string>> {
	let jsonl = "";
	try {
		jsonl = await readFile(NAMES_JSONL, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
	}
	const names = new Map<string, string>();
	for (const [i, line] of jsonl.split("\n").entries()) {
		if (line === "") {
			continue;
		}
		let row: NameRow;
		try {
			row = JSON.parse(line) as NameRow;
		} catch {
			// A line that a run stopped while appending cut short
			log.warn(`${NAMES_JSONL}:${i + 1}: ignoring a line that isn't JSON: ${JSON.stringify(line.slice(0, 200))}`);
			continue;
		}
		A.eq(typeof row.key, "string", () => `${NAMES_JSONL}:${i + 1}: key is not a string`);
		A.eq(typeof row.name, "string", () => `${NAMES_JSONL}:${i + 1}: name is not a string`);
		const name = normalized_name(row.name);
		A(name !== undefined, () => `${NAMES_JSONL}:${i + 1}: ${JSON.stringify(row.name)} is not an identifier`);
		names.set(row.key, name);
	}
	return names;
}

/**
 * @param entries [key, name] for each newly named binding, each name as
 * normalized_name returns it
 */
export async function append_names(entries: readonly [string, string][]): Promise<void> {
	for (const [, name] of entries) {
		A.eq(normalized_name(name), name, () => `${JSON.stringify(name)} is not a normalized name`);
	}
	// After a line that a stopped run cut short, which load_names ignores, start a new line.
	let separator = "";
	try {
		const handle = await open(NAMES_JSONL, "r");
		try {
			const { size } = await handle.stat();
			const last = Buffer.alloc(1);
			if (size > 0 && (await handle.read(last, 0, 1, size - 1)).bytesRead === 1 && last[0] !== 0x0a) {
				separator = "\n";
			}
		} finally {
			await handle.close();
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw error;
		}
	}
	await appendFile(NAMES_JSONL, separator + entries.map(([key, name]) => `${JSON.stringify({ key, name })}\n`).join(""));
}
