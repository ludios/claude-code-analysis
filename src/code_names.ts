// The names that Claude gave the bindings of the extension's bundles, kept
// in data/code_names.jsonl by each binding's key (see binding_keys in
// code_matching.ts), which depends only on the code declaring the binding.
// A change to how code_matching.ts canonicalizes code changes the keys, so
// that the file's keys need recomputing with it.

import { appendFile, readFile } from "node:fs/promises";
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
	const lines = jsonl.split("\n");
	if (lines.at(-1) !== "") {
		// Cut short by a run that stopped while appending
		log.warn(`${NAMES_JSONL}: ignoring its last line, which has no newline: ${JSON.stringify(lines.at(-1)!.slice(0, 200))}`);
	}
	const names = new Map<string, string>();
	for (const [i, line] of lines.slice(0, -1).entries()) {
		const row = JSON.parse(line) as NameRow;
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
	await appendFile(NAMES_JSONL, entries.map(([key, name]) => `${JSON.stringify({ key, name })}\n`).join(""));
}
