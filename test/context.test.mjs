/**
 * 上下文传递的测试（审计 F11）。
 *
 * 三个具体缺陷：
 *   1. 字节/字符混用——`info.size` 是字节，累加却用 `content.length`（字符）。
 *      中文文件因此被低估约 3 倍，预算形同虚设。
 *   2. 同一路径重复出现时被重复发送，白烧一倍上下文。
 *   3. 超过 `codeMaxFiles` 的路径被静默丢弃：顾问没拿到，模型也不知道。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply } from "../lib/index.js";

function makeCtx(cwd) {
	const tools = new Map();
	return {
		get(name) {
			if (name === "credentials") return { resolve: async () => ({ value: "k" }) };
			if (name === "workingDirectory") return { get: () => cwd };
			return undefined;
		},
		tools: { register: (t) => tools.set(t.name, t), guard() {} },
		toolsMap: tools,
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
	codeMaxFiles: 8,
	codeFileBytes: 100000,
	codeTotalBytes: 400000,
	systemPrompt: "s",
	codeSystemPrompt: "c",
	gate: { enabled: false },
	...over,
});

/** 捕获实际发出去的 prompt。 */
function fetchSpy() {
	const calls = [];
	const fn = async (url, init) => {
		calls.push(String(init?.body ?? ""));
		return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
	return { fn, calls };
}

async function withWorkspace(fn) {
	const root = await mkdtemp(join(tmpdir(), "ctx-"));
	try {
		await mkdir(join(root, "lib"), { recursive: true });
		await writeFile(join(root, "lib", "a.js"), "export const a = 1;\n", "utf8");
		await writeFile(join(root, "lib", "b.js"), "export const b = 2;\n", "utf8");
		await fn(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

async function runTool(root, paths, over = {}) {
	const spy = fetchSpy();
	const original = globalThis.fetch;
	globalThis.fetch = spy.fn;
	try {
		const ctx = makeCtx(root);
		apply(ctx, config(over));
		const out = await ctx.toolsMap.get("ask_ai_code").execute({ task: "t", paths }, { agent: { session: { id: `ctx-${Math.random()}` } } });
		return { out, body: spy.calls[0] ?? "" };
	} finally {
		globalThis.fetch = original;
	}
}

test("重复路径只发送一次", async () => {
	await withWorkspace(async (root) => {
		const { body } = await runTool(root, ["lib/a.js", "lib/a.js", "lib/a.js"]);
		const occurrences = body.split("### FILE: lib/a.js").length - 1;
		assert.equal(occurrences, 1, `应当只出现一次，实际 ${occurrences} 次`);
	});
});

test("超过 codeMaxFiles 的路径要明确告知，而不是静默丢弃", async () => {
	await withWorkspace(async (root) => {
		const { body } = await runTool(root, ["lib/a.js", "lib/b.js"], { codeMaxFiles: 1 });
		assert.match(body, /NOT INCLUDED/, "必须告诉顾问还有文件没给");
		assert.match(body, /lib\/b\.js/, "未包含的文件名要写出来");
	});
});

test("上下文预算按字节计，中文文件不会被低估 3 倍", async () => {
	await withWorkspace(async (root) => {
		// 3000 个汉字 ≈ 9000 字节。预算设 6000 字节：按字节算装不下，按字符算（3000）会误判为装得下。
		await writeFile(join(root, "lib", "zh.js"), `export const s = "${"汉".repeat(3000)}";\n`, "utf8");
		const { body } = await runTool(root, ["lib/zh.js"], { codeTotalBytes: 6000, codeFileBytes: 100000 });
		assert.match(body, /skipped: total budget exhausted/, "超预算时应被跳过");
	});
});

test("同一目录下的普通文件照常发送，并在上下文行里报告字节数", async () => {
	await withWorkspace(async (root) => {
		const { body } = await runTool(root, ["lib/a.js", "lib/b.js"]);
		assert.match(body, /### FILE: lib\/a\.js/);
		assert.match(body, /### FILE: lib\/b\.js/);
		assert.match(body, /# context: 2 file\(s\), \d+ bytes/);
	});
});
