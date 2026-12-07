#!/usr/bin/env node
/**
 * 生成「旧 guard 的黄金裁决序列」。
 *
 * 为什么要它：RFC 要求 `policy.mode: legacy` 的行为与改动前**逐位相同**。
 * 唯一能证明这一点的方法是：在**改动前**把一段固定调用序列的裁决录下来，改动后重放对比。
 * 若事后才录，对比就是循环论证。
 *
 * 记录的是归一化结果，不是原始字符串——这样改一句提示语不会误报，但改了判定一定报警。
 *
 * 用法：node test/fixtures/gen-golden.mjs > test/fixtures/legacy-gate-golden.json
 */
import { apply } from "../../lib/index.js";

function makeCtx() {
	const tools = new Map();
	let guardFn;
	const events = [];
	return {
		get(name) {
			if (name === "credentials") return { resolve: async () => ({ value: "k" }) };
			if (name === "workingDirectory") return { get: () => process.cwd() };
			return undefined;
		},
		tools: { register: (t) => tools.set(t.name, t), guard: (fn) => { guardFn = fn; } },
		emit: (name, payload) => events.push({ name, payload }),
		getGuard: () => guardFn,
		events,
		toolsMap: tools,
	};
}

const CONFIG = {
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
};

/** 把裁决归一化成一个稳定的标签。 */
function classify(verdict) {
	if (verdict === undefined) return "allow";
	const text = String(verdict);
	if (/consecutive source edits/.test(text)) return "block:streak";
	if (/self-edit credit is down/.test(text)) return "block:credit";
	if (/actions have run since the last consultation/.test(text)) return "block:periodic";
	return `block:other(${text.slice(0, 40)})`;
}

/** 固定的调用序列：覆盖琐碎/源码/文档/未识别 shell/shell 写源码/委托六类。 */
const SEQUENCE = [];
const push = (call) => SEQUENCE.push(call);
for (let i = 0; i < 6; i += 1) push({ name: "write", arguments: { file_path: "lib/a.js", content: "x".repeat(40) } });
for (let i = 0; i < 6; i += 1) push({ name: "write", arguments: { file_path: "lib/b.js", content: "y".repeat(300) } });
push({ name: "write", arguments: { file_path: "notes/x.md", content: "z".repeat(5000) } });
push({ name: "ops_bash", arguments: { command: "npm test" } });
push({ name: "ops_bash", arguments: { command: "cat > lib/c.py <<'EOF'\nprint(1)\nEOF" } });
push({ name: "spawn_teammate", arguments: { prompt: "do something" } });
for (let i = 0; i < 8; i += 1) push({ name: "edit", arguments: { file_path: "lib/a.js", old_string: "a".repeat(120), new_string: "b".repeat(120) } });
push({ name: "read", arguments: { path: "lib/a.js" } });
for (let i = 0; i < 3; i += 1) push({ name: "write", arguments: { file_path: "lib/d.ts", content: "q".repeat(900) } });

const ctx = makeCtx();
apply(ctx, CONFIG);
const guard = ctx.getGuard();
const agent = { session: { id: "golden-fixed-session" } };
const verdicts = SEQUENCE.map((call) => classify(guard({ ...call, agent })));

process.stdout.write(`${JSON.stringify({ capturedFrom: "pre-policy-mode", verdicts }, null, 0)}\n`);
