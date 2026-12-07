/**
 * 两个**可选**的闸门增强（默认关闭，保持与旧版一致）：
 *   1. gate.shellDetection = "strict"：补齐审计里实测可绕过 legacy 检测的九类 shell 写法；
 *   2. gate.trivialBudgetChars > 0：给"≤60 字符的琐碎修改"设一个会话级累计上界。
 * 外加一条死配置检测：periodic 比 streak 更晚触发时发一个 config-warning 事件。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { apply, shellSourceWrite } from "../lib/index.js";

function makeCtx() {
	const tools = new Map();
	const events = [];
	let guardFn;
	return {
		get(name) {
			if (name === "credentials") return { resolve: async () => ({ value: "k" }) };
			if (name === "workingDirectory") return { get: () => process.cwd() };
			return undefined;
		},
		tools: { register: (tool) => tools.set(tool.name, tool), guard: (fn) => { guardFn = fn; } },
		emit: (name, payload) => events.push({ name, payload }),
		toolsMap: tools,
		getGuard: () => guardFn,
		events,
	};
}

const config = (gate = {}) => ({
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
	gate: { enabled: true, trivialChars: 60, freeChars: 1200, refillRatio: 1.3, refillBase: 2000, maxConsecutiveSelfEdits: 12, consultEveryActions: 0, ...gate },
});

const bash = (agent, command) => ({ name: "ops_bash", arguments: { command }, agent });

test("shellSourceWrite：legacy 档与原正则逐字等价", () => {
	// 原实现识别的
	assert.ok(shellSourceWrite("cat > lib/a.py <<'EOF'", "legacy"));
	assert.ok(shellSourceWrite("Set-Content lib/a.js 'x'", "legacy"));
	// 原实现漏掉的，legacy 档必须仍然漏（保证兼容，不是修好了）
	for (const c of [
		`node -e "require('fs').writeFileSync('lib/a.js','x')"`,
		`sed -i 's/a/b/' lib/a.py`,
		`git apply fix.patch`,
		`cp /tmp/gen.js lib/a.js`,
	]) {
		assert.equal(shellSourceWrite(c, "legacy"), null, `legacy 应保持漏检: ${c}`);
	}
});

test("shellSourceWrite：strict 档补齐九类绕过", () => {
	const bypasses = [
		[`node -e "require('fs').writeFileSync('lib/a.js','x')"`, "node-inline-write"],
		[`sed -i 's/return 1/return 2/' lib/a.py`, "sed-in-place"],
		[`git apply fix.patch`, "patch-apply"],
		[`cp /tmp/gen.js lib/a.js`, "copy-onto-source"],
		[`mv /tmp/gen.ts lib/a.ts`, "copy-onto-source"],
		[`python - <<'EOF'`, "heredoc-write"],
		[`perl -pi -e 's/a/b/' lib/a.pl`, "perl-in-place"],
		[`dd if=/tmp/x of=lib/a.c`, "dd-of"],
		[`patch -p1 < fix.diff`, "patch-apply"],
	];
	for (const [command, mechanism] of bypasses) {
		const hit = shellSourceWrite(command, "strict");
		assert.ok(hit, `strict 应命中: ${command}`);
		assert.equal(hit.mechanism, mechanism, command);
	}
	// 不误伤普通构建/测试
	for (const command of ["npm test", "cargo build --release", "python -m pytest -q", "ls -la src", "cp a.md b.md"]) {
		assert.equal(shellSourceWrite(command, "strict"), null, `误伤: ${command}`);
	}
});

test("strict 档下 shell 写入会计费（额度耗尽即被拦）", () => {
	const ctx = makeCtx();
	apply(ctx, config({ shellDetection: "strict", freeChars: 200, maxConsecutiveSelfEdits: 99 }));
	const guard = ctx.getGuard();
	const agent = { session: { id: "strict-1" } };
	// sed -i 命令长度 > 200，strict 下应被当作 shell 写入并扣额度 → 拦
	const verdict = guard(bash(agent, `sed -i 's/a/${"b".repeat(300)}/' lib/a.py`));
	assert.ok(typeof verdict === "string" && /Blocked/.test(verdict), `strict 下应拦: ${verdict}`);
});

test("legacy 档下同一条命令放行（证明默认行为未被改变）", () => {
	const ctx = makeCtx();
	apply(ctx, config({ shellDetection: "legacy", freeChars: 200, maxConsecutiveSelfEdits: 99 }));
	const guard = ctx.getGuard();
	const verdict = guard(bash({ session: { id: "legacy-1" } }, `sed -i 's/a/${"b".repeat(300)}/' lib/a.py`));
	assert.equal(verdict, undefined, "legacy 档必须保持旧行为");
});

test("trivialBudgetChars：累计超限后琐碎修改开始计费", () => {
	const ctx = makeCtx();
	apply(ctx, config({ trivialChars: 50, trivialBudgetChars: 100, freeChars: 0, maxConsecutiveSelfEdits: 99 }));
	const guard = ctx.getGuard();
	const agent = { session: { id: "trivial-1" } };
	const tiny = () => ({ name: "write", arguments: { file_path: "lib/a.js", content: "x".repeat(50) }, agent });
	assert.equal(guard(tiny()), undefined, "第一次 50 字符在累计上界内，免费");
	assert.equal(guard(tiny()), undefined, "第二次 50 字符用满 100，仍免费");
	const third = guard(tiny());
	assert.ok(typeof third === "string" && /Blocked/.test(third), `超过累计上界后应开始计费并被拦: ${third}`);
});

test("trivialBudgetChars 默认 0 = 不设上界（旧行为）", () => {
	const ctx = makeCtx();
	apply(ctx, config({ trivialChars: 50, freeChars: 0, maxConsecutiveSelfEdits: 99 }));
	const guard = ctx.getGuard();
	const agent = { session: { id: "trivial-off" } };
	for (let i = 0; i < 50; i += 1) {
		const verdict = guard({ name: "write", arguments: { file_path: "lib/a.js", content: "x".repeat(50) }, agent });
		assert.equal(verdict, undefined, `第 ${i} 次仍应免费`);
	}
});

test("死配置检测：periodic 晚于 streak 时发出 config-warning", () => {
	const ctx = makeCtx();
	apply(ctx, config({ consultEveryActions: 25, maxConsecutiveSelfEdits: 12 }));
	const warning = ctx.events.find((e) => e.name === "ai-assist/config-warning");
	assert.ok(warning, "默认配置（25 > 12）应当发出警告");
	assert.equal(warning.payload.code, "periodic-unreachable");
});

test("死配置检测：periodic 早于 streak 或无 streak 时不警告", () => {
	for (const gate of [
		{ consultEveryActions: 8, maxConsecutiveSelfEdits: 12 }, // period 先于 streak：可达
		{ consultEveryActions: 0, maxConsecutiveSelfEdits: 12 }, // period 关闭：不适用
	]) {
		const ctx = makeCtx();
		apply(ctx, config(gate));
		assert.equal(ctx.events.filter((e) => e.name === "ai-assist/config-warning").length, 0, JSON.stringify(gate));
	}
});
