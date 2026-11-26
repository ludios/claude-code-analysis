// Asks Claude Sonnet to name the bindings of one version of the extension's
// bundles, for build_code_history.ts, and keeps the names in
// data/code_names.jsonl (see code_names.ts), so that each binding declared by
// the same code in any version gets its name without asking again.
//
// The bundle is shown to Claude in chunks of formatted code, with each binding
// named by a placeholder such as _123 (or __123, where the bundle uses a
// global named like _123). Chunks go in order, a few at a time,
// and a chunk shows the names given so far, which, as a bundle puts the code
// that a module depends on before the module, are mostly those of what the
// chunk calls. Bindings that Claude leaves out get a second round.
//
// Usage: name_code_history.ts VERSION BUDGET_USD [BUNDLE]
// e.g. BUNDLE webview/index.js names only that bundle. BUDGET_USD 0 only says
// what would be asked, without asking. Spending can exceed
// BUDGET_USD by about RESERVE_USD for each request in flight when it runs
// out. Naming the newest version names every binding that still exists.
// Name only new releases after that: naming an older version can rename,
// in every version, a binding that has a name already (see
// build_code_history.ts).

import { spawn } from "node:child_process";
import { once } from "node:events";
import { configure, getConsoleSink, getLogger } from "@logtape/logtape";
import { Visitor } from "oxc-parser";
import type { Program } from "oxc-parser";
import { A } from "ayy";
import { append_names, load_names, normalized_name } from "./code_names.ts";
import { binding_keys, prepare, unit_at, unit_index } from "./code_matching.ts";
import { analyze, format_code, is_usable_name, parse, rename, resolve_names } from "./deminify.ts";
import type { Analysis, Unit } from "./deminify.ts";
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
/** Rounds of chunks; each round after the first asks about the bindings
 * that Claude left out. */
const ROUNDS = 2;
/** Most a request may cost, in USD, before Claude Code stops it. */
const MAX_REQUEST_USD = 2;
/** Budget held back for each request in flight, in USD: about the most that
 * one has cost. It is also what a failed request counts as costing when
 * Claude Code doesn't say. */
const RESERVE_USD = 0.3;
/** How long a request may take before it is stopped. */
const REQUEST_TIMEOUT_MS = 15 * 60_000;
/** Strings longer than this, in characters, are shortened to it in prompts,
 * as a name hardly depends on the whole of a long string. */
const LONG_STRING = 160;
/** What each bundle is, for the prompt. */
const DESCRIPTIONS = new Map([
	["extension.js",      "the extension host's code, which runs in Node.js and connects VS Code with the Claude Code CLI"],
	["webview/index.js",  "the code of the chat panel's webview, a React app bundled with libraries such as React and react-markdown"],
	["webview/monaco.js", "the Monaco code editor, bundled as a module that the chat panel's webview imports when it first uses Monaco, e.g. to highlight code"],
	["webview/math.js",   "KaTeX, micromark's extension for math between dollar signs, and hast-util-from-html-isomorphic, bundled as a module that the chat panel's webview imports soon after it starts, if math rendering is on"],
]);
/**
 * @param prefix the placeholders' prefix, e.g. "_"
 * @returns a pattern for a placeholder name in the rendered code, not a
 * property name after a dot, capturing its number
 */
function placeholder_pattern(prefix: string): RegExp {
	return new RegExp(`(?<![\\w$.])${prefix}(\\d+)(?![\\w$])`, "g");
}

/**
 * @param analysis a bundle's analysis
 * @returns underscores that, followed by a number, name no global of the bundle
 */
function placeholder_prefix(analysis: Analysis): string {
	const globals = analysis.scopes[0]!.free_names;
	let prefix = "_";
	while (globals.some((name) => new RegExp(`^${prefix}\\d+$`).test(name))) {
		prefix += "_";
	}
	return prefix;
}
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

/** What a request to Claude cost, as Claude Code reports it. */
interface Spend {
	usd: number;
	input_tokens: number;
	output_tokens: number;
}

/** A failed request to Claude, with what it cost if Claude Code said. */
class ClaudeError extends Error {
	readonly spend: Spend | undefined;
	/** Whether it stopped at its cost cap, so that trying it again would too. */
	readonly capped: boolean;

