import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { attachPostExitStdioGuard, trySignalChild } from "../../shared/post-exit-stdio-guard.ts";
import type { Usage } from "../../shared/types.ts";

export type AgentRuntime = "pi" | "codex";

export interface CodexRuntimeEvent {
	type: "session" | "tool_start" | "tool_end" | "message";
	sessionId?: string;
	toolName?: string;
	args?: Record<string, unknown>;
	text?: string;
}

export interface CodexExecResult {
	exitCode: number | null;
	stderr: string;
	output: string;
	error?: string;
	messages: Message[];
	usage: Usage;
	model: string;
	sessionId?: string;
	webSearchCount: number;
	interrupted?: boolean;
}

export interface CodexExecInput {
	agentName: string;
	systemPrompt?: string | null;
	task: string;
	cwd: string;
	outputPath?: string;
	jsonlPath?: string;
	model?: string;
	signal?: AbortSignal;
	interruptSignal?: AbortSignal;
	onEvent?: (event: CodexRuntimeEvent) => void;
}

interface CodexJsonItem {
	type?: string;
	text?: string;
	id?: string;
	query?: string;
	server?: string;
	tool?: string;
	arguments?: Record<string, unknown>;
	action?: {
		type?: string;
		query?: string;
		queries?: string[];
		url?: string;
	};
}

interface CodexJsonEvent {
	type?: string;
	session_id?: string;
	thread_id?: string;
	item?: CodexJsonItem;
}

export function normalizeAgentRuntime(value: unknown): AgentRuntime {
	return value === "codex" ? "codex" : "pi";
}

export function isCodexRuntime(config: { runtime?: AgentRuntime }): boolean {
	return config.runtime === "codex";
}

export function codexManagesOutput(config: { runtime?: AgentRuntime }): boolean {
	return isCodexRuntime(config);
}

export function normalizeCodexModel(model: string | undefined): string | undefined {
	if (!model) return undefined;
	let normalized = model;
	for (const prefix of ["openai/", "openai-codex/"]) {
		if (normalized.startsWith(prefix)) {
			normalized = normalized.slice(prefix.length);
			break;
		}
	}
	return normalized.replace(/:(?:off|minimal|low|medium|high|xhigh)$/, "");
}

export function buildCodexPrompt(input: { agentName: string; systemPrompt?: string | null; task: string }): string {
	const sections = [
		`You are running as the pi-subagents \`${input.agentName}\` subagent through Codex non-interactive exec with live web search enabled.`,
		"Operate autonomously, use web search when it materially improves the answer, and return the complete result as your final assistant message.",
		"Do not perform writes or other side effects; this runtime is intended for read-only research.",
	];
	const systemPrompt = input.systemPrompt?.trim();
	if (systemPrompt) sections.push(`Role instructions:\n${systemPrompt}`);
	sections.push(`Task:\n${input.task}`);
	return sections.join("\n\n");
}

export function buildCodexExecArgs(input: { cwd: string; prompt: string; outputPath: string; model?: string }): string[] {
	const args = ["--search", "-a", "never"];
	const codexModel = normalizeCodexModel(input.model);
	if (codexModel) args.push("-m", codexModel);
	args.push(
		"exec",
		"--json",
		"-s",
		"read-only",
		"-C",
		input.cwd,
		"--skip-git-repo-check",
		"--color",
		"never",
		"-o",
		input.outputPath,
		input.prompt,
	);
	return args;
}

export function codexAssistantMessage(text: string, model = "codex"): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		model,
		stopReason: "stop",
	} as Message;
}

function emptyUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
}

function codexWebSearchArgs(item: CodexJsonItem): Record<string, unknown> {
	const action = item.action;
	const args: Record<string, unknown> = {};
	if (item.id) args.id = item.id;
	if (action?.type) args.action = action.type;
	const query = action?.query ?? item.query;
	if (query) args.query = query;
	if (Array.isArray(action?.queries) && action.queries.length > 0) args.queries = action.queries;
	if (action?.url) args.url = action.url;
	return args;
}

function codexMcpToolName(item: CodexJsonItem): string {
	const tool = item.tool ?? "mcp_tool_call";
	return item.server ? `${item.server}.${tool}` : `codex.${tool}`;
}

function codexMcpToolArgs(item: CodexJsonItem): Record<string, unknown> {
	return item.arguments && typeof item.arguments === "object" ? { ...item.arguments } : {};
}

export function normalizeCodexJsonEvent(event: CodexJsonEvent): CodexRuntimeEvent[] {
	if (event.type === "session.created" && event.session_id) {
		return [{ type: "session", sessionId: event.session_id }];
	}
	if (event.type === "thread.started" && event.thread_id) {
		return [{ type: "session", sessionId: event.thread_id }];
	}
	const item = event.item;
	if (!item) return [];
	if (event.type === "item.started" && item.type === "web_search") {
		return [{ type: "tool_start", toolName: "codex.web_search", args: codexWebSearchArgs(item) }];
	}
	if (event.type === "item.completed" && item.type === "web_search") {
		return [{ type: "tool_end", toolName: "codex.web_search", args: codexWebSearchArgs(item) }];
	}
	if (event.type === "item.started" && item.type === "mcp_tool_call") {
		return [{ type: "tool_start", toolName: codexMcpToolName(item), args: codexMcpToolArgs(item) }];
	}
	if (event.type === "item.completed" && item.type === "mcp_tool_call") {
		return [{ type: "tool_end", toolName: codexMcpToolName(item), args: codexMcpToolArgs(item) }];
	}
	if (event.type === "item.completed" && item.type === "agent_message" && typeof item.text === "string") {
		return [{ type: "message", text: item.text }];
	}
	return [];
}

