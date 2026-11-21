// A scripted coding session for benchmarking `claude` binaries: a generated
// project to work in, the user turns to send, and a stand-in model that
// answers each Messages request with the next step of the script (tool calls
// or a streamed Markdown answer). The script uses only tools that every
// benchmarked version has: Bash, Read, Edit, Write, and Task (named Agent
// in later versions). From versions that defer their tools, the model first
// loads the tools a step needs with ToolSearch, as a real model must.

import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { A } from "ayy";
import { ok_reply } from "./claude_harness.ts";
import type { StreamEvent } from "./claude_harness.ts";

const exec_file = promisify(execFile);

/** Rounds of the explore, edit, and delegate turns. */
const ROUNDS = 3;
/** Normal modules in the generated project (each round reads and edits
 * its own three); each round also reads one large module of its own. */
const MODULE_COUNT = 3 * ROUNDS;
/** Functions in a normal module (~8 KB) and in a large one (~50 KB). */
const MODULE_FUNCTIONS = 25;
const LARGE_FUNCTIONS  = 150;
/** Characters per streamed text delta and per tool-input JSON delta. */
const TEXT_CHUNK = 24;
const JSON_CHUNK = 64;

/** What a tool call does; mapped to the tool name each version uses. */
type ToolKind = "bash" | "read" | "edit" | "write" | "agent";

interface ToolCall {
	kind: ToolKind;
	input: Record<string, unknown>;
}

/** One assistant message: optional text, then tool calls. A step without
 * tool calls ends its turn or subagent. */
interface Step {
	text?: string;
	calls: ToolCall[];
}

/** A conversation the model takes part in: a main-session turn started by
 * a user prompt, or a subagent started by a Task/Agent call. */
interface Script {
	/** The user prompt; it contains a marker identifying the script. */
	prompt: string;
	steps: Step[];
}

interface ContentBlock {
	type: string;
	text?: string;
	id?: string;
	tool_use_id?: string;
	is_error?: boolean;
	content?: string | ContentBlock[];
}

/** A Messages API request body, as far as the model reads it. */
export interface MessagesBody {
	model: string;
	stream?: boolean;
	tools?: { name: string, defer_loading?: boolean }[];
	messages: { role: string, content: string | ContentBlock[] }[];
}

/** A request's place in the script. */
interface Position {
	/** "t" for a main-session turn, "s" for a subagent. */
	kind: "t" | "s";
	/** Index into the turns or subagents. */
	index: number;
	/** Index into the script's steps. */
	step: number;
	/** Whether the request carries the result of the ToolSearch call made
	 * to load this step's tools. */
	searched: boolean;
}

/** A deterministic pseudo-random sequence (mulberry32). */
class Rng {
	#state: number;

	/** @param seed any 32-bit integer */
	constructor(seed: number) {
		this.#state = seed >>> 0;
	}

	/** @returns an integer in [0, n) */
	int(n: number): number {
		this.#state = (this.#state + 0x6D2B79F5) >>> 0;
		let t = this.#state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
	}

	/** @returns one of the items */
	pick<T>(items: readonly T[]): T {
		return items[this.int(items.length)]!;
	}
}

const WORDS = [
	"buffer", "cache", "request", "handler", "session", "token", "stream", "parser",
	"config", "module", "record", "index", "queue", "worker", "result", "schema",
	"update", "render", "layout", "signal", "batch", "filter", "merge", "offset",
] as const;

/**
 * @param module module number
 * @param functions how many functions to generate
 * @returns TypeScript source for src/mod_NN.ts; its first line is unique to it
 */
function module_source(module: number, functions: number): string {
	const rng   = new Rng(module * 7919 + functions);
	const lines = [`export const MODULE_ID = "mod-${module}";`, ""];
	for (let f = 0; f < functions; f++) {
		const noun = `${rng.pick(WORDS)}_${rng.pick(WORDS)}`;
		lines.push(
			"/**",
			` * Computes the weighted ${noun.replace("_", " ")} score for bucket ${module}.${f}.`,
			" * @param values input samples",
			" * @returns the rounded score",
			" */",
			`export function ${noun}_${module}_${f}(values: number[]): number {`,
			"\tlet total = 0;",
			"\tfor (const [k, value] of values.entries()) {",
			`\t\ttotal += value * ${rng.int(97) + 1} / (k + ${f + 1});`,
			"\t}",
			`\treturn Math.round(total * ${10 ** (1 + rng.int(4))}) / ${10 ** (1 + rng.int(4))};`,
			"}",
			"",
		);
	}
	return lines.join("\n");
}

