/**
 * 重试策略测试。
 *
 * 审计 F10：旧实现只重试 timeout / network，429 与 5xx 直接失败，
 * 主模型立刻重发又撞上同一个 429。这里验证：可重试状态会退避重试、不可重试状态不浪费调用、
 * Retry-After 被尊重、尝试次数有上界。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { apply, parseRetryAfter } from "../lib/index.js";

function makeCtx() {
	const tools = new Map();
	return {
		get(name) {
			if (name === "credentials") return { resolve: async () => ({ value: "k" }) };
			if (name === "workingDirectory") return { get: () => process.cwd() };
			return undefined;
		},
		tools: { register: (tool) => tools.set(tool.name, tool), guard() {} },
		toolsMap: tools,
	};
}

const config = () => ({
	apiFormat: "openai-chat",
	baseUrl: "https://example.invalid/v1",
	model: "m",
	keyRef: "K",
	headers: {},
	maxTokens: 256,
	timeoutMs: 2000,
	idleTimeoutMs: 2000,
	toolName: "ask_ai",
	assistantLabel: "AI",
	codeMaxFiles: 4,
	codeFileBytes: 1000,
	codeTotalBytes: 4000,
	systemPrompt: "s",
	codeSystemPrompt: "c",
	gate: { enabled: false },
});

const okBody = JSON.stringify({ choices: [{ message: { content: "ANSWER" } }] });

/** 依次返回给定的响应序列，并记录调用次数。 */
function sequenceFetch(responses) {
	let i = 0;
	const fn = async () => {
		const spec = responses[Math.min(i, responses.length - 1)];
		i += 1;
		if (spec.status === 200) {
			return new Response(spec.body ?? okBody, { status: 200, headers: { "content-type": "application/json" } });
		}
		return new Response(spec.body ?? "err", { status: spec.status, headers: spec.headers ?? {} });
	};
	fn.calls = () => i;
	return fn;
}

async function run(fetchImpl) {
	const original = globalThis.fetch;
	globalThis.fetch = fetchImpl;
	try {
		const ctx = makeCtx();
		apply(ctx, config());
		return await ctx.toolsMap.get("ask_ai").execute({ prompt: "x" }, { agent: { session: { id: `retry-${Math.random()}` } } });
	} finally {
		globalThis.fetch = original;
	}
}

test("429 + Retry-After: 0 会重试并最终成功", async () => {
	const spy = sequenceFetch([{ status: 429, headers: { "retry-after": "0" } }, { status: 200 }]);
	const out = await run(spy);
	assert.equal(spy.calls(), 2);
	assert.match(String(out), /ANSWER/);
});

test("5xx 会重试，且尝试次数有上界（不会无限重试）", async () => {
	const spy = sequenceFetch([{ status: 503 }]);
	const out = await run(spy);
	assert.equal(spy.calls(), 3, "最多 3 次尝试");
	assert.match(String(out), /HTTP 503/);
	assert.match(String(out), /tried 3 times/);
});

test("401/404 不重试：重试不会改变结果，只会多花钱", async () => {
	const spy = sequenceFetch([{ status: 401 }]);
	const out = await run(spy);
	assert.equal(spy.calls(), 1);
	assert.match(String(out), /HTTP 401/);
});

test("前两次 502、第三次成功：退避后恢复", async () => {
	const spy = sequenceFetch([{ status: 502 }, { status: 502 }, { status: 200 }]);
	const out = await run(spy);
	assert.equal(spy.calls(), 3);
	assert.match(String(out), /ANSWER/);
});

test("parseRetryAfter 支持秒数与 HTTP-date，并封顶", () => {
	assert.equal(parseRetryAfter("2"), 2000);
	assert.equal(parseRetryAfter("0"), 0);
	assert.equal(parseRetryAfter("3600"), 30000, "封顶 30s");
	assert.equal(parseRetryAfter(undefined), undefined);
	assert.equal(parseRetryAfter("not-a-date"), undefined);
	const future = new Date(Date.now() + 1500).toUTCString();
	const parsed = parseRetryAfter(future);
	assert.ok(parsed !== undefined && parsed > 0 && parsed <= 30000);
});