	/**
	 * @param message what went wrong
	 * @param spend what the request cost, if known
	 * @param capped whether it stopped at its cost cap
	 */
	constructor(message: string, spend: Spend | undefined, capped: boolean) {
		super(message);
		this.name   = "ClaudeError";
		this.spend  = spend;
		this.capped = capped;
	}
}

/** A stretch of a rendered bundle to show Claude, and the bindings to ask about. */
interface Chunk {
	start: number;
	end: number;
	/** Bindings declared in the chunk that have no name yet. */
	bindings: number[];
}

/** A bundle rendered with placeholders, and where its code is. */
interface Rendered {
	text: string;
	units: readonly Unit[];
	/** For each binding, where the text declares it. */
	declared_at: Int32Array;
	/** For each binding, where the text names it. */
	starts: number[][];
	/** [start, end] of the contents of each string and template literal part
	 * longer than LONG_STRING, in order. */
	long_strings: [number, number][];
	/** [start, end] of each template literal not inside another, in order;
	 * lines inside one start at column 0 without being statements. */
	templates: [number, number][];
}

/**
 * @param description what the bundle is
 * @param prefix the placeholders' prefix, e.g. "_"
 * @returns the system prompt
 */
function system_prompt(description: string, prefix: string): string {
	return [
		"You name the bindings of JavaScript code whose names a minifier removed.",
		`The code is part of a bundle of the Claude Code extension for VS Code: ${description}.`,
		`Each function, class, variable, parameter, and private class field (#name) declared in the code is shown with a placeholder name: ${prefix === "_" ? "an underscore" : `${prefix.length} underscores`} and a number, such as ${prefix}123.`,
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
		`Reply with a JSON object whose "names" maps each listed placeholder, such as "${prefix}123", to its name.`,
	].join("\n");
}

/**
 * @param program the syntax tree of rendered code
 * @returns where its long strings and its template literals are (see Rendered)
 */
function literals(program: Program): Pick<Rendered, "long_strings" | "templates"> {
	const long_strings: [number, number][] = [];
	const templates: [number, number][] = [];
	new Visitor({
		Literal(node) {
			// Without its quotes
			if (typeof node.value === "string" && node.end - node.start - 2 > LONG_STRING) {
				long_strings.push([node.start + 1, node.end - 1]);
			}
		},
		TemplateElement(node) {
			if (node.end - node.start > LONG_STRING) {
				long_strings.push([node.start, node.end]);
			}
		},
		TemplateLiteral(node) {
			templates.push([node.start, node.end]);
		},
	}).visit(program);
	const outermost: [number, number][] = [];
	for (const range of templates.toSorted((a, b) => a[0] - b[0])) {
		if (outermost.length === 0 || range[0] >= outermost.at(-1)![1]) {
			outermost.push(range);
		}
	}
	return { long_strings: long_strings.toSorted((a, b) => a[0] - b[0]), templates: outermost };
}

/**
 * @param analysis a bundle's analysis
 * @param path its path in the extension
 * @param prefix the placeholders' prefix, e.g. "_"
 * @returns the bundle with each binding named by the prefix and its index, formatted
 */
async function render(analysis: Analysis, path: string, prefix: string): Promise<Rendered> {
	// A fixed binding keeps its name (see Analysis.fixed).
	const placeholders = analysis.bindings.map((binding, id) => analysis.fixed.has(id) ? binding.name : `${prefix}${id}`);
	const resolved = resolve_names(analysis, placeholders, placeholders.map(() => true));
	A(resolved.every((name, id) => name === placeholders[id]), () => `${path}: a placeholder is a global's name`);
	const text = await format_code(rename(analysis, placeholders), path);
	const program  = parse(text, analysis.source_type, `${path} (rendered)`);
	const rendered = analyze(text, analysis.source_type, `${path} (rendered)`, program);
	const id_of = new Map(placeholders.map((name, id) => [name, id]));
	const declared_at = new Int32Array(analysis.bindings.length).fill(-1);
	const starts: number[][] = analysis.bindings.map(() => []);
	for (const binding of rendered.bindings) {
		const id = id_of.get(binding.name);
		A(id !== undefined, () => `${path}: the rendered code has a binding ${binding.name}`);
		declared_at[id] = binding.declared_at;
		starts[id] = binding.starts;
	}
	A(!declared_at.includes(-1), () => `${path}: a binding lost its placeholder`);
	const { long_strings, templates } = literals(program);
	return { text, units: rendered.units, declared_at, starts, long_strings, templates };
}

