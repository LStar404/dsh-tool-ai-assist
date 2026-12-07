/**
 * 截断的端到端测试：证明"半截回答"不再被当成成功，且不发放编辑额度。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { apply } from "../lib/index.js";

function sseResponse(chunks, { contentType = "text/event-stream" } = {}) {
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
	return new Response(body, { status: 200, headers: { "content-type": contentType } });
}

function makeCtx() {
	const tools = new Map();
	let guardFn;
	return {
		get(name) {
			if (name === "credentials") return { resolve: async () => ({ value: "test-key" }) };
			if (name === "workingDirectory") return { get: () => process.cwd() };
			return undefined;
		},
		tools: {
			register(tool) {
				tools.set(tool.name, tool);
			},
			guard(fn) {
				guardFn = fn;
			},
		},
		toolsMap: tools,
		getGuard: () => guardFn,
	};
}

const config = (over = {}) => ({
	apiFormat: "openai-chat",
	baseUrl: "https://example.invalid/v1",
	model: "test-model",
	keyRef: "AI_ASSIST_TEST_KEY",
	headers: {},
	maxTokens: 1024,
	timeoutMs: 2000,
	idleTimeoutMs: 2000,
	toolName: "ask_ai",
	assistantLabel: "AI",
	codeMaxFiles: 4,
	codeFileBytes: 100000,
	codeTotalBytes: 200000,
	systemPrompt: "sys",
	codeSystemPrompt: "code-sys",
	gate: { enabled: true, trivialChars: 60, freeChars: 1200, refillRatio: 1.3, refillBase: 2000, maxConsecutiveSelfEdits: 12, consultEveryActions: 0 },
	...over,
});

const delta = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const finish = (reason) => `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] })}\n\n`;

async function withFetch(handler, fn) {
	const original = globalThis.fetch;
	globalThis.fetch = handler;
	try {
		return await fn();
	} finally {
		globalThis.fetch = original;
	}
}

test("finish_reason=length 时必须显式失败，并保住已收到的文本", async () => {
	const partial = "### FILE: lib/a.js\n```js\nfunction broken() {\n  return 1";
	await withFetch(
		async () => sseResponse([delta(partial), finish("length")]),
		async () => {
			const ctx = makeCtx();
			apply(ctx, config());
			const out = await ctx.toolsMap.get("ask_ai_code").execute(
				{ task: "fix it", paths: [] },
				{ agent: { session: { id: "trunc" } } },
			);
			assert.match(String(out), /CUT OFF/, "必须明确说是被截断的");
			assert.match(String(out), /INCOMPLETE/, "必须警告不要直接应用");
			assert.match(String(out), /function broken/, "已收到的部分要保留，便于抢救");
		},
	);
});

test("截断的回答不发放编辑额度（否则等于用半成品换权限）", async () => {
	await withFetch(
		async () => sseResponse([delta("```js\n" + "x".repeat(4000) + "\n```"), finish("length")]),
		async () => {
			const ctx = makeCtx();
			apply(ctx, config());
			const exec = { agent: { session: { id: "credit" } } };
			await ctx.toolsMap.get("ask_ai_code").execute({ task: "write a lot", paths: [] }, exec);

			const guard = ctx.getGuard();
			assert.ok(typeof guard === "function", "gate 应该已注册");
			// 1500 字符：超过开局 1200 额度；如果截断被当成成功（refillBase=2000）就会被放行
			const verdict = guard({ name: "write", arguments: { file_path: "lib/a.js", content: "y".repeat(1500) }, agent: exec.agent });
			assert.ok(typeof verdict === "string" && /Blocked/.test(verdict), `截断后不应解锁编辑，实际: ${verdict}`);
		},
	);
});

test("正常 stop 不误报截断", async () => {
	await withFetch(
		async () => sseResponse([delta("```js\nconsole.log(1)\n```"), finish("stop"), "data: [DONE]\n\n"]),
		async () => {
			const ctx = makeCtx();
			apply(ctx, config());
			const out = await ctx.toolsMap.get("ask_ai_code").execute({ task: "x", paths: [] }, { agent: { session: { id: "ok" } } });
			assert.ok(!/CUT OFF/.test(String(out)), "正常结束不应被标记为截断");
			assert.match(String(out), /console\.log/);
		},
	);
});

test("非流式响应里的 finish_reason=length 同样要判为截断", async () => {
	const payload = { choices: [{ message: { content: "### FILE: a.js\n```js\nhalf" }, finish_reason: "length" }], usage: { prompt_tokens: 5, completion_tokens: 9 } };
	await withFetch(
		async () => new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } }),
		async () => {
			const ctx = makeCtx();
			apply(ctx, config());
			const out = await ctx.toolsMap.get("ask_ai").execute({ prompt: "x" }, { agent: { session: { id: "json" } } });
			assert.match(String(out), /CUT OFF/);
		},
	);
});
