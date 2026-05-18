import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { executeAsyncSingle } from "../../src/runs/background/async-execution.ts";
import { executeChain } from "../../src/runs/foreground/chain-execution.ts";
import { runSync } from "../../src/runs/foreground/execution.ts";
import { createSubagentExecutor } from "../../src/runs/foreground/subagent-executor.ts";
import { DEFAULT_CONTROL_CONFIG } from "../../src/runs/shared/subagent-control.ts";
import { ASYNC_DIR, DEFAULT_ARTIFACT_CONFIG, RESULTS_DIR } from "../../src/shared/types.ts";
import {
	buildCodexExecArgs,
	buildCodexPrompt,
	normalizeAgentRuntime,
	normalizeCodexJsonEvent,
	normalizeCodexModel,
} from "../../src/runs/shared/codex-runtime.ts";

const tempDirs: string[] = [];

function makeCodexAgent(overrides: Record<string, unknown> = {}) {
	return {
		name: "researcher",
		description: "Researcher",
		runtime: "codex" as const,
		tools: ["read"],
		systemPrompt: "Return a concise brief.",
		systemPromptMode: "replace" as const,
		inheritProjectContext: true,
		inheritSkills: false,
		source: "builtin" as const,
		filePath: "agents/researcher.md",
		...overrides,
	};
}

function makeCtx(cwd: string) {
	return {
		cwd,
		hasUI: false,
		ui: {},
		sessionManager: {
			getSessionId: () => "session-123",
			getSessionFile: () => null,
		},
		modelRegistry: { getAvailable: () => [] },
	};
}

function makeState(cwd: string) {
	return {
		baseCwd: cwd,
		currentSessionId: null,
		asyncJobs: new Map(),
		foregroundControls: new Map(),
		lastForegroundControlId: null,
		cleanupTimers: new Map(),
		lastUiContext: null,
		poller: null,
		completionSeen: new Map(),
		watcher: null,
		watcherRestartTimer: null,
		resultFileCoalescer: { schedule: () => false, clear: () => {} },
	};
}