/**
 * @param ranges disjoint ranges, in order
 * @param position an offset
 * @returns whether a range holds the offset (past its start)
 */
function inside(ranges: readonly [number, number][], position: number): boolean {
	let low = 0;
	let high = ranges.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (ranges[mid]![0] < position) {
			low = mid + 1;
		} else {
			high = mid;
		}
	}
	return low > 0 && position < ranges[low - 1]![1];
}

/**
 * @param rendered the rendered bundle
 * @param position an offset in its text
 * @returns [start, end] of the lines of the unit holding that offset
 */
function unit_lines(rendered: Rendered, position: number): [number, number] {
	const { text, units } = rendered;
	const unit = units[unit_at(units, position)]!;
	const end = text.indexOf("\n", unit.end);
	return [text.lastIndexOf("\n", unit.start) + 1, end === -1 ? text.length : end + 1];
}

/**
 * @param rendered the rendered bundle
 * @param wanted the bindings to ask about, in order of where they are declared
 * @returns the text cut into chunks of about CHUNK_CHARS characters or
 * CHUNK_BINDINGS bindings to ask about, whichever comes first, each holding
 * at least one; cut before top-level statements where it can be, otherwise
 * before ever less indented lines, but not inside template literals; and each
 * cut down to the lines of the units from the first to the last place its
 * bindings are named, so that a rerun doesn't send named code again in full
 */
function chunks_of(rendered: Rendered, wanted: readonly number[]): Chunk[] {
	const { text, declared_at } = rendered;
	const chunks: Chunk[] = [];
	let chunk: Chunk = { start: 0, end: text.length, bindings: [] };
	let next = 0;
	for (let at = text.indexOf("\n") + 1; at > 0 && at < text.length; at = text.indexOf("\n", at) + 1) {
		while (next < wanted.length && declared_at[wanted[next]!]! < at) {
			chunk.bindings.push(wanted[next++]!);
		}
		const fullness = Math.max((at - chunk.start) / CHUNK_CHARS, chunk.bindings.length / CHUNK_BINDINGS);
		const [indent, closer] = /^(\t*)([}\])]?)/.exec(text.slice(at, at + 64))!.slice(1) as [string, string];
		if (fullness >= 1 && closer === "" && indent.length <= Math.floor(fullness) - 1 && !inside(rendered.templates, at)) {
			chunks.push({ ...chunk, end: at });
			chunk = { start: at, end: text.length, bindings: [] };
		}
	}
	chunk.bindings.push(...wanted.slice(next));
	chunks.push(chunk);
	return chunks.filter((candidate) => candidate.bindings.length > 0).map((candidate) => {
		let [first, last] = [Infinity, -Infinity];
		for (const id of candidate.bindings) {
			for (const start of rendered.starts[id]!) {
				if (start >= candidate.start && start < candidate.end) {
					[first, last] = [Math.min(first, start), Math.max(last, start)];
				}
			}
		}
		return {
			start:    Math.max(candidate.start, unit_lines(rendered, first)[0]),
			end:      Math.min(candidate.end, unit_lines(rendered, last)[1]),
			bindings: candidate.bindings,
		};
	});
}

/**
 * @param rendered the rendered bundle
 * @param chunk a chunk of it
 * @returns the chunk's code, with each long string in it cut short, and
 * where it starts among a declaration's declarators, a note of the kind
 */
function chunk_code(rendered: Rendered, chunk: Chunk): string {
	const { text, long_strings } = rendered;
	const indent = /^\t*/.exec(text.slice(chunk.start, chunk.start + 64))![0].length;
	const unit = rendered.units[unit_index(rendered.units, chunk.start + indent)];
	// An indented line that starts a declarator is one of a declaration's later ones.
	const parts = indent > 0 && unit?.start === chunk.start + indent && unit.prefix !== "" ? [`// ...declarators of a \`${unit.prefix}\` declaration:\n`] : [];
	let at = chunk.start;
	for (const [from, to] of long_strings) {
		if (from >= at && to <= chunk.end) {
			// Not cutting a surrogate pair, or the backslash of an escape, in two
			let keep = from + LONG_STRING;
			while (/[\\\uD800-\uDBFF]/.test(text[keep - 1]!)) {
				keep--;
			}
			parts.push(text.slice(at, keep), `…(${to - keep} more characters)`);
			at = to;
		}
	}
	parts.push(text.slice(at, chunk.end));
	return parts.join("");
}

