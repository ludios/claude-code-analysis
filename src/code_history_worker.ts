// A worker thread of build_code_history.ts, for its CPU-heavy steps: analyzing
// a bundle, and renaming, formatting, and verifying it.

import { parentPort } from "node:worker_threads";
import { prepare } from "./code_matching.ts";
import type { Prepared } from "./code_matching.ts";
import { analyze, format_code, rename, verify_renaming } from "./deminify.ts";
import type { Analysis, Renamable, SourceType } from "./deminify.ts";

export type Task =
	/** Analyze a bundle, and prepare it for matching with another version. */
	| { kind: "prepare", code: string, source_type: SourceType, label: string }
	/** Analyze a bundle, without preparing it. */
	| { kind: "analyze", code: string, source_type: SourceType, label: string }
	/** Rename a bundle's bindings, format it, and verify that it is the same program. */
	| { kind: "emit", analysis: Renamable, names: string[], label: string }
	/** Format a stylesheet. */
	| { kind: "format_css", code: string, label: string };

export type TaskResult = Prepared | Analysis | string;

/** The worker's reply to a task. */
export type Reply = { ok: true, result: TaskResult } | { ok: false, error: string };

/**
 * @param task what to do
 * @returns its result
 */
async function run(task: Task): Promise<TaskResult> {
	switch (task.kind) {
		case "prepare":
			return prepare(analyze(task.code, task.source_type, task.label));
		case "analyze":
			return analyze(task.code, task.source_type, task.label);
		case "emit": {
			const code = await format_code(rename(task.analysis, task.names), task.label);
			verify_renaming(task.analysis, code, task.names, task.label);
			return code;
		}
		case "format_css":
			return format_code(task.code, task.label);
		default:
			throw new Error(`unknown task ${JSON.stringify(task satisfies never)}`);
	}
}

/**
 * @param error what was thrown
 * @returns it, as text for the main thread
 */
function describe(error: unknown): string {
	return error instanceof Error ? error.stack ?? error.message : String(error);
}

/** The tasks given so far, done one at a time, in order. Each gets one
 * reply, as the pool takes the worker's replies to be to its tasks in
 * order; should not even an error reply go out, the chain rejects, which
 * kills the worker. */
let done: Promise<void> = Promise.resolve();
parentPort!.on("message", (task: Task) => {
	done = done.then(async () => {
		let reply: Reply;
		try {
			reply = { ok: true, result: await run(task) };
		} catch (error) {
			reply = { ok: false, error: describe(error) };
		}
		try {
			parentPort!.postMessage(reply);
		} catch (error) {
			// e.g. a result too big to clone
			parentPort!.postMessage({ ok: false, error: `the result couldn't be sent: ${describe(error)}` } satisfies Reply);
		}
	});
});
