/**
 * 端到端测试：直接驱动插件的 `execute()`，用假的 fetch 喂各种 SSE 流。
 *
 * 为什么必须端到端而不是只测分帧器：审计 F3 的症状不是"解析错了"，而是"静默挂起"——
 * 帧不出队 → 文本为空 → 一路到 idle 超时。只有跑完整条路径才能证明这个症状消失了。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { apply } from "../lib/index.js";

/** 造一个分块吐字节的 fetch 响应。 */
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

/** 装一个最小的 ctx，返回捕获到的工具表与闸门函数。 */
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

const baseConfig = (over = {}) => ({
	apiFormat: "openai-chat",
	baseUrl: "https://example.invalid/v1",
	model: "test-model",
	keyRef: "AI_ASSIST_TEST_KEY",
	headers: {},
	maxTokens: 1024,
	timeoutMs: 2000,
	idleTimeoutMs: 400,
	toolName: "ask_ai",
	assistantLabel: "AI",
	codeMaxFiles: 4,
	codeFileBytes: 100000,
	codeTotalBytes: 200000,
	systemPrompt: "sys",
	codeSystemPrompt: "code-sys",
	gate: { enabled: false },
	...over,
});

async function askOnce(chunks, { config = {}, apiFormat = "openai-chat" } = {}) {
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => sseResponse(chunks);
	try {
		const ctx = makeCtx();
		apply(ctx, baseConfig({ apiFormat, ...config }));
		const tool = ctx.toolsMap.get("ask_ai");
		assert.ok(tool, "ask_ai should be registered");
		return await tool.execute({ prompt: "hello" }, { agent: { session: { id: "s1" } } });
	} finally {
		globalThis.fetch = originalFetch;
	}
}

const chatDelta = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const chatDone = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`;

test("LF 流：正常拼出文本（回归基线）", async () => {
	const out = await askOnce([chatDelta("Hel"), chatDelta("lo"), chatDone, "data: [DONE]\n\n"]);
	assert.equal(out.trim(), "Hello");
});

test("CRLF 流：修复后同样能拼出文本，而不是挂到超时（审计 F3）", async () => {
	const crlf = (s) => s.replace(/\n/g, "\r\n");
	const out = await askOnce([crlf(chatDelta("Hel")), crlf(chatDelta("lo")), crlf(chatDone), crlf("data: [DONE]\r\n\r\n")]);
	assert.equal(out.trim(), "Hello", "CRLF 网关必须和非 CRLF 网关表现一致");
});

test("帧被任意切开（逐字节）也不丢内容", async () => {
	const payload = chatDelta("abc") + chatDelta("def") + chatDone + "data: [DONE]\n\n";
	const chunks = [...payload]; // 一个字符一个 chunk，最苛刻
	const out = await askOnce(chunks);
	assert.equal(out.trim(), "abcdef");
});

test("Anthropic 的 event: 行不影响解析", async () => {
	const chunks = [
		`event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":11,"output_tokens":0}}}\n\n`,
		`event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"phi"}}\n\n`,
		`event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":7}}\n\n`,
		`event: message_stop\ndata: {"type":"message_stop"}\n\n`,
	];
	const out = await askOnce(chunks, { apiFormat: "anthropic" });
	assert.match(out, /phi/);
	assert.match(out, /in 11 \/ out 7 tokens/);
});

test("provider 错误帧被如实上报，而不是当成空回答", async () => {
	// 注意：插件的设计是「错误也作为普通工具返回值传回」，而不是抛异常。
	// 好处是模型一定能看到错误；坏处是调用方无法用返回值类型区分成败（见审计 F14 的结构化遥测建议）。
	const originalFetch = globalThis.fetch;
	globalThis.fetch = async () => sseResponse([`data: ${JSON.stringify({ error: { message: "quota exceeded" } })}\n\n`]);
	try {
		const ctx = makeCtx();
		apply(ctx, baseConfig());
		const out = await ctx.toolsMap.get("ask_ai").execute({ prompt: "x" }, { agent: { session: { id: "s" } } });
		assert.match(String(out), /quota exceeded/);
		assert.match(String(out), /provider error/);
	} finally {
		globalThis.fetch = originalFetch;
	}
});
