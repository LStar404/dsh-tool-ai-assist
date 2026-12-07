/**
 * 闸门状态的生命周期测试。
 *
 * 审计 F9：`gateStates` 是永不清理的 Map，会话结束不释放；没有 session id 时用 agent 对象当键，
 * 强引用整个 agent。这里验证修复后的三点：有上界、活跃会话不被淘汰、dispose 能释放。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { apply, gateStateCount } from "../lib/index.js";

function makeCtx() {
	const tools = new Map();
	const handlers = new Map();
	let guardFn;
	return {
		get(name) {
			if (name === "credentials") return { resolve: async () => ({ value: "k" }) };
			if (name === "workingDirectory") return { get: () => process.cwd() };
			return undefined;
		},
		tools: { register: (tool) => tools.set(tool.name, tool), guard: (fn) => { guardFn = fn; } },
		on(event, fn) {
			handlers.set(event, fn);
		},
		toolsMap: tools,
		getGuard: () => guardFn,
		handlers,
	};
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

const write = (agent, size = 500) => ({
	name: "write",
	arguments: { file_path: "lib/a.js", content: "x".repeat(size) },
	agent,
});

test("状态数有上界：灌 1500 个会话也不会无限增长", () => {
	const ctx = makeCtx();
	apply(ctx, config());
	const guard = ctx.getGuard();
	for (let i = 0; i < 1500; i += 1) guard(write({ session: { id: `bounded-${i}` } }, 100));
	assert.ok(gateStateCount() <= 512, `expected <=512, got ${gateStateCount()}`);
});

test("同一会话的额度在多次调用之间保持（状态确实按会话隔离）", () => {
	const ctx = makeCtx();
	apply(ctx, config());
	const guard = ctx.getGuard();
	const agent = { session: { id: "persist-1" } };
	assert.equal(guard(write(agent, 1000)), undefined, "第一次 1000 字符在 1200 额度内");
	const verdict = guard(write(agent, 500));
	assert.ok(typeof verdict === "string" && /Blocked/.test(verdict), `额度应当已耗尽，实际: ${verdict}`);
});

test("不同会话之间互不影响", () => {
	const ctx = makeCtx();
	apply(ctx, config());
	const guard = ctx.getGuard();
	assert.equal(guard(write({ session: { id: "iso-a" } }, 1000)), undefined);
	assert.equal(guard(write({ session: { id: "iso-b" } }, 1000)), undefined, "另一个会话应有自己的 1200 额度");
});

test("没有 session id 时用 WeakMap 键，不再把 agent 当 Map 键（不泄漏）", () => {
	const ctx = makeCtx();
	apply(ctx, config());
	const guard = ctx.getGuard();
	const before = gateStateCount();
	for (let i = 0; i < 200; i += 1) guard(write({}, 100));
	assert.equal(gateStateCount(), before, "无 session id 的对象键不应进入有界 Map");
});

test("dispose 钩子释放状态", () => {
	const ctx = makeCtx();
	apply(ctx, config());
	const guard = ctx.getGuard();
	for (let i = 0; i < 20; i += 1) guard(write({ session: { id: `dispose-${i}` } }, 100));
	assert.ok(gateStateCount() > 0);
	const release = ctx.handlers.get("dispose");
	assert.ok(typeof release === "function", "应当注册了 dispose 钩子");
	release();
	assert.equal(gateStateCount(), 0);
});