/**
 * @param code code to put in a Markdown code block
 * @returns a fence longer than any run of backticks in the code
 */
function fence_for(code: string): string {
	return "`".repeat(Math.max(3, ...(code.match(/`+/g) ?? []).map((run) => run.length + 1)));
}

/**
 * @param stdout what `claude -p --output-format json` printed
 * @returns the parsed result, or undefined if it isn't JSON
 */
function parse_result(stdout: string): { is_error?: boolean, subtype?: string, structured_output?: { names: Record<string, string> } | null, total_cost_usd?: number, usage?: Record<string, number> } | undefined {
	try {
		return JSON.parse(stdout) as ReturnType<typeof parse_result>;
	} catch {
		return undefined;
	}
}

/**
 * @param system the system prompt
 * @param prompt the request
 * @param max_usd most the request may cost
 * @returns the names Claude gave, by placeholder, and what the request cost;
 * throws ClaudeError
 */
async function ask_claude(system: string, prompt: string, max_usd: number): Promise<{ names: Record<string, string>, spend: Spend }> {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !SESSION_VARIABLE.test(key)));
	const child = spawn("claude", [
		"-p",
		"--model", MODEL,
		"--effort", EFFORT,
		"--tools", "",
		"--strict-mcp-config",
		"--setting-sources", "",
		"--no-session-persistence",
		"--max-budget-usd", max_usd.toFixed(2),
		"--output-format", "json",
		"--system-prompt", system,
		"--json-schema", JSON.stringify(NAMES_SCHEMA),
	], { env, stdio: ["pipe", "pipe", "inherit"], timeout: REQUEST_TIMEOUT_MS, killSignal: "SIGKILL" });
	const stdout: Buffer[] = [];
	child.stdout.on("data", (data: Buffer) => stdout.push(data));
	// Should claude quit before reading the prompt, writing fails with EPIPE; its exit code tells.
	child.stdin.on("error", () => {});
	child.stdin.end(prompt);
	const [code, signal] = await once(child, "close") as [number | null, NodeJS.Signals | null];
	const text = Buffer.concat(stdout).toString();
	const result = parse_result(text);
	const usage = result?.usage ?? {};
	const cost = result?.total_cost_usd;
	const spend: Spend | undefined = typeof cost !== "number" || !Number.isFinite(cost) || cost < 0 ? undefined : {
		usd:           cost,
		input_tokens:  (usage["input_tokens"] ?? 0) + (usage["cache_creation_input_tokens"] ?? 0) + (usage["cache_read_input_tokens"] ?? 0),
		output_tokens: usage["output_tokens"] ?? 0,
	};
	const problem =
		code !== 0 ? `claude exited with ${code ?? signal}`
		: result === undefined ? "claude printed no JSON"
		: result.is_error !== false ? `claude reported an error (${result.subtype ?? "no subtype"})`
		: typeof result.structured_output?.names !== "object" ? "claude gave no names"
		: spend === undefined ? "claude reported no cost"
		: undefined;
	if (problem !== undefined) {
		const capped = spend !== undefined && spend.usd >= 0.9 * max_usd;
		throw new ClaudeError(`${problem}: ${text.slice(0, 500)}`, spend, capped);
	}
	return { names: result!.structured_output!.names, spend: spend! };
}

/** Names the unnamed bindings of one bundle; the state its requests share. */
class BundleNamer {
	readonly #path: string;
	readonly #analysis: Analysis;
	/** Every name so far, by binding key, which this extends. */
	readonly #names: Map<string, string>;
	/** USD left to spend, which this lowers. */
	readonly #budget: { usd: number };
	readonly #keys: string[];
	/** The placeholders' prefix, e.g. "_". */
	readonly #prefix: string;
	readonly #system: string;
	/** Whether to only say what would be asked. */
	readonly #dry_run: boolean;
	#in_flight = 0;
	/** Chunks that every attempt failed for. */
	failed = 0;

	/**
	 * @param path the bundle's path in the extension
	 * @param analysis its analysis
	 * @param names every name so far, by binding key, which this extends
	 * @param budget USD left to spend, which this lowers
	 * @param dry_run whether to only say what would be asked
	 */
	constructor(path: string, analysis: Analysis, names: Map<string, string>, budget: { usd: number }, dry_run: boolean) {
		const description = DESCRIPTIONS.get(path);
		A(description !== undefined, () => `DESCRIPTIONS has no ${path}`);
		this.#path     = path;
		this.#analysis = analysis;
		this.#names    = names;
		this.#budget   = budget;
		this.#dry_run  = dry_run;
		this.#keys     = binding_keys(prepare(analysis));
		this.#prefix   = placeholder_prefix(analysis);
		this.#system   = system_prompt(description, this.#prefix);
	}

	/**
	 * @param id a binding
	 * @returns its name, as build_code_history.ts prefers: the usable name it
	 * is exported as, else the one Claude gave
	 */
	#name_of(id: number): string | undefined {
		const exported = this.#analysis.export_names.get(id);
		return (exported !== undefined && is_usable_name(exported) ? exported : undefined) ?? this.#names.get(this.#keys[id]!);
	}

	/**
	 * @param declared_at for each binding, where the rendered text declares it
	 * @returns the first unnamed binding of each key not yet named, in order
	 * of where they are declared; naming it names the rest of its key
	 */
	#wanted(declared_at: Int32Array): number[] {
		const keys = new Set<string>();
		return Array.from(declared_at.keys())
			.toSorted((a, b) => declared_at[a]! - declared_at[b]!)
			.filter((id) => {
				const key = this.#keys[id]!;
				if (this.#name_of(id) !== undefined || this.#analysis.fixed.has(id) || keys.has(key)) {
					return false;
				}
				keys.add(key);
				return true;
			});
	}

	/** @returns USD left to spend, less what requests in flight may spend */
	#available(): number {
		return this.#budget.usd - (this.#in_flight * RESERVE_USD);
	}

	/**
	 * @param rendered the rendered bundle
	 * @param chunk a chunk of it
	 * @param label for log messages
	 * @returns how many bindings Claude named
	 */
	async #name_chunk(rendered: Rendered, chunk: Chunk, label: string): Promise<number> {
		const own = new Set(chunk.bindings);
		// Show the names given so far, except those this chunk is to give.
		const code = chunk_code(rendered, chunk).replace(placeholder_pattern(this.#prefix), (placeholder, id: string) =>
			own.has(Number(id)) ? placeholder : (this.#name_of(Number(id)) ?? placeholder));
		const fence  = fence_for(code);
		const prompt = `Name these placeholders: ${chunk.bindings.map((id) => `${this.#prefix}${id}`).join(", ")}\n\n${fence}js\n${code}${fence}\n`;
		for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
			const max_usd = Math.min(MAX_REQUEST_USD, Math.max(this.#available(), RESERVE_USD));
			const started = performance.now();
			let answer: Awaited<ReturnType<typeof ask_claude>>;
			this.#in_flight++;
			try {
				answer = await ask_claude(this.#system, prompt, max_usd);
			} catch (error) {
				if (!(error instanceof ClaudeError)) {
					throw error;
				}
				// Without a reported cost, it may have cost as much as it could.
				const cost = error.spend?.usd ?? max_usd;
				this.#budget.usd -= cost;
				log.warn(`${label}: attempt ${attempt} failed, costing $${cost.toFixed(3)}: ${error.message}`);
				if (error.capped || this.#budget.usd - ((this.#in_flight - 1) * RESERVE_USD) <= 0) {
					// Trying again would stop at its cap again, or exceed the budget.
					attempt = ATTEMPTS;
				}
				continue;
			} finally {
				this.#in_flight--;
			}
			const { names: given, spend } = answer;
			this.#budget.usd -= spend.usd;
			const entries: [string, string][] = [];
			for (const id of chunk.bindings) {
				const given_name = given[`${this.#prefix}${id}`];
				const name = typeof given_name === "string" ? normalized_name(given_name) : undefined;
				// Not a placeholder given back
				if (name !== undefined && !new RegExp(`^${this.#prefix}\\d+$`).test(name)) {
					entries.push([this.#keys[id]!, name]);
				}
			}
			// Kept only once written, so that a failed write fails the run instead of asking again
			await append_names(entries);
			for (const [key, name] of entries) {
				this.#names.set(key, name);
			}
			log.info(`${label}: named ${entries.length} of ${chunk.bindings.length}, ${spend.input_tokens} tokens in, ${spend.output_tokens} out, $${spend.usd.toFixed(3)}, ${Math.round((performance.now() - started) / 1000)} s; $${this.#budget.usd.toFixed(2)} left`);
			return entries.length;
		}
		this.failed++;
		return 0;
	}

	/**
	 * @returns whether the budget ran out
	 */
	async run(): Promise<boolean> {
		const path = this.#path;
		let rendered: Rendered | undefined;
		for (let round = 1; round <= ROUNDS; round++) {
			// Without rendering, which takes a while, if nothing is left to name
			const placeholder_order = rendered?.declared_at ?? Int32Array.from(this.#analysis.bindings, (binding) => binding.declared_at);
			if (this.#wanted(placeholder_order).length === 0) {
				log.info(`${path}: every binding has a name`);
				return false;
			}
			if (!this.#dry_run && this.#available() <= 0) {
				return true;
			}
			rendered ??= await render(this.#analysis, path, this.#prefix);
			const chunks = chunks_of(rendered, this.#wanted(rendered.declared_at));
			const wanted = chunks.reduce((sum, chunk) => sum + chunk.bindings.length, 0);
			log.info(`${path}: round ${round}: ${wanted} bindings to name, in ${chunks.length} chunks`);
			if (this.#dry_run) {
				const characters = chunks.reduce((sum, chunk) => sum + chunk_code(rendered!, chunk).length, 0);
				log.info(`${path}: the chunks' code is ${characters} characters; asking nothing, as the budget is 0`);
				return false;
			}
			let next = 0;
			let named = 0;
			await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
				while (next < chunks.length && this.#available() > 0) {
					const c = next++;
					// Not `named += await`, which would read `named` before awaiting
					const count = await this.#name_chunk(rendered!, chunks[c]!, `${path} round ${round} chunk ${c + 1}/${chunks.length}`);
					named += count;
				}
			}));
			log.info(`${path}: round ${round}: named ${named} of ${wanted}`);
			if (next < chunks.length) {
				return true;
			}
		}
		return false;
	}
}

async function main(): Promise<void> {
	await configure({
		sinks:   { console: getConsoleSink() },
		loggers: [
			{ category: "name-code-history", sinks: ["console"], lowestLevel: "info" },
			{ category: "code-names",        sinks: ["console"], lowestLevel: "info" },
			{ category: ["logtape", "meta"], sinks: ["console"], lowestLevel: "warning" },
		],
	});
	const [wanted_version, budget_arg, only] = process.argv.slice(2);
	A(wanted_version !== undefined && budget_arg !== undefined, "usage: name_code_history.ts VERSION BUDGET_USD [BUNDLE]");
	A(only === undefined || BUNDLES.has(only), () => `no bundle ${only}`);
	const budget = { usd: Number(budget_arg) };
	A(Number.isFinite(budget.usd), () => `bad budget ${budget_arg}`);
	A.gte(budget.usd, 0);
	const version = (await load_versions()).find((candidate) => candidate.version === wanted_version);
	A(version !== undefined, () => `no version ${wanted_version}`);
	const files = await read_files(version);
	A(only === undefined || files.has(only), () => `${version.version} has no ${only}`);
	const names = await load_names();
	let failed = 0;
	for (const [path, source_type] of BUNDLES) {
		const code = files.get(path);
		if (code === undefined || (only !== undefined && path !== only)) {
			continue;
		}
		const namer = new BundleNamer(path, analyze(code, source_type, `${version.version}/${path}`), names, budget, budget.usd === 0);
		const out_of_budget = await namer.run();
		failed += namer.failed;
		if (out_of_budget) {
			log.warn("budget spent; stopping");
			break;
		}
	}
	if (failed > 0) {
		log.error(`every attempt failed for ${failed} chunks`);
		process.exitCode = 1;
	}
}

await main();
