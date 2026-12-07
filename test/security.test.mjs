/**
 * 安全默认值的端到端测试：`ask_ai_code` 不得把密钥或工作区之外的文件发给外部模型。
 *
 * 这是审计里的 P0（F1）：读到的内容会原样进入发往第三方端点的 prompt，
 * 而模型可能被仓库里的提示注入指使去读 `.env`。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, isSensitivePath, isInsideWorkspace } from "../lib/index.js";

function makeCtx(cwd) {
	const tools = new Map();
	return {
		get(name) {
			if (name === "credentials") return { resolve: async () => ({ value: "test-key" }) };
			if (name === "workingDirectory") return { get: () => cwd };
			return undefined;
		},
		tools: { register: (tool) => tools.set(tool.name, tool), guard() {} },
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
	timeoutMs: 2000,
	idleTimeoutMs: 2000,
	toolName: "ask_ai",
	assistantLabel: "AI",
	codeMaxFiles: 8,
	codeFileBytes: 100000,
	codeTotalBytes: 200000,
	systemPrompt: "s",
	codeSystemPrompt: "c",
	gate: { enabled: false },
	...over,
});

/** 记录是否真的发出了请求。 */
function fetchSpy() {
	const calls = [];
	const fn = async (url, init) => {
		calls.push({ url, body: init?.body });
		return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	};
	return { fn, calls };
}

async function withWorkspace(fn) {
	const root = await mkdtemp(join(tmpdir(), "ai-assist-sec-"));
	try {
		await mkdir(join(root, "lib"), { recursive: true });
		await writeFile(join(root, "lib", "a.js"), "export const a = 1;\n", "utf8");
		await writeFile(join(root, ".env"), "OPENAI_KEY=sk-secret\n", "utf8");
		await writeFile(join(root, ".env.example"), "OPENAI_KEY=\n", "utf8");
		await writeFile(join(root, "id_rsa"), "-----BEGIN PRIVATE KEY-----\n", "utf8");
		await writeFile(join(root, "server.pem"), "cert\n", "utf8");
		await fn(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test("isSensitivePath 认得出密钥与凭据，但放过模板", () => {
	for (const p of [".env", "a/.env", ".env.local", "id_rsa", "deploy.pem", "x.key", ".npmrc", "/home/u/.ssh/id_ed25519", "C:\\Users\\u\\.aws\\credentials"]) {
		assert.equal(isSensitivePath(p), true, p);
	}
	for (const p of [".env.example", "lib/a.js", "README.md", "cert.pub", "notes.txt"]) {
		assert.equal(isSensitivePath(p), false, p);
	}
});

test("isInsideWorkspace 拒绝 .. 逃逸与绝对路径外跳", () => {
	assert.equal(isInsideWorkspace("/w/proj", "/w/proj/lib/a.js"), true);
	assert.equal(isInsideWorkspace("/w/proj", "/w/proj"), true);
	assert.equal(isInsideWorkspace("/w/proj", "/w/proj/../other/a.js"), false);
	assert.equal(isInsideWorkspace("/w/proj", "/etc/passwd"), false);
	assert.equal(isInsideWorkspace("/w/proj", "/w/proj-evil/a.js"), false);
});

test("请求 .env 被拒绝，且不会发出任何网络请求", async () => {
	await withWorkspace(async (root) => {
		const spy = fetchSpy();
		const original = globalThis.fetch;
		globalThis.fetch = spy.fn;
		try {
			const ctx = makeCtx(root);
			apply(ctx, config());
			const out = await ctx.toolsMap.get("ask_ai_code").execute({ task: "read config", paths: [".env"] }, { agent: { session: { id: "s" } } });
			assert.match(String(out), /refused/i);
			assert.match(String(out), /\.env/);
			assert.equal(spy.calls.length, 0, "被拒绝时不得联系外部模型");
			assert.ok(!String(spy.calls[0]?.body ?? "").includes("sk-secret"));
		} finally {
			globalThis.fetch = original;
		}
	});
});

test("私钥文件同样被拒绝", async () => {
	await withWorkspace(async (root) => {
		const spy = fetchSpy();
		const original = globalThis.fetch;
		globalThis.fetch = spy.fn;
		try {
			const ctx = makeCtx(root);
			apply(ctx, config());
			const out = await ctx.toolsMap.get("ask_ai_code").execute({ task: "x", paths: ["id_rsa", "server.pem"] }, { agent: { session: { id: "s" } } });
			assert.match(String(out), /refused/i);
			assert.equal(spy.calls.length, 0);
		} finally {
			globalThis.fetch = original;
		}
	});
});

test("正常源码文件照常读取并发送（不因安全默认值而失效）", async () => {
	await withWorkspace(async (root) => {
		const spy = fetchSpy();
		const original = globalThis.fetch;
		globalThis.fetch = spy.fn;
		try {
			const ctx = makeCtx(root);
			apply(ctx, config());
			const out = await ctx.toolsMap.get("ask_ai_code").execute({ task: "x", paths: ["lib/a.js", ".env.example"] }, { agent: { session: { id: "s" } } });
			assert.equal(spy.calls.length, 1);
			const body = String(spy.calls[0].body);
			assert.match(body, /export const a = 1;/);
			assert.match(body, /OPENAI_KEY=/, "模板文件应当可读");
			assert.doesNotMatch(String(out), /refused/i);
		} finally {
			globalThis.fetch = original;
		}
	});
});

test("工作区之外的文件被拒绝（默认）", async () => {
	await withWorkspace(async (root) => {
		const spy = fetchSpy();
		const original = globalThis.fetch;
		globalThis.fetch = spy.fn;
		try {
			const ctx = makeCtx(root);
			apply(ctx, config());
			const out = await ctx.toolsMap.get("ask_ai_code").execute({ task: "x", paths: ["../../etc/hosts"] }, { agent: { session: { id: "s" } } });
			assert.match(String(out), /refused/i);
			assert.equal(spy.calls.length, 0);
		} finally {
			globalThis.fetch = original;
		}
	});
});

test("显式开启 allowSensitiveFiles 后才可读取（逃生口有效）", async () => {
	await withWorkspace(async (root) => {
		const spy = fetchSpy();
		const original = globalThis.fetch;
		globalThis.fetch = spy.fn;
		try {
			const ctx = makeCtx(root);
			apply(ctx, config({ allowSensitiveFiles: true }));
			await ctx.toolsMap.get("ask_ai_code").execute({ task: "x", paths: [".env"] }, { agent: { session: { id: "s" } } });
			assert.equal(spy.calls.length, 1);
			assert.match(String(spy.calls[0].body), /sk-secret/);
		} finally {
			globalThis.fetch = original;
		}
	});
});