/**
 * @param seed varies the text
 * @param bytes approximate length to reach
 * @returns a Markdown answer with headings, prose, lists, a table, and code
 */
function markdown_answer(seed: number, bytes: number): string {
	const rng = new Rng(seed);
	const sentence = () => {
		const words = Array.from({ length: 8 + rng.int(10) }, () => rng.pick(WORDS));
		return `${words.join(" ").replace(/^./, (c) => c.toUpperCase())}.`;
	};
	const parts: string[] = [];
	let size = 0;
	for (let section = 1; size < bytes; section++) {
		const lines = [
			`## ${section}. The ${rng.pick(WORDS)} ${rng.pick(WORDS)}`,
			"",
			Array.from({ length: 4 }, sentence).join(" "),
			"",
			...Array.from({ length: 4 }, () => `- **${rng.pick(WORDS)}**: ${sentence()}`),
			"",
			"| name | before | after |",
			"|------|-------:|------:|",
			...Array.from({ length: 3 }, () => `| \`${rng.pick(WORDS)}\` | ${rng.int(1000)} | ${rng.int(1000)} |`),
			"",
			"```ts",
			module_source(seed + section, 1).trimEnd(),
			"```",
			"",
		];
		const text = lines.join("\n");
		parts.push(text);
		size += text.length;
	}
	return parts.join("\n");
}

/**
 * Write the project the session works in, as a git repository with one
 * commit: src/ with MODULE_COUNT modules and ROUNDS large ones, a README,
 * and a CLAUDE.md.
 * @param cwd an empty directory
 */
