// Builds one git repository per measured model, prompt-history/<series>/,
// from the requests that measure_context.ts saved: each commit is one
// version's initial context for that model, dated at the version's release
// and tagged with the version, e.g. `git diff 2.1.200 2.1.296`. A version
// that changed nothing still gets its commit. Each commit holds:
//
//   system.md    the system prompt, without the billing metadata block
//   messages.md  the messages: injected context around the typed prompt
//   tools/*.md    each tool's description, then the rest of its definition
//   request.json  the rest of the request, e.g. model, max_tokens, thinking,
//                 and the tool names in the order the request lists them
//
// Every run imports all the versions again, and git does all the writing to
// the repositories, so that they come out the same wherever git runs. Their
// commit IDs stay the same as long as the captures and this script do.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { configure, getConsoleSink, getLogger } from "@logtape/logtape";
import { A } from "ayy";
import { HistoryWriter } from "./git_history.ts";

const INPUT_JSONL = "data/initial_context.jsonl";
const CAPTURE_DIR = "captured_requests";
const OUTPUT_DIR  = "prompt-history";

/** Start of the system block carrying per-request billing metadata rather than prompt text. */
const BILLING_HEADER = "x-anthropic-billing-header:";
/** Text that depends on when and where a session was captured rather than
 * on the version, with its replacement. */
