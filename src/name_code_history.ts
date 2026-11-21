// Asks Claude Sonnet to name the bindings of one version of the extension's
// bundles, for build_code_history.ts, and keeps the names in
// data/code_names.jsonl (see code_names.ts), so that each binding declared by
// the same code in any version gets its name without asking again.
//
// The bundle is shown to Claude in chunks of formatted code, with each binding
// named by a placeholder such as _123. Chunks go in order, a few at a time,
// and a chunk shows the names given so far, which, as a bundle puts the code
// that a module depends on before the module, are mostly those of what the
// chunk calls.
//
// Usage: name_code_history.ts VERSION BUDGET_USD [BUNDLE]
// e.g. BUNDLE webview/index.js names only that bundle. Naming the newest
// version names every binding that still exists; an older version adds names
// only for code that the newer ones don't have.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { configure, getConsoleSink, getLogger } from "@logtape/logtape";
import { Visitor } from "oxc-parser";
import { A } from "ayy";
import { append_names, load_names } from "./code_names.ts";
import { binding_keys, prepare } from "./code_matching.ts";
import { analyze, format_code, is_usable_name, parse, rename, resolve_names } from "./deminify.ts";
import type { Analysis, SourceType, Unit } from "./deminify.ts";
import { BUNDLES, load_versions, read_files } from "./extension_versions.ts";

const MODEL  = "claude-sonnet-5-5";
const EFFORT = "medium";
/** Size of a chunk of formatted code, in characters (about 25k tokens). */
const CHUNK_CHARS = 40_000;
/** Most bindings to ask about at once; with many more, Claude leaves some out. */
const CHUNK_BINDINGS = 400;
/** Requests to Claude at a time. */
const CONCURRENCY = 8;
/** Times to try a chunk before giving up on it. */
const ATTEMPTS = 2;
/** Most a request may cost, in USD, before Claude Code stops it. */
const MAX_REQUEST_USD = 2;
/** Budget held back for each request in flight, in USD: about the most that
 * one has cost. */
const RESERVE_USD = 0.3;
/** Strings longer than this, in characters, are shortened to it in prompts,
 * as a name hardly depends on the whole of a long string. */
const LONG_STRING = 160;
/** What each bundle is, for the prompt. */
const DESCRIPTIONS = new Map([
	["extension.js",     "the extension host's code, which runs in Node.js and connects VS Code with the Claude Code CLI"],
	["webview/index.js", "the code of the chat panel's webview, a React app bundled with libraries such as React, Monaco, KaTeX, and marked"],
]);
/** A placeholder name in the rendered code. */
const PLACEHOLDER = /(?<![\w$])_(\d+)(?![\w$])/g;
/** Environment variables of the Claude Code session running this script,
 * which would make the `claude` it starts act as part of that session. */
const SESSION_VARIABLE = /^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_PID|CLAUDE_EFFORT|CLAUDE_AGENT_SDK_VERSION|ANTHROPIC_DEFAULT_MODEL)$/;
const NAMES_SCHEMA = {
	type:                 "object",
	properties:           { names: { type: "object", additionalProperties: { type: "string" } } },
	required:             ["names"],
	additionalProperties: false,
};

const log = getLogger(["name-code-history"]);

/** A stretch of a rendered bundle, and the placeholders declared in it. */
interface Chunk {
	start: number;
	end: number;
	/** Bindings declared in the chunk that have no name yet. */
	bindings: number[];
}

/** What a request to Claude cost, as Claude Code reports it. */
interface Spend {
	usd: number;
	input_tokens: number;
	output_tokens: number;
}

/**
 * @param description what the bundle is
 * @returns the system prompt
 */