export async function write_project(cwd: string): Promise<void> {
	await mkdir(join(cwd, "src"));
	for (let m = 0; m < MODULE_COUNT; m++) {
		await writeFile(join(cwd, "src", `mod_${m}.ts`), module_source(m, MODULE_FUNCTIONS));
	}
	for (let r = 0; r < ROUNDS; r++) {
		await writeFile(join(cwd, "src", `large_${r}.ts`), module_source(1000 + r, LARGE_FUNCTIONS));
	}
	await writeFile(join(cwd, "README.md"), markdown_answer(1, 3000));
	await writeFile(join(cwd, "CLAUDE.md"), "# Conventions\n\n- Use tabs to indent.\n- Keep functions small and documented.\n- Run `wc -l` after writing a file.\n");
	// Git runs without the user's configuration (hooks, signing, templates),
	// and with fixed identities and dates.
	const env = {
		PATH:                process.env["PATH"] ?? "/usr/bin:/bin",
		HOME:                cwd,
		GIT_CONFIG_GLOBAL:   "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_AUTHOR_NAME:     "bench",
		GIT_AUTHOR_EMAIL:    "bench@example.invalid",
		GIT_AUTHOR_DATE:     "2026-01-01T00:00:00Z",
		GIT_COMMITTER_NAME:  "bench",
		GIT_COMMITTER_EMAIL: "bench@example.invalid",
		GIT_COMMITTER_DATE:  "2026-01-01T00:00:00Z",
	};
	await exec_file("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd, env });
	await exec_file("git", ["add", "-A"], { cwd, env });
	await exec_file("git", ["commit", "-q", "-m", "Initial commit"], { cwd, env });
}

/**
 * @param cwd the project directory
 * @returns the main-session turns and the subagents they start, in order;
 *   turn and subagent prompts carry markers that position_of() finds
 */
function build_scripts(cwd: string): { turns: Script[], subagents: Script[] } {
	const src = (name: string) => join(cwd, "src", name);
	const turns: Script[]     = [];
	const subagents: Script[] = [];
	for (let r = 0; r < ROUNDS; r++) {
		const [a, b, c] = [3 * r, 3 * r + 1, 3 * r + 2];
		turns.push({
			prompt: `[bench turn ${turns.length}] Look around this project and explain how mod_${a} and mod_${b} relate to large_${r}.`,
			steps:  [
				{ text: "I'll start with the layout of the project.", calls: [{ kind: "bash", input: { command: "ls -la src | head -40 && git log --oneline | head -5 && wc -l src/*.ts | tail -1", description: "List files and history" } }] },
				{ calls: [a, b].map((m) => ({ kind: "read" as const, input: { file_path: src(`mod_${m}.ts`) } })).concat({ kind: "read", input: { file_path: src(`large_${r}.ts`) } }) },
				{ text: "Now the exported functions across modules.", calls: [{ kind: "bash", input: { command: "grep -rn 'export function' src | head -80", description: "Find exported functions" } }] },
				{ text: markdown_answer(100 + r, 8000), calls: [] },
			],
		});
		const marker = `export const MODULE_ID = "mod-${c}";`;
		turns.push({
			prompt: `[bench turn ${turns.length}] Rename the ID of mod_${c} and add a feature_${r} module.`,
			steps:  [
				{ calls: [{ kind: "read", input: { file_path: src(`mod_${c}.ts`) } }] },
				{ text: "Renaming the ID.", calls: [{ kind: "edit", input: { file_path: src(`mod_${c}.ts`), old_string: marker, new_string: marker.replace(`"mod-${c}"`, `"mod-${c}-renamed"`) } }] },
				{ calls: [{ kind: "write", input: { file_path: src(`feature_${r}.ts`), content: module_source(2000 + r, 20) } }] },
				{ calls: [{ kind: "bash", input: { command: `wc -l src/feature_${r}.ts && git diff --stat`, description: "Check the changes" } }] },
				{ text: markdown_answer(200 + r, 3000), calls: [] },
			],
		});
		const subagent = subagents.length;
		subagents.push({
			prompt: `[bench subagent ${subagent}] Summarize what large_${r}.ts exports and how many modules there are.`,
			steps:  [
				{ calls: [{ kind: "bash", input: { command: "ls src | wc -l", description: "Count modules" } }, { kind: "read", input: { file_path: src(`large_${r}.ts`), limit: 400 } }] },
				{ text: markdown_answer(300 + r, 2000), calls: [] },
			],
		});
		turns.push({
			prompt: `[bench turn ${turns.length}] Have a subagent survey large_${r}.ts.`,
			steps:  [
				{ text: "I'll delegate the survey.", calls: [{ kind: "agent", input: { description: `Survey large_${r}`, prompt: subagents[subagent]!.prompt, subagent_type: "general-purpose" } }] },
				{ text: markdown_answer(400 + r, 3000), calls: [] },
			],
		});
	}
	return { turns, subagents };
}

/** @returns the text blocks of a message's content */
function texts_of(content: string | ContentBlock[]): string[] {
	if (typeof content === "string") {
		return [content];
	}
	return content.flatMap((block) => block.type === "text" && block.text !== undefined ? [block.text] : []);
}

/** @returns the text of a tool result, for messages */
function result_text(block: ContentBlock): string {
	const content = block.content ?? "";
	return typeof content === "string" ? content : texts_of(content).join("\n");
}

/**
 * Split a string into chunks.
 * @param text what to split
 * @param size characters per chunk
 */
function chunks(text: string, size: number): string[] {
	const out: string[] = [];
	for (let i = 0; i < text.length; i += size) {
		out.push(text.slice(i, i + size));
	}
	return out;
}

/** Names that tools of each kind have had; a call goes to the first one the request offers. */
const TOOL_NAMES: Record<ToolKind, string[]> = {
	bash:  ["Bash"],
	read:  ["Read"],
	edit:  ["Edit"],
	write: ["Write"],
	agent: ["Agent", "Task"],
};

/** A tool call ready to send. */
interface NamedCall {
	id: string;
	name: string;
	input: Record<string, unknown>;
}

/**
 * @param message_id ID of the assistant message
 * @param model echoed back as the responding model
 * @param text text to stream before the calls, if any
 * @param calls tool calls to stream; none ends the turn
 * @returns the streamed events of the assistant message
 */
function message_events(message_id: string, model: string, text: string | undefined, calls: NamedCall[]): StreamEvent[] {
	const events: StreamEvent[] = [{
		type:    "message_start",
		message: { id: message_id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } },
	}];
	let index = 0;
	if (text !== undefined) {
		events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
		for (const chunk of chunks(text, TEXT_CHUNK)) {
			events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: chunk } });
		}
		events.push({ type: "content_block_stop", index });
		index++;
	}
	for (const call of calls) {
		events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: call.id, name: call.name, input: {} } });
		for (const partial_json of chunks(JSON.stringify(call.input), JSON_CHUNK)) {
			events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } });
		}
		events.push({ type: "content_block_stop", index });
		index++;
	}
	const output_tokens = Math.ceil(((text ?? "").length + JSON.stringify(calls).length) / 4);
	events.push(
		{ type: "message_delta", delta: { stop_reason: calls.length > 0 ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens } },
		{ type: "message_stop" },
	);
	return events;
}