const CAPTURE_SPECIFIC: [RegExp, string][] = [
	// The scratch directory, in a path or in a project key such as "-tmp-claude-context-xum5jj-cwd".
	[/(?<=[/-])claude-context-[A-Za-z0-9]{6}\b/g,   "claude-context-XXXXXX"],
	[/(?<=Today's date(?: is|:) )\d{4}-\d{2}-\d{2}\b/g, "YYYY-MM-DD"],
];
/** Request keys left out of request.json: the prompt text, which has files
 * of its own, and metadata, which holds per-session IDs. */
const OMITTED_KEYS = new Set(["system", "messages", "metadata"]);
/** Author and committer of every commit. */
const IDENTITY = "prompt-history <prompt-history@localhost>";

const log = getLogger(["prompt-history"]);

/** One row of data/initial_context.jsonl, as far as this script reads it. */
interface ContextRow {
	version: string;
	release_date: string;
	/** Series key, e.g. "opus". */
	series: string;
	/** Model ID the version resolved the series to, e.g. "claude-opus-5-5". */
	model: string;
}

interface ContentBlock {
	type: string;
	text?: string;
}

interface Tool {
	name: string;
	description: string;
	[key: string]: unknown;
}

/** A captured Messages API request body. */
interface MessagesBody {
	model: string;
	system?: string | ContentBlock[];
	tools: Tool[];
	messages: { role: string, content: string | ContentBlock[] }[];
	[param: string]: unknown;
}

/** One commit of a model's history. */
interface Snapshot {
	version: string;
	model: string;
	/** Release time, in seconds since the Unix epoch. */
	time: number;
	/** File contents by path. */
	files: Map<string, string>;
}

/**
 * @param content a system or message content value; a string is one text block
 * @param label for error messages
 * @returns the text of each block
 */
function text_blocks(content: string | ContentBlock[], label: string): string[] {
	if (typeof content === "string") {
		return [content];
	}
	return content.map((block) => {
		A.eq(block.type, "text", () => `${label}: non-text content block`);
		A.eq(typeof block.text, "string", () => `${label}: text block without text`);
		return block.text!;
	});
}

/**
 * @param named texts, each with a name such as "system block 1"
 * @returns the texts one after another, each under an HTML comment with its name
 */
function render_blocks(named: [string, string][]): string {
	return named.map(([name, text]) => `<!-- ${name} -->\n${text.endsWith("\n") ? text : `${text}\n`}`).join("\n");
}

/**
 * @param tool a tool definition from the request
 * @returns markdown: the description, then the rest of the definition as JSON
 */
function render_tool(tool: Tool): string {
	const { description, ...rest } = tool;
	const json  = JSON.stringify(rest, null, "\t");
	const fence = "`".repeat(Math.max(3, ...(json.match(/`+/g) ?? []).map((run) => run.length + 1)));
	return `${description.trimEnd()}\n\n${fence}json\n${json}\n${fence}\n`;
}

/**
 * @param body a captured request
 * @param label for error messages
 * @returns the files of the request's commit, by path
 */
function snapshot_files(body: MessagesBody, label: string): Map<string, string> {
	const files  = new Map<string, string>();
	const system = text_blocks(body.system ?? [], `${label} system`).filter((text) => !text.startsWith(BILLING_HEADER));
	files.set("system.md", render_blocks(system.map((text, i) => [`system block ${i + 1}`, text])));
	files.set("messages.md", render_blocks(body.messages.flatMap((message, m) => {
		const texts = text_blocks(message.content, `${label} message ${m + 1}`);
		return texts.map((text, b): [string, string] => [`message ${m + 1} (${message.role}), block ${b + 1}`, text]);
	})));
	for (const tool of body.tools) {
		A(/^[\w-]+$/.test(tool.name), () => `${label}: tool name ${JSON.stringify(tool.name)} does not make a plain filename`);
		const path = `tools/${tool.name}.md`;
		A(!files.has(path), () => `${label}: tool ${tool.name} appears twice`);
		files.set(path, render_tool(tool));
	}
	const request = Object.fromEntries(Object.entries(body)
		.filter(([key]) => !OMITTED_KEYS.has(key))
		.map(([key, value]) => [key, key === "tools" ? body.tools.map((tool) => tool.name) : value]));
	files.set("request.json", `${JSON.stringify(request, null, "\t")}\n`);
	return files;
}

/**
 * @param row a measured version and series
 * @returns the commit for its captured request
 */
async function read_snapshot(row: ContextRow): Promise<Snapshot> {
	const path = join(CAPTURE_DIR, `${row.version}-${row.series}.json`);
	const raw  = CAPTURE_SPECIFIC.reduce((text, [pattern, replacement]) => text.replaceAll(pattern, replacement), await readFile(path, "utf8"));
	const body = JSON.parse(raw) as MessagesBody;
	A.eq(body.model, row.model, () => `${path}: model differs from ${INPUT_JSONL}`);
	const ms = Date.parse(row.release_date);
	A(Number.isFinite(ms), () => `${row.version}: unparsable release date ${row.release_date}`);
	return { version: row.version, model: row.model, time: Math.floor(ms / 1000), files: snapshot_files(body, path) };
}

/**
 * Make main and the tags of a model's history repository, creating it if
 * needed, hold exactly these snapshots, and check out main.
 * @param dir where the repository goes
 * @param snapshots oldest first
 */
async function build_repo(dir: string, snapshots: Snapshot[]): Promise<void> {
	const writer = await HistoryWriter.open(dir, IDENTITY, snapshots.map((snapshot) => snapshot.version));
	for (const snapshot of snapshots) {
		await writer.commit({ tag: snapshot.version, message: `${snapshot.version} ${snapshot.model}\n`, time: snapshot.time, files: snapshot.files });
	}
	await writer.close();
}

async function main(): Promise<void> {
	await configure({
		sinks:   { console: getConsoleSink() },
		loggers: [
			{ category: "prompt-history",    sinks: ["console"], lowestLevel: "info" },
			{ category: "git-history",       sinks: ["console"], lowestLevel: "info" },
			{ category: ["logtape", "meta"], sinks: ["console"], lowestLevel: "warning" },
		],
	});
	const jsonl = (await readFile(INPUT_JSONL, "utf8")).trimEnd();
	A.neq(jsonl, "", () => `no rows in ${INPUT_JSONL}`);
	const rows = jsonl.split("\n").map((line) => JSON.parse(line) as ContextRow);

	for (const [series, series_rows] of Map.groupBy(rows, (row) => row.series)) {
		const snapshots: Snapshot[] = [];
		let changes = 0;
		for (const row of series_rows) {
			const snapshot = await read_snapshot(row);
			const previous = snapshots.at(-1);
			if (previous !== undefined) {
				// Rows come in release order, so a repeated version would be adjacent.
				A.neq(previous.version, snapshot.version, () => `${series}: ${row.version} appears twice`);
				A.lte(previous.time, snapshot.time, () => `${series}: ${row.version} is out of release order`);
			}
			if (JSON.stringify([...snapshot.files]) !== JSON.stringify([...previous?.files ?? []])) {
				changes++;
			}
			snapshots.push(snapshot);
		}
		const dir = join(OUTPUT_DIR, series);
		await build_repo(dir, snapshots);
		log.info(`${dir}: ${snapshots.length} versions from ${snapshots[0]!.version} to ${snapshots.at(-1)!.version}, ${changes} of them with changes`);
	}
}

await main();