function system_prompt(description: string): string {
	return [
		"You name the bindings of JavaScript code whose names a minifier removed.",
		`The code is part of a bundle of the Claude Code extension for VS Code: ${description}.`,
		"Each function, class, variable, parameter, and private class field (#name) declared in the code is shown with a placeholder name: an underscore and a number, such as _123.",
		"Some bindings declared elsewhere in the bundle are placeholders too, and the rest have names already.",
		"Property names, strings, and globals are as in the original.",
		"",
		"For each placeholder that the request lists, give the name that the original source most likely used, judging by what the code does with the binding.",
		"Follow JavaScript conventions: camelCase for functions, variables, and parameters; PascalCase for classes and React components; UPPER_SNAKE_CASE for module-level constants with fixed values.",
		"Where the code is from a library you recognize (such as React, Monaco, KaTeX, marked, zod, or axios), use the library's own names.",
		"A name must be a valid JavaScript identifier that is not a reserved word; give private fields their name without the #.",
		"Short names such as i are fine where the original likely had them, such as for loop counters.",
		"Different bindings may get the same name.",
		"",
		"Reply with a JSON object whose \"names\" maps each listed placeholder, such as \"_123\", to its name.",
	].join("\n");
}

/**
 * @param text formatted code
 * @param units the text's units
 * @param position an offset in the text
 * @returns [start, end] of the lines of the unit holding that offset
 */
function unit_lines(text: string, units: readonly Unit[], position: number): [number, number] {
	let low = 0;
	let high = units.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (units[mid]!.end <= position) {
			low = mid + 1;
		} else {
			high = mid;
		}
	}
	const unit = units[low]!;
	A(unit.start <= position, () => `offset ${position} is in no unit`);
	const end = text.indexOf("\n", unit.end);
	return [text.lastIndexOf("\n", unit.start) + 1, end === -1 ? text.length : end + 1];
}

/**
 * @param text formatted code
 * @param units the text's units
 * @param declared_at for each binding, where the text declares it
 * @param unnamed whether each binding has no name yet
 * @returns the text cut into chunks of about CHUNK_CHARS characters or
 * CHUNK_BINDINGS unnamed bindings, whichever comes first, each holding at
 * least one unnamed binding; cut before top-level statements where it can be,
 * otherwise before ever less indented lines; and each cut down to the units
 * that its unnamed bindings are in, so that code named already isn't sent
 * again in full
 */
function chunks_of(text: string, units: readonly Unit[], declared_at: Int32Array, unnamed: (id: number) => boolean): Chunk[] {
	const order = Array.from(declared_at.keys()).filter(unnamed).toSorted((a, b) => declared_at[a]! - declared_at[b]!);
	const chunks: Chunk[] = [];
	let chunk: Chunk = { start: 0, end: text.length, bindings: [] };
	let next = 0;
	for (let at = text.indexOf("\n") + 1; at > 0 && at < text.length; at = text.indexOf("\n", at) + 1) {
		while (next < order.length && declared_at[order[next]!]! < at) {
			chunk.bindings.push(order[next++]!);
		}
		const fullness = Math.max((at - chunk.start) / CHUNK_CHARS, chunk.bindings.length / CHUNK_BINDINGS);
		const [indent, closer] = /^(\t*)([}\])]?)/.exec(text.slice(at, at + 64))!.slice(1) as [string, string];
		if (fullness >= 1 && closer === "" && indent.length <= Math.floor(fullness) - 1) {
			chunks.push({ ...chunk, end: at });
			chunk = { start: at, end: text.length, bindings: [] };
		}
	}
	chunk.bindings.push(...order.slice(next));
	chunks.push(chunk);
	return chunks.filter((candidate) => candidate.bindings.length > 0).map((candidate) => ({
		start:    Math.max(candidate.start, unit_lines(text, units, declared_at[candidate.bindings[0]!]!)[0]),
		end:      Math.min(candidate.end, unit_lines(text, units, declared_at[candidate.bindings.at(-1)!]!)[1]),
		bindings: candidate.bindings,
	}));
}

/**
 * @param text rendered code
 * @param source_type how the host runs it
 * @param path its path, for error messages
 * @returns [start, end] of the contents of each string and template literal
 * part longer than LONG_STRING, in order
 */
function long_strings(text: string, source_type: SourceType, path: string): [number, number][] {
	const ranges: [number, number][] = [];
	new Visitor({
		Literal(node) {
			// Without its quotes
			if (typeof node.value === "string" && node.end - node.start - 2 > LONG_STRING) {
				ranges.push([node.start + 1, node.end - 1]);
			}
		},
		TemplateElement(node) {
			if (node.end - node.start > LONG_STRING) {
				ranges.push([node.start, node.end]);
			}
		},
	}).visit(parse(text, source_type, path));
	return ranges.toSorted((a, b) => a[0] - b[0]);
}

