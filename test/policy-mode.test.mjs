/**
 * policy.mode：把 `lib/policy/` 的策略引擎接入闸门（**可选**，默认 legacy）。
 *
 * 要证明三件事：
 *   1. **默认路径逐位不变**：不写 policy、或显式写 legacy 时，裁决序列与原实现完全一致；
 *   2. **策略模式真的接管了**：s6 的授权/越界拦截、s9 的放行都能观察到；
 *   3. **S6 不会把人锁死**：`ask_ai`（纯思考）不产生授权，但 `ask_ai_code` 之后**同一文件**放行、
 *      其它文件仍被拦——这条必须端到端跑（桩掉 fetch），否则等于没测。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../lib/index.js";

/** 分块吐出 SSE 的假响应。 */
function sseResponse(chunks) {
	let i = 0;
	const encoder = new TextEncoder();
	const body = new ReadableStream({
		pull(controller) {
			if (i >= chunks.length) {
				controller.close();
				return;
			}
			controller.enqueue(encoder.encode(chunks[i]));
			i += 1;
		},
	});
	return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const chatDelta = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const chatDone = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`;

function makeCtx() {
	const tools = new Map();
	const events = [];
	let guardFn;
	return {
		get(name) {
			if (name === "credentials") return { resolve: async () => ({ value: "k" }) };
			if (name === "workingDirectory") return { get: () => process.cwd() };
			return undefined;
		},
		tools: { register: (tool) => tools.set(tool.name, tool), guard: (fn) => { guardFn = fn; } },
		emit: (name, payload) => events.push({ name, payload }),
		toolsMap: tools,
		getGuard: () => guardFn,
		events,
	};
}

const baseConfig = (over = {}) => ({
	apiFormat: "openai-chat",
	baseUrl: "https://example.invalid/v1",
	model: "m",
	keyRef: "K",
	headers: {},
	maxTokens: 256,
	timeoutMs: 2000,
	idleTimeoutMs: 500,
	toolName: "ask_ai",
	assistantLabel: "AI",
	codeMaxFiles: 4,
	codeFileBytes: 100000,
	codeTotalBytes: 200000,
	systemPrompt: "s",
	codeSystemPrompt: "c",
	gate: { enabled: true, trivialChars: 60, freeChars: 1200, refillRatio: 1.3, refillBase: 2000, maxConsecutiveSelfEdits: 12, consultEveryActions: 0 },
	...over,
});

const agent = () => ({ session: { id: Math.random().toString(36).slice(2) } });
const write = (a, path, chars, content) => ({ name: "write", arguments: { path, content: content ?? "x".repeat(chars) }, agent: a });

test("默认（不写 policy）= legacy：额度内放行、超额被拦", () => {
	const ctx = makeCtx();
	apply(ctx, baseConfig());
	const guard = ctx.getGuard();
	const a = agent();
	assert.equal(guard(write(a, "src/a.js", 500)), undefined);
	const blocked = guard(write(a, "src/a.js", 900));
	assert.equal(typeof blocked, "string");
	assert.match(blocked, /credit is down to/);
});

test("显式 policy.mode=\"legacy\" 与不写它，裁决序列完全一致", () => {
	const seq = (cfg) => {
		const ctx = makeCtx();
		apply(ctx, cfg);
		const guard = ctx.getGuard();
		const a = agent();
		return [
			guard(write(a, "src/a.js", 500)),
			guard(write(a, "src/a.js", 900)),
			guard(write(a, "src/b.js", 40)),
			guard(write(a, "README.md", 5000)),
		].map((v) => (v === undefined ? "ALLOW" : String(v).replace(/\d+/g, "N")));
	};
	assert.deepEqual(seq(baseConfig({ policy: { mode: "legacy", options: {} } })), seq(baseConfig()));
});

test("policy.mode=\"s6\"：超过引导额度的写入被拦，且指向 ask_ai_code", () => {
	const ctx = makeCtx();
	apply(ctx, baseConfig({ policy: { mode: "s6", options: {} } }));
	const guard = ctx.getGuard();
	const a = agent();
	// S6 有 freeChars 引导额度（1200），所以必须超过它才会被拦
	const blocked = guard(write(a, "src/untouched.js", 1500));
	assert.equal(typeof blocked, "string", "a 1500-char write exceeds the 1200 bootstrap");
	assert.match(blocked, /ask_ai_code/, "the block must name the tool that unblocks it");
});

test("policy.mode=\"s6\"：琐碎修改仍然免费", () => {
	const ctx = makeCtx();
	apply(ctx, baseConfig({ policy: { mode: "s6", options: {} } }));
	const guard = ctx.getGuard();
	const a = agent();
	assert.equal(guard(write(a, "src/x.js", 10)), undefined);
});

test("policy.mode=\"s6\" 端到端：咨询覆盖的文件放行，其它文件仍被拦", async () => {
	const dir = mkdtempSync(join(tmpdir(), "s6-"));
	const originalFetch = globalThis.fetch;
	const originalCwd = process.cwd();
	try {
		const target = join(dir, "covered.js");
		writeFileSync(target, "export const a = 1;\n", "utf8");
		globalThis.fetch = async () => sseResponse([chatDelta("```js\nexport const a = 2;\n```\n"), chatDone, "data: [DONE]\n\n"]);
		process.chdir(dir);

		const ctx = makeCtx();
		apply(ctx, baseConfig({ policy: { mode: "s6", options: {} } }));
		const guard = ctx.getGuard();
		const a = agent();
		const codeTool = ctx.toolsMap.get("ask_ai_code");

		// 咨询前：远超引导额度的写入被拦
		assert.equal(typeof guard(write(a, "covered.js", 1500)), "string");

		// 咨询（假的 SSE 流），它覆盖了 covered.js
		const answer = await codeTool.execute({ task: "bump a", paths: ["covered.js"] }, { agent: a });
		assert.match(String(answer), /export const a = 2/);

		// 咨询后：同一文件放行……
		assert.equal(guard(write(a, "covered.js", 300, "export const a = 3;\n")), undefined);
		// ……但没被覆盖的文件仍然被拦（这就是 S6 与 S3 的区别）
		const other = guard(write(a, "not-covered.js", 1500));
		assert.equal(typeof other, "string", "a file the consultation never covered must stay blocked");
	} finally {
		globalThis.fetch = originalFetch;
		process.chdir(originalCwd);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("policy.mode=\"s9\"：第一次咨询不会被误拦", () => {
	const ctx = makeCtx();
	apply(ctx, baseConfig({ policy: { mode: "s9", options: {} } }));
	const guard = ctx.getGuard();
	const a = agent();
	assert.equal(guard({ name: "ask_ai", arguments: { prompt: "help" }, agent: a }), undefined);
});

test("未知的 policy.mode 回落到 legacy 并发 config-warning", () => {
	const ctx = makeCtx();
	apply(ctx, baseConfig({ policy: { mode: "nonsense", options: {} } }));
	const warn = ctx.events.find((e) => e.name === "ai-assist/config-warning" && e.payload?.code === "unknown-policy-mode");
	assert.ok(warn, "an unknown mode must warn rather than silently mislead");
	assert.equal(ctx.getGuard()(write(agent(), "src/a.js", 500)), undefined, "falls back to legacy behaviour");
});

test("启用策略模式时发 policy-mode-active 事件，说明 gate.* 被忽略", () => {
	const ctx = makeCtx();
	apply(ctx, baseConfig({ policy: { mode: "s3", options: {} } }));
	const ev = ctx.events.find((e) => e.name === "ai-assist/config-warning" && e.payload?.code === "policy-mode-active");
	assert.ok(ev);
	assert.match(ev.payload.message, /ignored/);
});

test("策略模式下不再发 periodic-unreachable 警告", () => {
	const ctx = makeCtx();
	apply(ctx, baseConfig({
		gate: { enabled: true, trivialChars: 60, freeChars: 1200, refillRatio: 1.3, refillBase: 2000, maxConsecutiveSelfEdits: 12, consultEveryActions: 25 },
		policy: { mode: "s3p", options: {} },
	}));
	assert.equal(ctx.events.find((e) => e.payload?.code === "periodic-unreachable"), undefined);
});
