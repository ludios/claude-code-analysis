// Shared pieces for running downloaded `claude` binaries against a local
// stand-in for the Anthropic API, inside the private network and PID
// namespaces that the package.json scripts set up.

import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import type { Logger } from "@logtape/logtape";
import { A } from "ayy";

const exec_file = promisify(execFile);

/** Given to every binary; the stand-in API accepts anything. */
export const API_KEY = "sk-ant-api03-placeholder";

/** One row of data/vsix_sizes.jsonl, as written by process_vsix.ts. */
export interface VsixRow {
	vsix_file: string;
	platform: string;
	version: string;
	release_date: string;
	claude_size: number | null;
}

/** One event of a streamed Messages response. */
export type StreamEvent = Record<string, unknown> & { type: string };

/**
 * Check that this process runs in private network and PID namespaces, and
 * bring up loopback.
 * @param script the package.json script that sets the namespaces up, for error messages
 */
export async function enter_sandbox(script: string): Promise<void> {
	const others = Object.keys(networkInterfaces()).filter((name) => name !== "lo");
	A.eq(others.join(","), "", `network interfaces other than loopback are visible; run this via \`pnpm run ${script}\``);
	A.eq(process.pid, 1, `not PID 1 of a PID namespace; run this via \`pnpm run ${script}\``);
	await exec_file("ip", ["link", "set", "lo", "up"]);
}

/**
 * Global config that skips the first-run dialogs: onboarding, approving the
 * API key from the environment, trusting the working directory, and
 * optionally the warning about bypass-permissions mode.
 * @param cwd the session's working directory
 * @param accept_bypass whether to skip that warning
 */
export function seed_config(cwd: string, accept_bypass = false): object {
	return {
		hasCompletedOnboarding: true,
		theme:                  "dark",
		customApiKeyResponses:  { approved: [API_KEY.slice(-20)], rejected: [] },
		projects:               { [cwd]: { hasTrustDialogAccepted: true } },
		...accept_bypass ? { bypassPermissionsModeAccepted: true } : {},
	};
}

/**
 * @param model echoed back as the responding model
 * @returns the streamed events of an assistant turn saying "ok"
 */