/**
 * @param text rendered code
 * @param start start of a chunk of it
 * @param end end of the chunk
 * @param long see long_strings
 * @returns the chunk, with each long string in it cut short
 */
function shortened(text: string, start: number, end: number, long: readonly [number, number][]): string {
	const parts: string[] = [];
	let at = start;
	for (const [from, to] of long) {
		if (from >= at && to <= end) {
			// Not cutting a surrogate pair, or the backslash of an escape, in two
			let keep = from + LONG_STRING;
			while (/[\\\uD800-\uDBFF]/.test(text[keep - 1]!)) {
				keep--;
			}
			parts.push(text.slice(at, keep), `…(${to - keep} more characters)`);
			at = to;
		}
	}
	parts.push(text.slice(at, end));
	return parts.join("");
}

/**
 * @param name a name Claude gave
 * @returns the name, with "_" after a reserved word, e.g. "default_"; or
 * undefined if it isn't an identifier, or is a placeholder
 */
function usable(name: string | undefined): string | undefined {
	if (name === undefined || !/^[A-Za-z_$][\w$]*$/.test(name) || /^_\d+$/.test(name)) {
		return undefined;
	}
	return is_usable_name(name) ? name : `${name}_`;
}

/**
 * @param system the system prompt
 * @param prompt the request
 * @returns the names Claude gave, by placeholder, and what the request cost
 */
async function ask_claude(system: string, prompt: string): Promise<{ names: Record<string, string>, spend: Spend }> {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !SESSION_VARIABLE.test(key)));
	const child = spawn("claude", [
		"-p",
		"--model", MODEL,
		"--effort", EFFORT,
		"--tools", "",
		"--strict-mcp-config",
		"--setting-sources", "",
		"--no-session-persistence",
		"--max-budget-usd", String(MAX_REQUEST_USD),
		"--output-format", "json",
		"--system-prompt", system,
		"--json-schema", JSON.stringify(NAMES_SCHEMA),
	], { env, stdio: ["pipe", "pipe", "inherit"] });
	const stdout: Buffer[] = [];
	child.stdout.on("data", (data: Buffer) => stdout.push(data));
	child.stdin.end(prompt);
	const [code] = await once(child, "close") as [number | null];
	A.eq(code, 0, () => `claude exited with ${code}: ${Buffer.concat(stdout).toString().slice(0, 500)}`);
	const result = JSON.parse(Buffer.concat(stdout).toString()) as {
		is_error: boolean;
		structured_output?: { names: Record<string, string> };
		total_cost_usd: number;
		usage: { input_tokens: number, cache_creation_input_tokens: number, cache_read_input_tokens: number, output_tokens: number };
	};
	A(!result.is_error && result.structured_output !== undefined, () => `claude gave no names: ${JSON.stringify(result).slice(0, 500)}`);
	const usage = result.usage;
	return {
		names: result.structured_output.names,
		spend: {
			usd:           result.total_cost_usd,
			input_tokens:  usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens,
			output_tokens: usage.output_tokens,
		},
	};
}

/**
 * Names the unnamed bindings of one bundle.
 * @param path the bundle's path in the extension
 * @param analysis its analysis
 * @param names every name so far, by binding key, which this extends
 * @param budget USD left to spend, which this lowers
 * @returns whether the budget ran out
 */
