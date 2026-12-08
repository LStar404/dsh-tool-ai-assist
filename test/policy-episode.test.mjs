/**
 * 策略模式下的**完整 episode**（而不是单次裁决）。
 *
 * 单元测试证明了"单个动作的裁决正确"，但上线风险在别处：**真实模型会怎么走这条路**。
 * 最具体的担忧是 S6——它的编辑权只来自 `ask_ai_code`。如果模型习惯用 `ask_ai` 问问题，
 * 它会一直被拦。本文件把这条路径整条跑一遍（含真实的 tool.execute + 假 SSE），确认：
 *
 *   1. 只用 `ask_ai` 时，S6 **确实**一直拦——这是设计，不是 bug；
 *   2. 但拦阻信息**明确要求改用 `ask_ai_code`**，所以不会把人困死；
 *   3. 一旦调用 `ask_ai_code` 覆盖了文件，**同一文件立刻放行**；
 *   4. `gate.shellDetection: "strict"` 在策略模式下**依然生效**（它不属于被接管的字段）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../lib/index.js";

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
const delta = (c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`;
const done = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`;
const DONE = "data: [DONE]\n\n";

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
		toolsMap: tools,
		getGuard: () => guardFn,
	};
}

const cfg = (over = {}) => ({
	apiFormat: "openai-chat",
	baseUrl: "https://example.invalid/v1",
	model: "m",
	keyRef: "K",
	headers: {},
	maxTokens: 512,
	timeoutMs: 2000,
	idleTimeoutMs: 500,
	toolName: "ask_ai",
	assistantLabel: "AI",
	codeMaxFiles: 8,
	codeFileBytes: 100000,
	codeTotalBytes: 200000,
	systemPrompt: "s",
	codeSystemPrompt: "c",
	gate: { enabled: true, trivialChars: 60, freeChars: 300, refillRatio: 1.3, refillBase: 2000, maxConsecutiveSelfEdits: 12, consultEveryActions: 0 },
	...over,
});

/** 起一个临时工作区，跑完自动清理。 */
async function inWorkspace(fn) {
	const dir = mkdtempSync(join(tmpdir(), "episode-"));
	const cwd = process.cwd();
	const originalFetch = globalThis.fetch;
	try {
		process.chdir(dir);
		return await fn(dir);
	} finally {
		globalThis.fetch = originalFetch;
		process.chdir(cwd);
		rmSync(dir, { recursive: true, force: true });
	}
}

const ANSWER = ["```js\n", "export const a = 2;\n", "```\n"];

test("S6 完整 episode：只用 ask_ai 会被持续拦，但信息指向 ask_ai_code，且改用它即可解锁", async () => {
	await inWorkspace(async () => {
		writeFileSync("target.js", "export const a = 1;\n", "utf8");
		globalThis.fetch = async () => sseResponse([...ANSWER.map(delta), done, DONE]);

		const ctx = makeCtx();
		apply(ctx, cfg({ policy: { mode: "s6", options: { freeChars: 300 } } }));
		const guard = ctx.getGuard();
		const agent = { session: { id: "episode-s6" } };
		const askAi = ctx.toolsMap.get("ask_ai");
		const askCode = ctx.toolsMap.get("ask_ai_code");
		const writeTarget = () => ({
			name: "write",
			// 500 字符 > policy.options.freeChars(300)，所以引导额度不足以覆盖它
			arguments: { file_path: "target.js", content: "x".repeat(500) },
			agent,
		});

		// ① 开局：超出引导额度（freeChars=300）的写入被拦
		const first = guard(writeTarget());
		assert.equal(typeof first, "string");
		assert.match(first, /ask_ai_code/, "the block must name the tool that unblocks it");

		// ② 模型走错路：用 ask_ai 问（纯思考，不产生文件授权）
		await askAi.execute({ prompt: "how should I change target.js?" }, { agent });

		// ③ 仍然被拦——这是 S6 的设计（一次无关咨询不该解锁任何文件）
		const second = guard(writeTarget());
		assert.equal(typeof second, "string", "a think-only consultation grants no file scope");

		// ④ 模型走对路：ask_ai_code 覆盖 target.js
		const answer = await askCode.execute({ task: "bump a", paths: ["target.js"] }, { agent });
		assert.match(String(answer), /export const a = 2/);

		// ⑤ 同一文件放行
		assert.equal(guard(writeTarget()), undefined, "the covered file is now authorised");

		// ⑥ 但没被覆盖的文件仍然被拦（S6 与 S3 的分界）
		const other = guard({ name: "write", arguments: { file_path: "other.js", content: "y".repeat(400) }, agent });
		assert.equal(typeof other, "string");
	});
});