/** Counts of what the model was asked, for one session. */
export interface ModelStats {
	/** Requests answered with a step of the script, counting any answered again. */
	scripted: number;
	/** Requests answered with a ToolSearch call, to load the tools a step
	 * needs; versions that defer tools offer only ToolSearch at first. */
	tool_searches: number;
	/** Other Messages requests, answered "ok". */
	side: number;
	/** Tool results that the binary flagged as errors. */
	tool_errors: number;
}

/**
 * The stand-in model for one session: positions each Messages request in
 * the script by the markers and tool_use IDs in its history, and answers
 * with the next step. Tool_use IDs are toolu_<kind><index>_<step>_<n> for
 * the script's calls and toolu_<kind><index>_<step>_search for the
 * ToolSearch call that loads a step's tools.
 */
export class ScriptedModel {
	readonly turns: Script[];
	readonly subagents: Script[];
	readonly stats: ModelStats = { scripted: 0, tool_searches: 0, side: 0, tool_errors: 0 };
	/** Per turn: resolved with the performance.now() time of the request
	 * for the turn's first step. */
	readonly turn_started: PromiseWithResolvers<number>[];
	/** Per turn: resolved with the performance.now() time at which the
	 * turn's last step was answered. */
	readonly turn_ended: PromiseWithResolvers<number>[];
	/** Resolved once every step of every script has been answered; some
	 * versions run subagents in the background, past the end of their turn. */
	readonly all_answered = Promise.withResolvers<void>();
	readonly #answered = new Set<string>();
	/** Turns whose last step has been answered. */
	readonly #ended = new Set<number>();
	readonly #step_count: number;
	readonly #on_error: (message: string) => void;

	/**
	 * @param cwd the project directory, as written by write_project()
	 * @param on_error called with a description of each tool error
	 */
	constructor(cwd: string, on_error: (message: string) => void) {
		({ turns: this.turns, subagents: this.subagents } = build_scripts(cwd));
		this.turn_started = this.turns.map(() => Promise.withResolvers<number>());
		this.turn_ended   = this.turns.map(() => Promise.withResolvers<number>());
		this.#step_count  = [...this.turns, ...this.subagents].reduce((n, script) => n + script.steps.length, 0);
		this.#on_error    = on_error;
	}

	/**
	 * @param body a Messages request
	 * @returns the request's position in the script, or undefined for a
	 *   side request: one without tools, without a marker, or whose last
	 *   message (not counting system messages) is not the marked prompt,
	 *   results for the previous step, or the result of this step's search
	 */
	position_of(body: MessagesBody): Position | undefined {
		if ((body.tools ?? []).length === 0) {
			return undefined;
		}
		// The latest marked prompt starts the conversation's current script.
		let start = -1;
		let match: RegExpMatchArray | null = null;
		for (let i = body.messages.length - 1; i >= 0 && match === null; i--) {
			const message = body.messages[i]!;
			if (message.role === "user") {
				match = texts_of(message.content).join("\n").match(/\[bench (turn|subagent) (\d+)\]/);
				start = i;
			}
		}
		if (match === null) {
			return undefined;
		}
		const kind  = match[1] === "turn" ? "t" : "s";
		const index = Number(match[2]);
		// Later versions interleave messages with role "system" (environment
		// details, deferred tool lists); they take no part in the script.
		const tail  = body.messages.slice(start + 1).filter((message) => message.role !== "system");
		const ids   = tail
			.filter((message) => message.role === "assistant" && typeof message.content !== "string")
			.flatMap((message) => (message.content as ContentBlock[]).flatMap((block) => block.type === "tool_use" && block.id !== undefined ? [block.id] : []));
		const call_id  = new RegExp(`^toolu_${kind}${index}_(\\d+)_\\d+$`);
		const step     = ids.reduce((last, id) => Math.max(last, Number(id.match(call_id)?.[1] ?? -1)), -1) + 1;
		const last     = tail.at(-1);
		const searched = last !== undefined && this.#results_in(last, (id) => id === `toolu_${kind}${index}_${step}_search`).length > 0;
		if (searched || (step === 0 && tail.length === 0)) {
			return { kind, index, step, searched };
		}
		const results = step === 0 ? 0 : this.#results_in(last!, (id) => id.match(call_id)?.[1] === String(step - 1)).length;
		if (results === 0) {
			return undefined;
		}
		const calls = (kind === "t" ? this.turns : this.subagents)[index]?.steps[step - 1]?.calls.length;
		A.eq(results, calls, () => `${kind}${index}_${step}: results for ${results} of the previous step's ${calls} tool calls`);
		return { kind, index, step, searched };
	}

	/**
	 * @param index a turn
	 * @returns whether the turn's last step has been answered
	 */
	has_ended(index: number): boolean {
		return this.#ended.has(index);
	}