async function name_bundle(path: string, analysis: Analysis, names: Map<string, string>, budget: { usd: number }): Promise<boolean> {
	const keys = binding_keys(prepare(analysis));
	const name_of = (id: number) => names.get(keys[id]!) ?? analysis.export_names.get(id);
	const placeholders = analysis.bindings.map((_, id) => `_${id}`);
	const resolved = resolve_names(analysis, placeholders, placeholders.map(() => true));
	A(resolved.every((name, id) => name === placeholders[id]), () => `${path}: a placeholder is a global's name`);
	const text = await format_code(rename(analysis, placeholders), path);
	// Where the rendered text declares each binding
	const declared_at = new Int32Array(analysis.bindings.length).fill(-1);
	const rendered = analyze(text, analysis.source_type, `${path} (rendered)`);
	for (const binding of rendered.bindings) {
		declared_at[Number(binding.name.slice(1))] = binding.declared_at;
	}
	A(!declared_at.includes(-1), () => `${path}: a binding lost its placeholder`);
	const long   = long_strings(text, analysis.source_type, path);
	const chunks = chunks_of(text, rendered.units, declared_at, (id) => name_of(id) === undefined);
	const unnamed = chunks.reduce((sum, chunk) => sum + chunk.bindings.length, 0);
	log.info(`${path}: ${unnamed} of ${analysis.bindings.length} bindings to name, in ${chunks.length} chunks`);

	const system = system_prompt(DESCRIPTIONS.get(path)!);
	let next = 0;
	let named = 0;
	let in_flight = 0;
	const work = async () => {
		while (next < chunks.length && budget.usd - (in_flight * RESERVE_USD) > 0) {
			const c = next++;
			const chunk = chunks[c]!;
			const own = new Set(chunk.bindings);
			// Show the names given so far, except those this chunk is to give.
			const code = shortened(text, chunk.start, chunk.end, long).replace(PLACEHOLDER, (placeholder, id: string) =>
				own.has(Number(id)) ? placeholder : (name_of(Number(id)) ?? placeholder));
			const prompt = `Name these placeholders: ${chunk.bindings.map((id) => `_${id}`).join(", ")}\n\n\`\`\`js\n${code}\`\`\`\n`;
			in_flight++;
			for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
				try {
					const started = performance.now();
					const { names: given, spend } = await ask_claude(system, prompt).finally(() => {
						in_flight--;
					});
					budget.usd -= spend.usd;
					const entries: [string, string][] = [];
					for (const id of chunk.bindings) {
						const name = usable(given[`_${id}`]);
						if (name !== undefined) {
							entries.push([keys[id]!, name]);
							names.set(keys[id]!, name);
						}
					}
					await append_names(entries);
					named += entries.length;
					log.info(`${path} chunk ${c + 1}/${chunks.length}: named ${entries.length} of ${chunk.bindings.length}, ${spend.input_tokens} tokens in, ${spend.output_tokens} out, $${spend.usd.toFixed(3)}, ${Math.round((performance.now() - started) / 1000)} s; $${budget.usd.toFixed(2)} left`);
					break;
				} catch (error) {
					log.warn(`${path} chunk ${c + 1}: attempt ${attempt} failed: ${String(error)}`);
					if (attempt < ATTEMPTS) {
						in_flight++;
					}
				}
			}
		}
	};
	await Promise.all(Array.from({ length: CONCURRENCY }, work));
	log.info(`${path}: named ${named} of ${unnamed}`);
	return next < chunks.length;
}

async function main(): Promise<void> {
	await configure({
		sinks:   { console: getConsoleSink() },
		loggers: [
			{ category: "name-code-history", sinks: ["console"], lowestLevel: "info" },
			{ category: ["logtape", "meta"], sinks: ["console"], lowestLevel: "warning" },
		],
	});
	const [wanted_version, budget_arg, only] = process.argv.slice(2);
	A(wanted_version !== undefined && budget_arg !== undefined, "usage: name_code_history.ts VERSION BUDGET_USD [BUNDLE]");
	A(only === undefined || BUNDLES.has(only), () => `no bundle ${only}`);
	const budget = { usd: Number(budget_arg) };
	A(Number.isFinite(budget.usd) && budget.usd > 0, () => `bad budget ${budget_arg}`);
	const version = (await load_versions()).find((candidate) => candidate.version === wanted_version);
	A(version !== undefined, () => `no version ${wanted_version}`);
	const files = await read_files(version);
	const names = await load_names();
	for (const [path, source_type] of BUNDLES) {
		const code = files.get(path);
		if (code === undefined || (only !== undefined && path !== only)) {
			continue;
		}
		if (await name_bundle(path, analyze(code, source_type, `${version.version}/${path}`), names, budget)) {
			log.warn("budget spent; stopping");
			break;
		}
	}
}

await main();
