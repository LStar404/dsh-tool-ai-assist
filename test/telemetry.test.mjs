/**
 * 结构化遥测测试。
 *
 * 审计 F14：token 用量只拼在回复 footer 的文本里，任何程序都读不到，导致"单任务成本"无法计算。
 * 这里验证事件通道存在、字段完整，且宿主没有 emit 时不影响功能。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { apply } from "../lib/index.js";

function makeCtx({ withEmit = true } = {}) {
	const tools = new Map();
	const events = [];
	let guardFn;
	const ctx = {
		get(name) {
			if (name === "credentials") return { resolve: async () => ({ value: "k" }) };
			if (name === "workingDirectory") return { get: () => process.cwd() };
			return undefined;
		},
		tools: { register: (tool) => tools.set(tool.name, tool), guard: (fn) => { guardFn = fn; } },
		toolsMap: tools,
		getGuard: () => guardFn,
		events,
	};
	if (withEmit) ctx.emit = (name, payload) => events.push({ name, payload });
	return ctx;
}

const config = (over = {}) => ({
	apiFormat: "openai-chat",
	baseUrl: "https://example.invalid/v1",
	model: "m",
	keyRef: "K",
	headers: {},
	maxTokens: 256,
	timeoutMs: 1000,
	idleTimeoutMs: 1000,
	toolName: "ask_ai",
	assistantLabel: "AI",
	codeMaxFiles: 4,
	codeFileBytes: 1000,
	codeTotalBytes: 4000,
	systemPrompt: "s",
	codeSystemPrompt: "c",
	gate: { enabled: true, trivialChars: 60, freeChars: 1200, refillRatio: 1.3, refillBase: 2000, maxConsecutiveSelfEdits: 12, consultEveryActions: 0 },
	...over,
});

const okFetch = () =>
	async () =>
		new Response(JSON.stringify({ choices: [{ message: { content: "```js\nx\n```" } }], usage: { prompt_tokens: 31, completion_tokens: 7 } }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});

async function withFetch(impl, fn) {
	const original = globalThis.fetch;
	globalThis.fetch = impl;
	try {
		return await fn();
	} finally {
		globalThis.fetch = original;
	}
}

test("一次咨询发出 consult 与 consult-result 两个事件，含 token 用量", async () => {
	await withFetch(okFetch(), async () => {
		const ctx = makeCtx();
		apply(ctx, config());
		await ctx.toolsMap.get("ask_ai").execute({ prompt: "hi" }, { agent: { session: { id: "t1" } } });

		const consult = ctx.events.find((e) => e.name === "ai-assist/consult");
		assert.ok(consult, "缺少 consult 事件");
		assert.equal(consult.payload.ok, true);
		assert.equal(consult.payload.model, "m");
		assert.equal(consult.payload.tokensIn, 31);
		assert.equal(consult.payload.tokensOut, 7);
		assert.equal(consult.payload.attempt, 1);

		const result = ctx.events.find((e) => e.name === "ai-assist/consult-result");
		assert.ok(result, "缺少 consult-result 事件");
		assert.equal(result.payload.ok, true);
		assert.ok(result.payload.codeChars > 0, "应当报告顾问返回的代码字符数（额度来源）");
	});
});

test("闸门阻断时发出 gate 事件，含剩余额度", async () => {
	await withFetch(okFetch(), async () => {
		const ctx = makeCtx();
		apply(ctx, config());
		const guard = ctx.getGuard();
		const agent = { session: { id: "gate-evt" } };
		guard({ name: "write", arguments: { file_path: "lib/a.js", content: "x".repeat(1000) }, agent });
		const verdict = guard({ name: "write", arguments: { file_path: "lib/a.js", content: "y".repeat(900) }, agent });
		assert.ok(typeof verdict === "string");

		const gateEvent = ctx.events.find((e) => e.name === "ai-assist/gate");
		assert.ok(gateEvent, "缺少 gate 事件");
		assert.equal(gateEvent.payload.decision, "block");
		assert.equal(gateEvent.payload.tool, "write");
		assert.ok(typeof gateEvent.payload.credits === "number");
	});
});

test("放行的动作不发事件（否则信道会被淹没）", () => {
	const ctx = makeCtx();
	apply(ctx, config());
	ctx.getGuard()({ name: "write", arguments: { file_path: "lib/a.js", content: "x".repeat(10) }, agent: { session: { id: "quiet" } } });
	assert.equal(ctx.events.filter((e) => e.name === "ai-assist/gate").length, 0);
});

test("宿主没有 emit 时功能不受影响（no-op）", async () => {
	await withFetch(okFetch(), async () => {
		const ctx = makeCtx({ withEmit: false });
		apply(ctx, config());
		const out = await ctx.toolsMap.get("ask_ai").execute({ prompt: "hi" }, { agent: { session: { id: "noemit" } } });
		assert.match(String(out), /x/);
	});
});