export function ok_reply(model: string): StreamEvent[] {
	const message = {
		id:            "msg_ok",
		type:          "message",
		role:          "assistant",
		model,
		content:       [],
		stop_reason:   null,
		stop_sequence: null,
		usage:         { input_tokens: 1, output_tokens: 1 },
	};
	return [
		{ type: "message_start", message },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
}

/**
 * @param events a streamed assistant message: message_start, then text and
 *   tool_use blocks with their deltas, then message_delta
 * @returns the same message as one non-streamed response
 */
function message_of(events: StreamEvent[]): Record<string, unknown> {
	const start = events[0];
	A.eq(start?.type, "message_start", "events do not start with message_start");
	const message = start!["message"] as { usage: object };
	const blocks: Record<string, unknown>[] = [];
	const json: string[] = [];
	const usage = { ...message.usage };
	let stop_reason: unknown = null;
	for (const event of events) {
		const index = event["index"] as number;
		if (event.type === "content_block_start") {
			blocks[index] = { ...event["content_block"] as object };
			json[index]   = "";
		} else if (event.type === "content_block_delta") {
			const delta = event["delta"] as { type: string, text?: string, partial_json?: string };
			if (delta.type === "text_delta") {
				blocks[index]!["text"] = `${blocks[index]!["text"] as string}${delta.text!}`;
			} else {
				json[index] += delta.partial_json!;
			}
		} else if (event.type === "content_block_stop" && json[index] !== "") {
			blocks[index]!["input"] = JSON.parse(json[index]!);
		} else if (event.type === "message_delta") {
			stop_reason = (event["delta"] as { stop_reason: unknown }).stop_reason;
			Object.assign(usage, event["usage"]);
		}
	}
	return { ...message, content: blocks, stop_reason, usage };
}

/** @returns a stream event as server-sent event text */
function sse(event: StreamEvent): string {
	return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Serve a stand-in for the Anthropic API on an ephemeral loopback port.
 * Messages requests get the reply that `answer` gives, streamed when the
 * request asks for it; token counting answers 1, and other endpoints 404.
 * @param answer called with the raw and parsed body of each Messages
 *   request; returns the reply as stream events, or throws to fail the
 *   request with status 400
 * @param log where to report requests that fail or go unanswered
 * @param pace_ms if given, the pause after each streamed content delta;
 *   by default a reply is sent all at once
 * @returns the listening server and the base URL to give the binary
 */
export async function start_mock_api(answer: (raw: string, body: unknown) => StreamEvent[], log: Logger, pace_ms?: number): Promise<{ server: Server, base_url: string }> {
	const server = createServer((req, res) => {
		let raw = "";
		req.setEncoding("utf8");
		req.on("data", (chunk: string) => {
			raw += chunk;
		});
		req.on("end", () => {
			const path = req.url?.split("?")[0];
			if (req.method === "POST" && path === "/v1/messages/count_tokens") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ input_tokens: 1 }));
				return;
			}
			if (req.method !== "POST" || path !== "/v1/messages") {
				log.debug(`mock API: 404 for ${req.method} ${req.url}`);
				res.writeHead(404);
				res.end();
				return;
			}
			let body: { stream?: boolean };
			let events: StreamEvent[];
			let message: Record<string, unknown> | undefined;
			try {
				body    = JSON.parse(raw) as typeof body;
				events  = answer(raw, body);
				message = body.stream === true ? undefined : message_of(events);
			} catch (error) {
				log.warn(`mock API: unanswerable Messages request: ${String(error)}`);
				res.writeHead(400);
				res.end();
				return;
			}
			if (message !== undefined) {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify(message));
				return;
			}
			res.writeHead(200, { "content-type": "text/event-stream" });
			if (pace_ms === undefined) {
				res.end(events.map(sse).join(""));
				return;
			}
			void (async () => {
				for (const event of events) {
					res.write(sse(event));
					if (event.type === "content_block_delta") {
						await sleep(pace_ms);
					}
				}
				res.end();
			})();
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const { port } = server.address() as AddressInfo;
	return { server, base_url: `http://127.0.0.1:${port}` };
}

/**
 * Run a task for each item, a given number at a time. After a failure, the
 * other workers finish their current item but start no more, and the first
 * failure is thrown.
 * @param items the inputs, taken in order
 * @param workers how many tasks to run at a time
 * @param task what to do with each item
 */
export async function for_each_pooled<T>(items: T[], workers: number, task: (item: T) => Promise<void>): Promise<void> {
	let next   = 0;
	let failed = false;
	const worker = async () => {
		while (!failed && next < items.length) {
			const item = items[next++]!;
			try {
				await task(item);
			} catch (error) {
				failed = true;
				throw error;
			}
		}
	};
	const outcomes = await Promise.allSettled(Array.from({ length: workers }, worker));
	for (const outcome of outcomes) {
		if (outcome.status === "rejected") {
			throw outcome.reason;
		}
	}
}

/**
 * An interactive program running in a pseudo-terminal provided by
 * script(1), with its output kept for readiness checks and error messages.
 */
export class TuiSession {
	readonly #child: ChildProcess;
	readonly #exited: Promise<unknown>;
	readonly #log: Logger;
	#output         = "";
	#last_output_ms = 0;
	#exit_code: number | null | undefined;

	/**
	 * @param argv program path and arguments; must not contain single quotes
	 * @param cwd working directory of the session
	 * @param env complete environment of the session
	 * @param log where to report trouble when closing
	 * @param size terminal size to set; by default, script(1)'s
	 */
	constructor(argv: string[], cwd: string, env: Record<string, string>, log: Logger, size?: { cols: number, rows: number }) {
		for (const arg of argv) {
			A(!arg.includes("'"), () => `argument ${arg} contains a single quote`);
		}
		const command = argv.map((arg) => `'${arg}'`).join(" ");
		const script  = size === undefined ? command : `stty cols ${size.cols} rows ${size.rows}; exec ${command}`;
		this.#log   = log;
		this.#child = spawn("script", ["-qfec", script, "/dev/null"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
		const on_output = (chunk: string) => {
			this.#output         = (this.#output + chunk).slice(-65_536);
			this.#last_output_ms = performance.now();
		};
		this.#child.stdout!.setEncoding("utf8").on("data", on_output);
		this.#child.stderr!.setEncoding("utf8").on("data", on_output);
		// Keys typed while the session is exiting may hit a closed pipe.
		this.#child.stdin!.on("error", () => {});
		this.#exited = once(this.#child, "exit");
		this.#child.on("exit", (code) => {
			this.#exit_code = code;
		});
	}

	/** PID of script(1). */
	get pid(): number {
		return this.#child.pid!;
	}

	/**
	 * Wait until the program has drawn something since `since_ms` and then
	 * gone quiet for `quiet_ms`.
	 * @param quiet_ms how long the output must stay unchanged
	 * @param timeout_ms how long to wait in all
	 * @param since_ms a performance.now() time; output before it does not count
	 * @returns the performance.now() time of the last output
	 */
	async wait_until_quiet(quiet_ms: number, timeout_ms: number, since_ms = 0): Promise<number> {
		const deadline = performance.now() + timeout_ms;
		while (this.#last_output_ms <= since_ms || performance.now() - this.#last_output_ms < quiet_ms) {
			this.#check_alive();
			A.lt(performance.now(), deadline, () => `TUI did not settle within ${timeout_ms} ms:\n${this.tail()}`);
			await sleep(Math.min(50, quiet_ms / 4));
		}
		return this.#last_output_ms;
	}

	/**
	 * Wait for a promise while the session is alive.
	 * @param promise what to wait for; must not resolve to undefined
	 * @param timeout_ms how long to wait
	 * @returns the promise's value, or undefined on timeout
	 */
	async wait_for<T>(promise: Promise<T>, timeout_ms: number): Promise<T | undefined> {
		const deadline = performance.now() + timeout_ms;
		while (performance.now() < deadline) {
			const value = await Promise.race([promise, sleep(50, undefined)]);
			if (value !== undefined) {
				return value;
			}
			this.#check_alive();
		}
		return undefined;
	}

	/** @param keys text or control characters to send to the terminal */
	type(keys: string): void {
		this.#child.stdin!.write(keys);
	}

	/** @returns the end of the output with escape sequences removed, for error messages */
	tail(): string {
		// oxlint-disable-next-line no-control-regex
		return this.#output.replace(/\x1b(\[[0-9;?<>=]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)|[()][0-9A-Za-z]|.)/g, "").slice(-2000);
	}

	/**
	 * Quit with Ctrl-C (a second one confirms) and wait for script(1) to
	 * exit, which it does once the program has. Failing that, SIGTERM: the
	 * program runs in a session of its own under script(1), out of reach of
	 * signals to script, but script passes SIGTERM on to it.
	 * @param timeout_ms how long to wait for each way of quitting
	 */
	async close(timeout_ms: number): Promise<void> {
		const deadline = performance.now() + timeout_ms;
		while (this.#exit_code === undefined && performance.now() < deadline) {
			this.type("\x03");
			await Promise.race([this.#exited, sleep(300)]);
		}
		if (this.#exit_code === undefined) {
			this.#log.warn(`session ignored Ctrl-C for ${timeout_ms} ms; terminating it:\n${this.tail()}`);
			this.#child.kill("SIGTERM");
			await Promise.race([this.#exited, sleep(timeout_ms)]);
		}
		if (this.#exit_code === undefined) {
			this.#log.error(`session survived SIGTERM for ${timeout_ms} ms; killing script(1), which may leave the program running`);
			this.#child.kill("SIGKILL");
			await this.#exited;
		}
	}

	#check_alive(): void {
		A.eq(this.#exit_code, undefined, () => `session exited:\n${this.tail()}`);
	}
}
