/**
 * 黄金裁决序列对比：证明 `policy.mode` 没有改动既有行为。
 *
 * `test/fixtures/legacy-gate-golden.json` 是在**改动前**录下来的（见 gen-golden.mjs）。
 * 那个 fixture 录完就一直没被任何测试消费过——本文件接上它。
 *
 * 三个断言：
 *   1. 不写 `policy` 配置时，裁决序列与改动前**逐项相同**；
 *   2. 显式写 `policy.mode: "legacy"` 时，同样相同（用户可能显式配置）；
 *   3. 换成某个策略模式时，裁决序列**必须发生变化**——否则说明策略分支根本没接上，
 *      前两条断言就会因为"两边都没生效"而虚假通过。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { apply } from "../lib/index.js";

const GOLDEN = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/legacy-gate-golden.json"), "utf8"));

function makeCtx() {
	const tools = new Map();
	let guardFn;
	return {
		get(name) {
			if (name === "credentials") return { resolve: async () => ({ value: "k" }) };
			if (name === "workingDirectory") return { get: () => process.cwd() };
			return undefined;
		},
		tools: { register: (t) => tools.set(t.name, t), guard: (fn) => { guardFn = fn; } },
		emit: () => {},
		getGuard: () => guardFn,
	};
}

const CONFIG = (over = {}) => ({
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
	gate: {
		enabled: true,
		trivialChars: 60,
		freeChars: 1200,
		refillRatio: 1.3,
		refillBase: 2000,
		maxConsecutiveSelfEdits: 12,
		consultEveryActions: 25,
	},
	...over,
});

/** 与 gen-golden.mjs 逐字一致的调用序列。 */
function sequence() {
	const seq = [];
	const push = (c) => seq.push(c);
	for (let i = 0; i < 6; i += 1) push({ name: "write", arguments: { file_path: "lib/a.js", content: "x".repeat(40) } });
	for (let i = 0; i < 6; i += 1) push({ name: "write", arguments: { file_path: "lib/b.js", content: "y".repeat(300) } });
	push({ name: "write", arguments: { file_path: "notes/x.md", content: "z".repeat(5000) } });
	push({ name: "ops_bash", arguments: { command: "npm test" } });
	push({ name: "ops_bash", arguments: { command: "cat > lib/c.py <<'EOF'\nprint(1)\nEOF" } });
	push({ name: "spawn_teammate", arguments: { prompt: "do something" } });
	for (let i = 0; i < 8; i += 1) push({ name: "edit", arguments: { file_path: "lib/a.js", old_string: "a".repeat(120), new_string: "b".repeat(120) } });
	push({ name: "read", arguments: { path: "lib/a.js" } });
	for (let i = 0; i < 3; i += 1) push({ name: "write", arguments: { file_path: "lib/d.ts", content: "q".repeat(900) } });
	return seq;
}

/** 与 gen-golden.mjs 逐字一致的归一化。 */
function classify(verdict) {
	if (verdict === undefined) return "allow";
	const text = String(verdict);
	if (/consecutive source edits/.test(text)) return "block:streak";
	if (/self-edit credit is down/.test(text)) return "block:credit";
	if (/actions have run since the last consultation/.test(text)) return "block:periodic";
	return `block:other(${text.slice(0, 40)})`;
}

function replay(config) {
	const ctx = makeCtx();
	apply(ctx, config);
	const guard = ctx.getGuard();
	// 每次重放必须用新的会话 id：gateStates 按 id 缓存，复用会继承上一次的额度与 streak。
	const agent = { session: { id: `golden-replay-${Math.random().toString(36).slice(2)}` } };
	return sequence().map((call) => classify(guard({ ...call, agent })));
}

test("golden fixture 是被实际消费的（不是摆设）", () => {
	assert.equal(GOLDEN.capturedFrom, "pre-policy-mode");
	assert.ok(Array.isArray(GOLDEN.verdicts) && GOLDEN.verdicts.length > 20);
	assert.equal(GOLDEN.verdicts.length, sequence().length, "the replayed sequence must be the same length as the recorded one");
});

test("不写 policy 配置：裁决序列与改动前逐项相同", () => {
	assert.deepEqual(replay(CONFIG()), GOLDEN.verdicts);
});

test("显式 policy.mode=\"legacy\"：裁决序列同样逐项相同", () => {
	assert.deepEqual(replay(CONFIG({ policy: { mode: "legacy", options: {} } })), GOLDEN.verdicts);
});

test("策略模式必须真的改变裁决序列（否则前两条是虚假通过）", () => {
	// s1 = 只记录不拦：所有动作都应放行，序列必然与 legacy 不同
	const s1 = replay(CONFIG({ policy: { mode: "s1", options: {} } }));
	assert.notDeepEqual(s1, GOLDEN.verdicts, "policy mode must not be a no-op");
	assert.ok(s1.every((v) => v === "allow"), "S1 blocks nothing");

	// s6 = 范围绑定：没有 code 咨询就没有文件授权，源码写入必须被拦
	const s6 = replay(CONFIG({ policy: { mode: "s6", options: {} } }));
	assert.notDeepEqual(s6, GOLDEN.verdicts);
	assert.ok(s6.some((v) => v.startsWith("block:")), "S6 must block uncovered source writes");
});