test("S6 完整 episode：琐碎修改始终免费（模型仍可做小步修补）", async () => {
	await inWorkspace(async () => {
		const ctx = makeCtx();
		apply(ctx, cfg({ policy: { mode: "s6", options: {} } }));
		const guard = ctx.getGuard();
		const agent = { session: { id: "episode-s6-trivial" } };
		const trivial = guard({ name: "write", arguments: { file_path: "tiny.js", content: "x".repeat(20) }, agent });
		assert.equal(trivial, undefined);
	});
});

test("策略模式下 gate.shellDetection 仍然生效（它不属于被接管的字段）", async () => {
	await inWorkspace(async () => {
		const mk = (strict) => {
			const ctx = makeCtx();
			apply(
				ctx,
				cfg({
					gate: { enabled: true, trivialChars: 60, freeChars: 100, refillRatio: 1.3, refillBase: 2000, maxConsecutiveSelfEdits: 99, consultEveryActions: 0, shellDetection: strict ? "strict" : "legacy" },
					// gate.freeChars 在策略模式下被忽略，所以额度必须从 policy.options 给
					policy: { mode: "s6", options: { freeChars: 100 } },
				}),
			);
			const guard = ctx.getGuard();
			const agent = { session: { id: `shell-${strict}-${Math.random().toString(36).slice(2)}` } };
			return guard({
				name: "ops_bash",
				arguments: { command: `sed -i 's/a/${"b".repeat(400)}/' lib/a.py` },
				agent,
			});
		};
		assert.equal(mk(false), undefined, "legacy detection does not treat sed -i as a source write");
		assert.equal(typeof mk(true), "string", "strict detection counts it, so S6 must block it");
	});
});

test("策略模式下 gate.freeChars 确实被忽略（这是文档写明的契约）", async () => {
	await inWorkspace(async () => {
		const run = (policyOptions) => {
			const ctx = makeCtx();
			apply(ctx, cfg({
				// gate 给一个很小的额度；策略模式不应使用它
				gate: { enabled: true, trivialChars: 60, freeChars: 50, refillRatio: 1.3, refillBase: 2000, maxConsecutiveSelfEdits: 12, consultEveryActions: 0 },
				policy: { mode: "s6", options: policyOptions },
			}));
			const agent = { session: { id: `contract-${Math.random().toString(36).slice(2)}` } };
			return ctx.getGuard()({ name: "write", arguments: { file_path: "a.js", content: "x".repeat(900) }, agent });
		};
		// gate.freeChars=50 alone would block a 900-char write; policy mode uses its own default (1200) => allows
		assert.equal(run({}), undefined, "policy mode must not inherit gate.freeChars");
		// ...but an explicit policy option DOES take effect
		assert.equal(typeof run({ freeChars: 300 }), "string", "policy.options.freeChars is the knob that counts");
	});
});

test("S1 完整 episode：什么都不拦（对照组，证明上面拦的是策略而非 bug）", async () => {
	await inWorkspace(async () => {
		const ctx = makeCtx();
		apply(ctx, cfg({ policy: { mode: "s1", options: {} } }));
		const guard = ctx.getGuard();
		const agent = { session: { id: "episode-s1" } };
		assert.equal(guard({ name: "write", arguments: { file_path: "big.js", content: "x".repeat(5000) }, agent }), undefined);
		assert.equal(guard({ name: "write", arguments: { file_path: "other.js", content: "y".repeat(5000) }, agent }), undefined);
	});
});
