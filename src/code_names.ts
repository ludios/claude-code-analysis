// The names that Claude gave the bindings of the extension's bundles, kept
// in data/code_names.jsonl by each binding's key (see binding_keys in
// code_matching.ts), which depends only on the code declaring the binding.
// A change to how code_matching.ts canonicalizes code changes the keys, so
// that the file's keys need recomputing with it.

import { appendFile, readFile } from "node:fs/promises";
import { A } from "ayy";
import { is_usable_name } from "./deminify.ts";

const NAMES_JSONL = "data/code_names.jsonl";

/** One line of data/code_names.jsonl. */
interface NameRow {
	key: string;
	name: string;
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
	for (const line of jsonl.split("\n")) {
		if (line === "") {
			continue;
		}
		const row = JSON.parse(line) as NameRow;
		A(is_usable_name(row.name), () => `${NAMES_JSONL}: unusable name ${JSON.stringify(row.name)}`);
		names.set(row.key, row.name);
	}
	return names;
}

/**
 * @param entries [key, name] for each newly named binding
 */
export async function append_names(entries: readonly [string, string][]): Promise<void> {
	for (const [, name] of entries) {
		A(is_usable_name(name), () => `unusable name ${JSON.stringify(name)}`);
	}
	await appendFile(NAMES_JSONL, entries.map(([key, name]) => `${JSON.stringify({ key, name })}\n`).join(""));
}