function installFakeCodex(dir: string, output = "mock research") {
	const binDir = path.join(dir, "bin");
	const callsDir = path.join(dir, "codex-calls");
	fs.mkdirSync(binDir, { recursive: true });
	fs.mkdirSync(callsDir, { recursive: true });
	const codexBin = path.join(binDir, "codex");
	fs.writeFileSync(codexBin, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const callsDir = ${JSON.stringify(callsDir)};
fs.mkdirSync(callsDir, { recursive: true });
fs.writeFileSync(path.join(callsDir, \`call-\${process.pid}-\${Date.now()}-\${Math.random().toString(16).slice(2)}.json\`), JSON.stringify(args));
const outputIndex = args.indexOf("-o");
if (outputIndex === -1) process.exit(2);
fs.writeFileSync(args[outputIndex + 1], ${JSON.stringify(output)});
console.log(JSON.stringify({ type: "thread.started", thread_id: "thread-test-123" }));
console.log(JSON.stringify({ type: "item.started", item: { type: "mcp_tool_call", server: "codex_apps", tool: "gmail_search_emails", arguments: { query: "Ooni" } } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "mcp_tool_call", server: "codex_apps", tool: "gmail_search_emails", arguments: { query: "Ooni" } } }));
console.log(JSON.stringify({ type: "item.started", item: { type: "web_search", id: "ws1", action: { type: "search", query: "yaml" } } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "web_search", id: "ws1", action: { type: "search", query: "yaml" } } }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: ${JSON.stringify(output)} } }));
`, "utf-8");
	fs.chmodSync(codexBin, 0o755);
	const oldPath = process.env.PATH;
	process.env.PATH = `${binDir}${path.delimiter}${oldPath ?? ""}`;
	return {
		callsDir,
		restore() { process.env.PATH = oldPath; },
		readCalls() {
			return fs.readdirSync(callsDir)
				.sort()
				.map((file) => JSON.parse(fs.readFileSync(path.join(callsDir, file), "utf-8")) as string[]);
		},
	};
}

async function waitForAsyncResult(id: string, timeoutMs = 10_000): Promise<Record<string, unknown>> {
	const resultPath = path.join(RESULTS_DIR, `${id}.json`);
	const deadline = Date.now() + timeoutMs;
	while (!fs.existsSync(resultPath)) {
		if (Date.now() > deadline) assert.fail(`Timed out waiting for async result file: ${resultPath}`);
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return JSON.parse(fs.readFileSync(resultPath, "utf-8")) as Record<string, unknown>;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("codex runtime helpers", () => {
	it("builds non-interactive read-only web-search exec args", () => {
		const args = buildCodexExecArgs({
			cwd: "/repo",
			outputPath: "/tmp/research.md",
			model: "openai/gpt-5.5",
			prompt: "Research this",
		});
		assert.deepEqual(args.slice(0, 5), ["--search", "-a", "never", "-m", "gpt-5.5"]);
		assert.deepEqual(args.slice(5, 15), ["exec", "--json", "-s", "read-only", "-C", "/repo", "--skip-git-repo-check", "--color", "never", "-o"]);
		assert.equal(args.at(-2), "/tmp/research.md");
		assert.equal(args.at(-1), "Research this");
	});

	it("normalizes only supported agent runtime names", () => {
		assert.equal(normalizeAgentRuntime("codex"), "codex");
		assert.equal(normalizeAgentRuntime("pi"), "pi");
		assert.equal(normalizeAgentRuntime("other"), "pi");
		assert.equal(normalizeAgentRuntime(undefined), "pi");
	});

	it("strips Codex-compatible OpenAI model prefixes", () => {
		assert.equal(normalizeCodexModel("openai/gpt-5.5"), "gpt-5.5");
		assert.equal(normalizeCodexModel("openai-codex/gpt-5.5"), "gpt-5.5");
		assert.equal(normalizeCodexModel("openai/gpt-5.5:high"), "gpt-5.5");
		assert.equal(normalizeCodexModel("gpt-5.5"), "gpt-5.5");
		assert.equal(normalizeCodexModel(undefined), undefined);
	});

	it("turns codex JSON events into progress events", () => {
		assert.deepEqual(
			normalizeCodexJsonEvent({ type: "session.created", session_id: "abc" }),
			[{ type: "session", sessionId: "abc" }],
		);
		assert.deepEqual(
			normalizeCodexJsonEvent({ type: "thread.started", thread_id: "thread-abc" }),
			[{ type: "session", sessionId: "thread-abc" }],
		);
		assert.deepEqual(
			normalizeCodexJsonEvent({
				type: "item.started",
				item: { type: "web_search", id: "ws1", action: { type: "search", query: "yaml", queries: ["yaml"] } },
			}),
			[{ type: "tool_start", toolName: "codex.web_search", args: { id: "ws1", action: "search", query: "yaml", queries: ["yaml"] } }],
		);
		assert.deepEqual(
			normalizeCodexJsonEvent({
				type: "item.started",
				item: { type: "mcp_tool_call", server: "codex_apps", tool: "gmail_search_emails", arguments: { query: "Ooni" } },
			}),
			[{ type: "tool_start", toolName: "codex_apps.gmail_search_emails", args: { query: "Ooni" } }],
		);
		assert.deepEqual(
			normalizeCodexJsonEvent({ type: "item.completed", item: { type: "agent_message", text: "done" } }),
			[{ type: "message", text: "done" }],
		);
	});

	it("frames the agent prompt with role and task", () => {
		const prompt = buildCodexPrompt({ agentName: "researcher", systemPrompt: "Use sources.", task: "Find docs." });
		assert.match(prompt, /pi-subagents `researcher` subagent/);
		assert.match(prompt, /Role instructions:\nUse sources\./);
		assert.match(prompt, /Task:\nFind docs\./);
	});

	it("runSync routes codex runtime agents through codex exec and CLI-managed output", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-codex-runtime-"));
		tempDirs.push(dir);
		const fakeCodex = installFakeCodex(dir);
		try {
			const skillDir = path.join(dir, ".agents", "skills", "codex-skill");
			fs.mkdirSync(skillDir, { recursive: true });
			fs.writeFileSync(path.join(skillDir, "SKILL.md"), "---\nname: codex-skill\ndescription: test skill\n---\nUse this injected skill.\n", "utf-8");
			const outputPath = path.join(dir, "research.md");
			const existingPiSessionFile = path.join(dir, "should-not-be-codex-session.jsonl");
			fs.writeFileSync(existingPiSessionFile, "", "utf-8");
			const agent = makeCodexAgent({ skills: ["codex-skill"], model: "openai/gpt-5.5:high" });
			const result = await runSync(dir, [agent], "researcher", "Find YAML docs", {
				cwd: dir,
				runId: "codexroute",
				outputPath,
				sessionFile: existingPiSessionFile,
			});
			assert.equal(result.exitCode, 0);
			assert.equal(result.model, "gpt-5.5");
			assert.equal(result.modelAttempts?.[0]?.model, "gpt-5.5");
			assert.equal(result.finalOutput, "mock research");
			assert.equal(fs.readFileSync(outputPath, "utf-8"), "mock research");
			assert.equal(result.runtime, "codex");
			assert.equal(result.sessionFile, undefined);
			assert.equal(result.codexThreadId, "thread-test-123");
			assert.equal(result.progressSummary?.toolCount, 2);
			const [args] = fakeCodex.readCalls();
			assert.ok(args);
			assert.equal(args.includes("--search"), true);
			assert.equal(args.includes("read-only"), true);
			assert.equal(args.includes("gpt-5.5"), true);
			assert.equal(args.join(" ").includes("gpt-5.5:high"), false);
			assert.equal(args.join(" ").includes("[Write to:"), false);
			assert.match(args.at(-1) ?? "", /<skill name="codex-skill">\nUse this injected skill\./);
		} finally {
			fakeCodex.restore();
		}
	});

	it("executeChain routes codex runtime steps through codex exec", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-codex-chain-"));
		tempDirs.push(dir);
		const fakeCodex = installFakeCodex(dir, "chain research");
		try {
			const outputPath = path.join(dir, "chain.md");
			const result = await executeChain({
				chain: [{ agent: "researcher", task: "Find chain docs", output: outputPath }],
				agents: [makeCodexAgent()],
				ctx: makeCtx(dir),
				runId: "codexchain",
				cwd: dir,
				shareEnabled: false,
				sessionDirForIndex: () => undefined,
				artifactsDir: dir,
				artifactConfig: { ...DEFAULT_ARTIFACT_CONFIG, enabled: false },
				controlConfig: DEFAULT_CONTROL_CONFIG,
				maxSubagentDepth: 2,
			});
			assert.equal(result.isError, undefined);
			assert.equal(fs.readFileSync(outputPath, "utf-8"), "chain research");
			assert.equal(fakeCodex.readCalls().length, 1);
		} finally {
			fakeCodex.restore();
		}
	});

	it("top-level parallel routes codex runtime agents through codex exec", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-codex-parallel-"));
		tempDirs.push(dir);
		const fakeCodex = installFakeCodex(dir, "parallel research");
		try {
			const executor = createSubagentExecutor({
				pi: { events: { emit: () => {} }, getSessionName: () => undefined, setSessionName: () => {} },
				state: makeState(dir),
				config: {},
				asyncByDefault: false,
				tempArtifactsDir: dir,
				getSubagentSessionRoot: () => dir,
				expandTilde: (value: string) => value,
				discoverAgents: () => ({ agents: [makeCodexAgent()] }),
			});
			const outputPath = path.join(dir, "parallel.md");
			const result = await executor.execute(
				"codex-parallel",
				{ tasks: [{ agent: "researcher", task: "Find parallel docs", output: outputPath }], clarify: false },
				new AbortController().signal,
				undefined,
				makeCtx(dir),
			);
			assert.equal(result.isError, undefined);
			assert.equal(result.details?.mode, "parallel");
			assert.equal(fs.readFileSync(outputPath, "utf-8"), "parallel research");
			assert.equal(fakeCodex.readCalls().length, 1);
		} finally {
			fakeCodex.restore();
		}
	});

	it("async single routes codex runtime agents through codex exec", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagents-codex-async-"));
		tempDirs.push(dir);
		const fakeCodex = installFakeCodex(dir, "async research");
		const id = `codex-async-${Date.now().toString(36)}-${Math.random().toString(16).slice(2)}`;
		try {
			const result = executeAsyncSingle(id, {
				agent: "researcher",
				task: "Find async docs",
				agentConfig: makeCodexAgent({ model: "openai/gpt-5.5:high" }),
				output: "async.md",
				ctx: { pi: { events: { emit: () => {} } }, cwd: dir, currentSessionId: "session-123" },
				artifactConfig: { ...DEFAULT_ARTIFACT_CONFIG, enabled: false },
				shareEnabled: false,
				sessionFile: path.join(dir, "should-not-be-used.jsonl"),
				childIntercomTarget: () => "subagent-researcher-codex-1",
				maxSubagentDepth: 2,
			});
			assert.equal(result.isError, undefined);
			const payload = await waitForAsyncResult(id);
			assert.equal(payload.success, true);
			const resultPayload = (payload.results as Array<{ model?: string; modelAttempts?: Array<{ model?: string }>; runtime?: string; sessionFile?: string; intercomTarget?: string; codexThreadId?: string; codexTracePath?: string }>)[0];
			assert.equal(resultPayload?.model, "gpt-5.5");
			assert.equal(resultPayload?.modelAttempts?.[0]?.model, "gpt-5.5");
			assert.equal(resultPayload?.runtime, "codex");
			assert.equal(resultPayload?.sessionFile, undefined);
			assert.equal(resultPayload?.intercomTarget, undefined);
			assert.equal(resultPayload?.codexThreadId, "thread-test-123");
			assert.match(resultPayload?.codexTracePath ?? "", /output-0\.log\.jsonl$/);
			assert.equal(fs.readFileSync(path.join(dir, "async.md"), "utf-8"), "async research");
			const status = JSON.parse(fs.readFileSync(path.join(ASYNC_DIR, id, "status.json"), "utf-8")) as { steps?: Array<{ runtime?: string; sessionFile?: string; codexThreadId?: string; codexTracePath?: string }> };
			assert.equal(status.steps?.[0]?.runtime, "codex");
			assert.equal(status.steps?.[0]?.sessionFile, undefined);
			assert.equal(status.steps?.[0]?.codexThreadId, "thread-test-123");
			assert.match(status.steps?.[0]?.codexTracePath ?? "", /output-0\.log\.jsonl$/);
			const eventsText = fs.readFileSync(path.join(ASYNC_DIR, id, "events.jsonl"), "utf-8");
			assert.match(eventsText, /"subagentSource":"child"/);
			assert.match(eventsText, /"type":"codex_session"/);
			assert.match(eventsText, /"toolName":"codex\.web_search"/);
			assert.match(eventsText, /"toolName":"codex_apps\.gmail_search_emails"/);
			const [codexArgs] = fakeCodex.readCalls();
			assert.equal(codexArgs?.includes("gpt-5.5"), true);
			assert.equal(codexArgs?.join(" ").includes("gpt-5.5:high"), false);
		} finally {
			fakeCodex.restore();
			fs.rmSync(path.join(RESULTS_DIR, `${id}.json`), { force: true });
			fs.rmSync(path.join(ASYNC_DIR, id), { recursive: true, force: true });
		}
	});
});