	/**
	 * @param message a message of the request
	 * @param wanted whether a tool_use ID is one to look for
	 * @returns the message's results for those tool calls; none unless it is a user message
	 */
	#results_in(message: MessagesBody["messages"][number], wanted: (id: string) => boolean): ContentBlock[] {
		if (message.role !== "user" || typeof message.content === "string") {
			return [];
		}
		return message.content.filter((block) => block.type === "tool_result" && block.tool_use_id !== undefined && wanted(block.tool_use_id));
	}

	/**
	 * Answer one Messages request.
	 * @param body the request
	 * @returns the events of the reply, and the request's position (undefined for a side request)
	 */
	respond(body: MessagesBody): { events: StreamEvent[], position: Position | undefined } {
		const position = this.position_of(body);
		if (position === undefined) {
			this.stats.side++;
			// Titles, topics, warmups, and the like.
			return { events: ok_reply(body.model), position };
		}
		const { kind, index, step, searched } = position;
		const script = (kind === "t" ? this.turns : this.subagents)[index];
		A(script !== undefined, () => `no script for marker ${kind}${index}`);
		A.lt(step, script.steps.length, () => `${kind}${index} has no step ${step}`);
		const key    = `${kind}${index}_${step}`;
		const prefix = `toolu_${key}`;
		if (kind === "t" && step === 0) {
			this.turn_started[index]!.resolve(performance.now());
		}
		if (step > 0 && !searched) {
			this.#check_results(body, new RegExp(`^toolu_${kind}${index}_${step - 1}_\\d+$`));
		}

		const { text, calls } = script.steps[step]!;
		// Deferred tools are named in the tools array (with defer_loading) or
		// only in the messages, and are callable once a ToolSearch result in
		// the conversation has loaded them.
		const tools    = body.tools ?? [];
		const searches = JSON.stringify(body.messages.flatMap((message) => typeof message.content === "string" ? [] : message.content.filter((block) => block.type === "tool_result" && block.tool_use_id?.endsWith("_search") === true)));
		const offered  = new Set(tools.filter((tool) => tool.defer_loading !== true || searches.includes(`"${tool.name}"`)).map((tool) => tool.name));
		const deferred = new Set(tools.filter((tool) => !offered.has(tool.name)).map((tool) => tool.name));
		const missing  = calls.filter((call) => TOOL_NAMES[call.kind].every((name) => !offered.has(name)));
		if (missing.length > 0) {
			const kinds = missing.map((call) => call.kind).join(", ");
			A(!searched, () => `${key}: the request still offers no tool for ${kinds} after ToolSearch`);
			A(offered.has("ToolSearch"), () => `${key}: the request offers neither ToolSearch nor a tool for ${kinds}`);
			const listing = JSON.stringify(body.messages);
			const name_of = (call: ToolCall) => TOOL_NAMES[call.kind].find((name) => deferred.has(name))
				?? TOOL_NAMES[call.kind].find((name) => listing.includes(name))
				?? TOOL_NAMES[call.kind][0]!;
			const names = [...new Set(missing.map(name_of))];
			this.stats.tool_searches++;
			const search = { id: `${prefix}_search`, name: "ToolSearch", input: { query: `select:${names.join(",")}`, max_results: names.length } };
			return { events: message_events(`msg_${prefix}_search`, body.model, undefined, [search]), position };
		}

		this.#answered.add(key);
		this.stats.scripted++;
		if (this.#answered.size === this.#step_count) {
			this.all_answered.resolve();
		}
		if (kind === "t" && step === script.steps.length - 1) {
			this.#ended.add(index);
			this.turn_ended[index]!.resolve(performance.now());
		}
		const named = calls.map((call, n) => ({ id: `${prefix}_${n}`, name: TOOL_NAMES[call.kind].find((name) => offered.has(name))!, input: call.input }));
		return { events: message_events(`msg_${prefix}`, body.model, text, named), position };
	}

	/**
	 * Count and report the errors among the results of the previous step.
	 * @param body a request whose last message, not counting system messages, carries those results
	 * @param call_id matches the tool_use IDs of the previous step
	 */
	#check_results(body: MessagesBody, call_id: RegExp): void {
		const last = body.messages.findLast((message) => message.role !== "system")!;
		for (const block of this.#results_in(last, (id) => call_id.test(id))) {
			if (block.is_error === true) {
				this.stats.tool_errors++;
				this.#on_error(`${block.tool_use_id!}: ${result_text(block).slice(0, 300)}`);
			}
		}
	}
}