function createTempOutputDir(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "pi-codex-output-"));
}

function ensureParentDir(filePath: string): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

export async function runCodexExec(input: CodexExecInput): Promise<CodexExecResult> {
	const tempOutputDir = input.outputPath ? undefined : createTempOutputDir();
	const outputPath = input.outputPath ?? path.join(tempOutputDir!, "last-message.md");
	ensureParentDir(outputPath);
	if (input.jsonlPath) ensureParentDir(input.jsonlPath);
	const prompt = buildCodexPrompt(input);
	const args = buildCodexExecArgs({ cwd: input.cwd, prompt, outputPath, model: input.model });
	const jsonlStream = input.jsonlPath ? fs.createWriteStream(input.jsonlPath, { flags: "w" }) : undefined;
	const messages: Message[] = [];
	const usage = emptyUsage();
	let stderr = "";
	let stdoutBuf = "";
	let sessionId: string | undefined;
	let lastMessage = "";
	let webSearchCount = 0;
	let interrupted = false;

	return new Promise((resolve) => {
		let settled = false;
		const child = spawn("codex", args, {
			cwd: input.cwd,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const clearStdioGuard = attachPostExitStdioGuard(child, { idleMs: 2000, hardMs: 8000 });
		let removeAbortListener: (() => void) | undefined;
		let removeInterruptListener: (() => void) | undefined;

		const finish = (result: CodexExecResult) => {
			if (settled) return;
			settled = true;
			clearStdioGuard();
			removeAbortListener?.();
			removeInterruptListener?.();
			const done = () => {
				if (tempOutputDir) fs.rmSync(tempOutputDir, { recursive: true, force: true });
				resolve(result);
			};
			if (jsonlStream) jsonlStream.end(done);
			else done();
		};

		const readOutput = () => {
			try {
				const text = fs.readFileSync(outputPath, "utf-8").trim();
				return text || lastMessage;
			} catch {
				return lastMessage;
			}
		};

		const processLine = (line: string) => {
			if (!line.trim()) return;
			jsonlStream?.write(`${line}\n`);
			let parsed: CodexJsonEvent;
			try {
				parsed = JSON.parse(line) as CodexJsonEvent;
			} catch {
				return;
			}
			for (const event of normalizeCodexJsonEvent(parsed)) {
				if (event.type === "session" && event.sessionId) sessionId = event.sessionId;
				if (event.type === "tool_start" && event.toolName === "codex.web_search") webSearchCount++;
				if (event.type === "message" && typeof event.text === "string") {
					lastMessage = event.text;
					messages.push(codexAssistantMessage(event.text));
					usage.turns++;
				}
				input.onEvent?.(event);
			}
		};

		const terminate = () => {
			if (settled) return;
			interrupted = true;
			trySignalChild(child, "SIGTERM");
			setTimeout(() => {
				if (!settled) trySignalChild(child, "SIGKILL");
			}, 3000).unref?.();
		};

		child.stdout.on("data", (chunk: Buffer) => {
			stdoutBuf += chunk.toString();
			const lines = stdoutBuf.split("\n");
			stdoutBuf = lines.pop() ?? "";
			for (const line of lines) processLine(line);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.on("close", (code, signal) => {
			if (stdoutBuf.trim()) processLine(stdoutBuf);
			const output = readOutput();
			if (output && messages.length === 0) {
				messages.push(codexAssistantMessage(output));
				usage.turns++;
			}
			const exitCode = interrupted ? 0 : signal ? (code ?? 1) : (code ?? 0);
			const error = exitCode !== 0 ? (stderr.trim() || `Codex exited with code ${exitCode}`) : undefined;
			finish({
				exitCode,
				stderr,
				output,
				error,
				messages,
				usage,
				model: normalizeCodexModel(input.model) ?? "codex",
				sessionId,
				webSearchCount,
				interrupted,
			});
		});
		child.on("error", (error) => {
			const message = error instanceof Error ? error.message : String(error);
			finish({
				exitCode: 1,
				stderr,
				output: lastMessage,
				error: message,
				messages,
				usage,
				model: normalizeCodexModel(input.model) ?? "codex",
				sessionId,
				webSearchCount,
				interrupted,
			});
		});
		if (input.signal) {
			if (input.signal.aborted) terminate();
			else {
				input.signal.addEventListener("abort", terminate, { once: true });
				removeAbortListener = () => input.signal?.removeEventListener("abort", terminate);
			}
		}
		if (input.interruptSignal) {
			if (input.interruptSignal.aborted) terminate();
			else {
				input.interruptSignal.addEventListener("abort", terminate, { once: true });
				removeInterruptListener = () => input.interruptSignal?.removeEventListener("abort", terminate);
			}
		}
	});
}
