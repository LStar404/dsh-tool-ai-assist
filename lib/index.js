/**
 * dsh-tool-ai-assist —— 双模型分工插件：外部强模型出方案/写代码，主 Agent 负责执行与验证。
 *
 * 支持三种纯文本接口协议（apiFormat）：
 *   - openai-chat       (/chat/completions，默认，兼容 OpenAI / DeepSeek / OpenRouter / NewAPI / Ollama)
 *   - openai-responses  (/responses，兼容 OpenAI Responses API 及部分中转)
 *   - anthropic         (/messages，原生 Anthropic Claude API)
 *
 * 提供两个工具：
 *   <toolName>(prompt)             —— 通用请教（方案 / 根因 / review / 推导）
 *   <toolName>_code(task, paths[]) —— 写代码：自动读取指定文件并发送给外部模型，拿回完整文件或 diff
 *
 * 可选硬闸门（gate）：用字符额度、连续自改次数和周期性复核，约束主模型不要绕过顾问模型大改源码。
 *
 * @module dsh-tool-ai-assist
 */
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import z from "@deepseek-ai/schemastery";
import { SseFramer, sseData, isTruncationStop } from "./stream.mjs";
import { createPolicy, normalizeAction, PRESETS, DEFAULTS as POLICY_DEFAULTS } from "./policy/index.mjs";

export const name = "tool-ai-assist";
export const inject = ["tools"];

export const Config = z.object({
	// schemastery 没有 z.enum，用 union(const) 表达三选一，默认 openai-chat
	apiFormat: z
		.union([z.const("openai-chat"), z.const("openai-responses"), z.const("anthropic")])
		.default("openai-chat"),
	baseUrl: z.string().default("https://api.openai.com/v1"),
	model: z.string().default("gpt-4o"),
	keyRef: z.string().default("AI_ASSIST_API_KEY"),
	headers: z.dict(z.string()).default({}),
	maxTokens: z.number().step(1).min(64).default(16384),
	timeoutMs: z.number().step(1).min(1000).default(900000),
	/** 流式空闲超时：这么久没有任何数据就判定卡死并重试。 */
	idleTimeoutMs: z.number().step(1).min(1000).default(900000),
	toolName: z.string().default("ask_ai"),
	assistantLabel: z.string().default("AI"),
	codeMaxFiles: z.number().step(1).min(1).default(12),
	codeFileBytes: z.number().step(1).min(1024).default(120000),
	codeTotalBytes: z.number().step(1).min(1024).default(400000),
	/**
	 * 允许把敏感文件（.env / 私钥 / 云凭据）发给外部模型。默认 false。
	 * 默认拒绝的理由：`ask_ai_code` 读到的内容会**原样发给第三方端点**，
	 * 一条 `.env` 就足以泄露全部密钥，而模型可能因为提示注入而去读它。
	 */
	allowSensitiveFiles: z.boolean().default(false),
	/** 允许读取工作区之外的路径。默认 false。 */
	allowOutsideWorkspace: z.boolean().default(false),
	systemPrompt: z.string().default(
		"You are the senior engineer consulted by an autonomous coding agent. The agent has the tools and will execute what you produce. Answer with directly usable output: concrete steps, complete code, exact commands, and the reasoning that matters. No filler, no apologies, no offers to help further.",
	),
	codeSystemPrompt: z.string().default(
		[
			"You are the coder in a two-model pipeline. An automated orchestrator on the user's machine applies your output VERBATIM using its own file and shell tools, then compiles and tests it. It cannot ask you follow-up questions, so everything it needs must be in your answer.",
			"",
			"Output rules:",
			'- DEFAULT: return COMPLETE files, each as a line "### FILE: <exact path>" followed by ONE fenced code block with the file\'s full new content. The orchestrator overwrites the whole file with what you return, so the block must be complete and compile as-is.',
			"- Only when a file is very large (more than ~500 lines) and the change is small, return a unified diff instead, in ONE fenced diff block using workspace-relative paths (--- a/<rel>, +++ b/<rel>) that git apply accepts.",
			"- Use exactly the paths you were given (or the new paths the task names).",
			'- Put any shell commands the orchestrator must run into ONE fenced bash block headed "# verify".',
			"- No prose outside code blocks, except at most two short lines at the very end.",
		].join("\n"),
	),
	gate: z.object({
		enabled: z.boolean().default(true),
		/** 单次改动小于等于这么多字符视为琐碎，永久免费（改常量/注释/一行）。 */
		trivialChars: z.number().step(1).min(0).default(60),
		/** 每个会话开局的自行改动字符额度。 */
		freeChars: z.number().step(1).min(0).default(1200),
		/** 请教一次能换来多少自行改动额度：按回复里代码块的字符数 × 该倍数，再加 refillBase。 */
		refillRatio: z.number().min(0).default(1.3),
		refillBase: z.number().step(1).min(0).default(2000),
		/** 连续多少次自我编辑（未经请教）后强制拦一次。 */
		maxConsecutiveSelfEdits: z.number().step(1).min(1).default(12),
		/** 每累计这么多个「有副作用/有算力」的动作就强制拦一次，要求复核推导。0 = 关闭。 */
		consultEveryActions: z.number().step(1).min(0).default(25),
		/**
		 * shell 间接写源码的检测强度。
		 *   "legacy"（默认）—— 只认原有的三条正则，行为与旧版完全一致；
		 *   "strict" —— 额外识别 sed -i / perl -pi / git apply / patch / cp|mv 覆盖源码 /
		 *               dd of= / node -e writeFile / python -c open(w) / heredoc 九类。
		 * 为什么默认不改成 strict：它会让一些原本放行的命令开始被计费，属于行为变更，
		 * 必须由用户显式开启。
		 */
		shellDetection: z.union([z.const("legacy"), z.const("strict")]).default("legacy"),
		/**
		 * 琐碎修改（≤trivialChars）的会话级累计上界。0 = 不设上界（= 旧行为）。
		 * 旧行为下「无限次 60 字符修改」是完全免费的，累计可以远超该用户整体额度。
		 */
		trivialBudgetChars: z.number().step(1).min(0).default(0),
	}),
	/**
	 * 可选：用 `lib/policy/` 的策略引擎接管闸门（研究分支新增，默认关闭）。
	 *
	 * `legacy`（默认）= 完全走现有的 `gate.*` 记账，**行为逐位不变**。
	 * 设为某个策略名后，`gate.*` 里 governing 的那几个字段不再生效（避免两套配置打架），
	 * 闸门改由策略引擎裁决：咨询成功后如何发放编辑权、何时强制复核，都由策略决定。
	 *
	 * 策略一览（详见项目研究文档 results.md）：
	 *   s0 不咨询 · s1 自主 · s2 周期复核 · s3 字符额度 · s3p 出厂默认等价
	 *   s4 风险感知 · s5/s5b 期望收益 · s6 范围绑定 · s7 叠加 · s9 咨询速率上限
	 *
	 * ⚠️ s6/s7 的编辑权只来自 `ask_ai_code`（纯思考的 `ask_ai` 不产生任何文件授权）。
	 * 只用 `ask_ai` 的用户在 s6 下会持续被拦——拦阻信息里会指向 `ask_ai_code`。
	 */
	policy: z
		.object({
			mode: z
				.union(["legacy", "s0", "s1", "s2", "s3", "s3p", "s4", "s5", "s5b", "s6", "s7", "s9"].map((m) => z.const(m)))
				.default("legacy"),
			/** 仅 mode !== "legacy" 时生效；留空 = 用策略引擎自己的默认值。 */
			options: z.object({}).default({}),
		})
		.default({}),
});

/** shell 重定向写源码的识别（堵绕过路）。 */
const SHELL_WRITE_RE = new RegExp(
	[
		String.raw`(?:cat|tee|printf|echo)[^|]*>[ ]*[^ ]+[.](?:c|h|cc|cpp|cxx|hpp|py|js|mjs|cjs|ts|tsx|jsx|rs|go|java|kt|cs|rb|php|sh|lua|sql)(?:$|[ ])`,
		String.raw`(?:Set-Content|Add-Content|Out-File)[^|]*[.](?:c|h|cc|cpp|cxx|hpp|py|js|mjs|cjs|ts|tsx|jsx|rs|go|java|kt|cs|rb|php|sh|lua|sql)`,
		String.raw`open\([^)]*[.]?(?:c|h|cc|cpp|cxx|hpp|py|js|mjs|cjs|ts|tsx|jsx|rs|go|java|kt|cs|rb|php|sh|lua|sql)['"\ ]*[^)]*['"]w`,
	].join("|"),
	"i",
);

/** 不算「源码」的文档与数据产物扩展名。 */
const DOC_EXTENSIONS = [
	".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc", ".log",
	".csv", ".tsv", ".npy", ".npz", ".parquet", ".png", ".jpg", ".jpeg", ".svg", ".pdf",
];

// ── shell 写源码的识别（strict 档）───────────────────────────────────────────
// 这些是审计里**已经实测可绕过** legacy 检测的写法。列表不可能穷尽（黑名单原理上不封闭），
// 所以它是"提高成本"，不是"封死"。默认关闭，由用户在 gate.shellDetection 里开启。
const SRC_EXT_GROUP = "c|h|cc|cpp|cxx|hpp|py|js|mjs|cjs|ts|tsx|jsx|rs|go|java|kt|cs|rb|php|sh|lua|sql";

const STRICT_SHELL_PATTERNS = [
	{ id: "sed-in-place", re: /(?:^|[\s|;&])sed\s+(?:(?!-)[^|;&\s]+\s)*-(?:i|i\.?\S*|--in-place)\b/ },
	{ id: "perl-in-place", re: /(?:^|[\s|;&])perl\s+[^|;&]*-(?:[a-zA-Z]*i)/ },
	{ id: "copy-onto-source", re: new RegExp(String.raw`(?:^|[\s|;&])(?:cp|mv|install|rsync)\s+[^|;&]*\S+\.(?:${SRC_EXT_GROUP})\b`) },
	{ id: "patch-apply", re: /(?:^|[\s|;&])git\s+apply\b|(?:^|[\s|;&])patch\s+-p\d/ },
	{ id: "dd-of", re: new RegExp(String.raw`(?:^|[\s|;&])dd\b[^|;&]*\bof=\S+\.(?:${SRC_EXT_GROUP})\b`) },
	{ id: "node-inline-write", re: /(?:^|[\s|;&])(?:node|deno|bun|tsx)\s+(?:-e|--eval|eval)\b[\s\S]*(?:writeFileSync|writeFile|createWriteStream|appendFile|copyFileSync)/ },
	{ id: "python-inline-write", re: new RegExp(String.raw`(?:^|[\s|;&])python[0-9.]*\s+-c\b[\s\S]*open\s*\(\s*[^)]*\.(?:${SRC_EXT_GROUP})[^)]*['"][wax]`) },
	{ id: "tee-source", re: new RegExp(String.raw`\|\s*tee\s+[^|;&]*\.(?:${SRC_EXT_GROUP})\b`) },
	{ id: "heredoc-write", re: new RegExp(String.raw`(?:^|[\s|;&])(?:bash|sh|zsh|python[0-9.]*|node)\s+(?:-\s*)?<<`) },
];

/** heredoc 体的长度：让 `cat > a.py <<EOF` 按**实际写入量**计费，而不是命令长度。 */
function heredocBodyLength(command) {
	const hit = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\r?\n([\s\S]*?)\r?\n\s*\1\b/.exec(command);
	return hit ? hit[2].length : 0;
}

/**
 * 判断一条 shell 命令是否在写源码，以及按什么计费。
 * @param {string} command
 * @param {"legacy"|"strict"} detection
 * @returns {{kind: string, size: number, mechanism: string}|null}
 */
export function shellSourceWrite(command, detection) {
	const text = String(command ?? "");
	if (detection !== "strict") {
		// legacy：与原实现逐字等价（测试保证）
		if (!SHELL_WRITE_RE.test(text)) return null;
		return { kind: "shell-redirect", size: text.length, mechanism: "legacy-redirect" };
	}
	for (const pattern of STRICT_SHELL_PATTERNS) {
		if (pattern.re.test(text)) {
			const body = heredocBodyLength(text);
			// 取"命令长度"与"heredoc 实际内容长度"的较大者：前者防漏，后者防止用极短命令写长文件
			return { kind: "shell-write", size: Math.max(text.length, body), mechanism: pattern.id };
		}
	}
	if (SHELL_WRITE_RE.test(text)) {
		return { kind: "shell-redirect", size: Math.max(text.length, heredocBodyLength(text)), mechanism: "legacy-redirect" };
	}
	return null;
}

// ── 敏感文件与工作区边界 ─────────────────────────────────────────────────────
// 这些文件名一旦被 `ask_ai_code` 读入，就会被原文发给外部端点。默认拒绝，需要时显式放行。

/** 明确无害的模板名，不当作敏感文件。 */
const SENSITIVE_EXCEPTIONS = new Set([".env.example", ".env.sample", ".env.template", ".env.dist", ".env.defaults"]);

const SENSITIVE_BASENAMES = new Set([
	".env", ".npmrc", ".netrc", ".pgpass", ".git-credentials", "credentials", "credentials.json",
	"id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "known_hosts",
]);

const SENSITIVE_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".keystore", ".jks", ".asc", ".kdbx"];

const SENSITIVE_DIRS = ["/.ssh/", "/.aws/", "/.gnupg/", "/.azure/", "/.config/gcloud/"];

/**
 * 这个路径是不是敏感文件（密钥/凭据）。
 * @param {string} filePath
 */
export function isSensitivePath(filePath) {
	const normalized = String(filePath ?? "").replace(/\\/g, "/");
	const lower = normalized.toLowerCase();
	const base = lower.slice(lower.lastIndexOf("/") + 1);
	if (base.length === 0) return false;
	if (SENSITIVE_EXCEPTIONS.has(base)) return false;
	if (SENSITIVE_BASENAMES.has(base)) return true;
	if (base.startsWith(".env.") || base === ".env") return true;
	if (SENSITIVE_SUFFIXES.some((suffix) => base.endsWith(suffix))) return true;
	if (SENSITIVE_DIRS.some((dir) => lower.includes(dir))) return true;
	// 私钥文件常见的无扩展名变体
	if (/^(id_(rsa|dsa|ecdsa|ed25519)|.*_rsa|.*_ed25519)$/.test(base)) return true;
	return false;
}

/**
 * target 是否落在 root 之内（等于 root 也算）。
 * @param {string} root
 * @param {string} target
 */
export function isInsideWorkspace(root, target) {
	const rel = relative(resolve(root), resolve(target));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * 按会话保存闸门状态。
 *
 * 旧实现是一个永不清理的 Map：会话结束时状态不释放，长进程里每个会话泄漏一个对象；
 * 没有 session id 时还把 **agent 对象本身**当键，等于强引用整个 agent。
 * 另外重启后全部额度丢失（回到 freeChars），导致同一输入两次运行不可复现。
 *
 * 现在：session id 用带上界的 LRU（活跃会话被访问时会刷新位置），
 * 没有 id 时用 WeakMap（随 agent 一起回收），并提供 dispose 钩子。
 */
const MAX_GATE_SESSIONS = 512;
const gateStates = new Map();
let agentStates = new WeakMap();
let scratchState;

/** 仅用于观测/测试：当前缓存了多少个会话状态。 */
export function gateStateCount() {
	return gateStates.size;
}

function freshGateState() {
	return { credits: void 0, streak: 0, actions: 0 };
}

function gateKeyOf(agent) {
	try {
		const session = agent?.session;
		if (session !== undefined && typeof session.id === "string" && session.id.length > 0) return session.id;
	} catch {}
	return void 0;
}

const gateStateOf = (agent) => {
	const key = gateKeyOf(agent);
	if (key === void 0) {
		if (agent === void 0 || typeof agent !== "object") {
			scratchState = scratchState ?? freshGateState();
			return scratchState;
		}
		let state = agentStates.get(agent);
		if (state === undefined) {
			state = freshGateState();
			agentStates.set(agent, state);
		}
		return state;
	}
	let state = gateStates.get(key);
	if (state === undefined) {
		state = freshGateState();
		gateStates.set(key, state);
		if (gateStates.size > MAX_GATE_SESSIONS) {
			const oldest = gateStates.keys().next().value;
			if (oldest !== void 0) gateStates.delete(oldest);
		}
	} else {
		// LRU：把刚访问的会话挪到末尾，避免活跃会话被淘汰
		gateStates.delete(key);
		gateStates.set(key, state);
	}
	return state;
};

function codeCharsOf(text) {
	let total = 0;
	const blocks = String(text ?? "").match(/```[\s\S]*?```/g) ?? [];
	for (const block of blocks) total += block.length;
	return total;
}

/**
 * 策略运行时（`policy.mode !== "legacy"` 时由 apply() 设置，否则为 null）。
 * 放在模块级是因为 consult 的两个工具在 register 时才拿到 config，
 * 而闸门挂在 apply 里——两者需要看到同一个策略实例。
 */
let policyRuntime = null;

/** 取（或惰性创建）某会话的策略状态，复用 gateStates 的 LRU/WeakMap 生命周期。 */
function policyStateFor(agent) {
	const entry = gateStateOf(agent);
	if (entry.policy === void 0) entry.policy = policyRuntime.policy.initial();
	return entry.policy;
}

function creditAfterConsult(agent, config, text, consultInfo) {
	if (agent === void 0) return;
	// 策略模式：编辑权由策略引擎决定，legacy 的 credits/streak 记账不再参与裁决。
	if (policyRuntime !== null) {
		policyRuntime.policy.onConsult(policyStateFor(agent), {
			kind: consultInfo?.kind ?? "code",
			ok: true,
			codeChars: codeCharsOf(text),
			files: consultInfo?.files ?? [],
			tokensIn: 0,
			tokensOut: 0,
			costUsd: 0,
		});
		return;
	}
	const state = gateStateOf(agent);
	const ratio = config.gate?.refillRatio ?? 1.3;
	const base = config.gate?.refillBase ?? 2000;
	state.credits = Math.round(base + codeCharsOf(text) * ratio);
	state.streak = 0;
	state.actions = 0;
}

const responsesTextOf = (payload) => {
	if (typeof payload?.output_text === "string" && payload.output_text.length > 0) return payload.output_text;
	const parts = [];
	for (const item of payload?.output ?? []) {
		if (item?.type === "message") {
			for (const part of item.content ?? []) {
				if (part?.type === "output_text" && typeof part.text === "string") parts.push(part.text);
			}
		}
	}
	return parts.join("\n");
};

const chatTextOf = (payload) => {
	const content = payload?.choices?.[0]?.message?.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n");
	}
	return "";
};

const anthropicTextOf = (payload) => {
	if (!Array.isArray(payload?.content)) return "";
	return payload.content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
};

/**
 * 截断提示。
 *
 * 为什么必须显式失败：主模型会把顾问返回的文本**原样**当作文件内容落盘。
 * 一旦回答在 max_tokens 处被切断，返回 "### FILE: x" + 半个函数体，
 * 旧的实现会报成功，于是整份源码被半截内容静默覆盖 —— 这是最难发现、破坏最大的一类错误。
 * 现在：明确告知截断，并把已收到的部分标成"不可直接应用"，同时不发放任何编辑额度。
 */
function truncationNotice(label, stopReason, text) {
	const head =
		`${label}: the answer was CUT OFF by the output budget (stop reason: ${stopReason}). ` +
		"The text below is INCOMPLETE — do NOT write it to a file as if it were whole. " +
		"Re-ask for one file or one part at a time, or raise max_tokens.";
	if (text.length === 0) return head;
	return `${head}\n\n--- partial answer (INCOMPLETE, do not apply verbatim) ---\n${text}`;
}

/**
 * 可重试的 HTTP 状态：限流、超时、冲突与网关类错误。
 * 401/403/404/422 不重试 —— 它们的失败原因不会因为再试一次而改变，重试只会烧钱。
 */
const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const MAX_CONSULT_ATTEMPTS = 3;
const RETRY_BASE_MS = 250;
const RETRY_MAX_MS = 5000;

/**
 * 解析 Retry-After：既是 HTTP-date 又是秒数两种形式。无法解析时返回 undefined（走指数退避）。
 * 上限 30s：中转给个 3600 不该让工具调用挂一小时。
 * @param {string|null} raw
 * @returns {number|undefined}
 */
export function parseRetryAfter(raw) {
	if (raw === null || raw === undefined) return undefined;
	const text = String(raw).trim();
	if (text.length === 0) return undefined;
	if (/^\d+(\.\d+)?$/.test(text)) return Math.min(30000, Math.max(0, Math.round(Number(text) * 1000)));
	const at = Date.parse(text);
	if (Number.isNaN(at)) return undefined;
	return Math.min(30000, Math.max(0, at - Date.now()));
}

function normalizeUsage(format, raw) {
	if (!raw || typeof raw !== "object") return undefined;
	if (format === "openai-chat") {
		return {
			input_tokens: raw.prompt_tokens ?? raw.input_tokens,
			output_tokens: raw.completion_tokens ?? raw.output_tokens,
		};
	}
	return {
		input_tokens: raw.input_tokens,
		output_tokens: raw.output_tokens,
	};
}

export function apply(ctx, config) {
	const assistantLabel = String(config.assistantLabel || "AI").trim() || "AI";
	const apiFormat = config.apiFormat || "openai-chat";

	/**
	 * 结构化遥测。
	 *
	 * 旧实现只把 token 用量拼成一行人类可读文本塞进返回值：模型能看到，但任何程序都读不到，
	 * 于是"单任务成本"这类指标无法计算。这里补一个纯增量的事件通道（宿主没有 emit 时是 no-op）。
	 */
	const emit = (name, payload) => {
		try {
			ctx.emit?.(name, payload);
		} catch {}
	};


	// 会话状态的生命周期：宿主卸载插件时释放缓存。
	// 不同宿主的钩子名可能不同，且没有钩子时必须是 no-op —— 所以逐个尝试、全部包在 try 里。
	try {
		if (typeof ctx.on === "function") {
			const release = () => {
				gateStates.clear();
				agentStates = new WeakMap();
				scratchState = void 0;
			};
			for (const event of ["dispose", "close", "unload"]) ctx.on(event, release);
		}
	} catch {}

	async function resolveKey() {		const credentials = ctx.get("credentials");
		if (credentials !== undefined) {
			try {
				const hit = await credentials.resolve(config.keyRef);
				if (hit?.value) return hit.value;
			} catch {}
		}
		const fromEnv = process.env[config.keyRef];
		if (fromEnv) return fromEnv;
		throw new Error(`no credential for ${config.keyRef}; store it through the credentials service or export it`);
	}

	function buildRequest(key, { instructions, prompt, budget }) {
		const base = String(config.baseUrl).replace(/\/+$/, "");
		const extraHeaders = config.headers && typeof config.headers === "object" ? config.headers : {};

		if (apiFormat === "anthropic") {
			return {
				url: `${base}/messages`,
				headers: {
					"x-api-key": key,
					"anthropic-version": "2023-06-01",
					"Content-Type": "application/json",
					Accept: "text/event-stream",
					...extraHeaders,
				},
				body: {
					model: config.model,
					system: instructions,
					messages: [{ role: "user", content: prompt }],
					max_tokens: budget,
					stream: true,
				},
			};
		}

		if (apiFormat === "openai-responses") {
			return {
				url: `${base}/responses`,
				headers: {
					Authorization: `Bearer ${key}`,
					"Content-Type": "application/json",
					Accept: "text/event-stream",
					...extraHeaders,
				},
				body: {
					model: config.model,
					instructions,
					input: [{ type: "message", role: "user", content: [{ type: "input_text", text: prompt }] }],
					max_output_tokens: budget,
					store: false,
					stream: true,
				},
			};
		}

		// default: openai-chat
		return {
			url: `${base}/chat/completions`,
			headers: {
				Authorization: `Bearer ${key}`,
				"Content-Type": "application/json",
				Accept: "text/event-stream",
				...extraHeaders,
			},
			body: {
				model: config.model,
				messages: [
					{ role: "system", content: instructions },
					{ role: "user", content: prompt },
				],
				max_tokens: budget,
				stream: true,
			},
		};
	}

	async function consultOnce({ instructions, prompt, budget, label }) {
		let key;
		try {
			key = await resolveKey();
		} catch (error) {
			return { ok: false, kind: "auth", text: `${label}: ${String(error?.message ?? error)}` };
		}

		const req = buildRequest(key, { instructions, prompt, budget });
		const idleMs = config.idleTimeoutMs ?? 900000;
		const hardLimitMs = config.timeoutMs ?? 900000;
		const controller = new AbortController();
		let reason = "";
		let idleTimer;
		const armIdle = () => {
			clearTimeout(idleTimer);
			idleTimer = setTimeout(() => {
				reason = "idle";
				controller.abort(new Error(`no data for ${idleMs}ms`));
			}, idleMs);
		};
		const hardTimer = setTimeout(() => {
			reason = "hard";
			controller.abort(new Error(`exceeded ${hardLimitMs}ms`));
		}, hardLimitMs);
		armIdle();

		try {
			const response = await fetch(req.url, {
				method: "POST",
				headers: req.headers,
				body: JSON.stringify(req.body),
				signal: controller.signal,
			});
			if (!response.ok) {
				const raw = await response.text().catch(() => "");
				return {
					ok: false,
					kind: "http",
					status: response.status,
					retryAfterMs: parseRetryAfter(response.headers.get("retry-after")),
					text: `${label}: HTTP ${response.status} from ${req.url}: ${raw.slice(0, 500)}`,
				};
			}

			const contentType = String(response.headers.get("content-type") ?? "");
			if (!contentType.includes("text/event-stream") || response.body === null) {
				const payload = JSON.parse(await response.text());
				const text = (
					apiFormat === "anthropic"
						? anthropicTextOf(payload)
						: apiFormat === "openai-responses"
							? responsesTextOf(payload)
							: chatTextOf(payload)
				).trim();
				if (text.length === 0) {
					return { ok: false, kind: "empty", text: `${label}: the model returned no text; try a larger max_tokens or a smaller file set.` };
				}
				const jsonStopReason =
					apiFormat === "anthropic"
						? payload?.stop_reason
						: apiFormat === "openai-responses"
							? payload?.status
							: payload?.choices?.[0]?.finish_reason;
				if (isTruncationStop(jsonStopReason)) {
					return { ok: false, kind: "truncated", text: truncationNotice(label, jsonStopReason, text) };
				}
				return { ok: true, text, usage: normalizeUsage(apiFormat, payload?.usage) };
			}

			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			const framer = new SseFramer();
			let text = "";
			let usage;
			let completed = false;
			let stopReason = "";

			// 单帧处理：返回非 null 表示这是一个必须立刻上报的 provider 错误。
			const handleFrame = (frame) => {
				const payloadText = sseData(frame);
				if (payloadText.length === 0) return null;
				if (payloadText === "[DONE]") {
					completed = true;
					return null;
				}
				let event;
				try { event = JSON.parse(payloadText); } catch { return null; }

				if (apiFormat === "anthropic") {
					if (event?.type === "content_block_delta" && event.delta?.type === "text_delta" && typeof event.delta.text === "string") {
						text += event.delta.text;
					} else if (event?.type === "message_start" && event.message?.usage) {
						usage = normalizeUsage("anthropic", event.message.usage);
					} else if (event?.type === "message_delta") {
						if (typeof event.delta?.stop_reason === "string") stopReason = event.delta.stop_reason;
						if (event.usage) {
							usage = {
								input_tokens: usage?.input_tokens ?? event.usage.input_tokens,
								output_tokens: event.usage.output_tokens ?? usage?.output_tokens,
							};
						}
					} else if (event?.type === "message_stop") {
						completed = true;
					} else if (event?.type === "error") {
						return event.error?.message ?? JSON.stringify(event).slice(0, 300);
					}
				} else if (apiFormat === "openai-responses") {
					if (typeof event?.type !== "string") return null;
					if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
						text += event.delta;
					} else if (event.type === "response.output_text.done" && text.length === 0 && typeof event.text === "string") {
						text = event.text;
					} else if (event.type === "response.completed" || event.type === "response.done") {
						completed = true;
						if (typeof event.response?.status === "string") stopReason = event.response.status;
						usage = normalizeUsage("openai-responses", event.response?.usage) ?? usage;
						if (text.length === 0) text = responsesTextOf(event.response);
					} else if (event.type === "response.failed" || event.type === "error") {
						return event.response?.error?.message ?? event.error?.message ?? JSON.stringify(event).slice(0, 300);
					}
				} else {
					// openai-chat
					if (event?.error) return event.error?.message ?? JSON.stringify(event.error).slice(0, 300);
					const delta = event?.choices?.[0]?.delta?.content;
					if (typeof delta === "string") text += delta;
					const finishReason = event?.choices?.[0]?.finish_reason;
					if (finishReason) {
						completed = true;
						stopReason = String(finishReason);
					}
					if (event?.usage) usage = normalizeUsage("openai-chat", event.usage);
				}
				return null;
			};

			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				armIdle();
				for (const frame of framer.push(decoder.decode(value, { stream: true }))) {
					const message = handleFrame(frame);
					if (message !== null) return { ok: false, kind: "provider", text: `${label}: provider error: ${String(message).slice(0, 400)}` };
				}
			}
			for (const frame of framer.flush()) {
				if (frame.trim().length === 0) continue;
				const message = handleFrame(frame);
				if (message !== null) return { ok: false, kind: "provider", text: `${label}: provider error: ${String(message).slice(0, 400)}` };
			}

			const trimmed = text.trim();
			if (trimmed.length === 0) {
				return {
					ok: false,
					kind: "empty",
					text: `${label}: the stream ended with no text (completed=${completed}); the answer likely hit max_tokens before any output. Ask for one file/part at a time, or raise max_tokens.`,
				};
			}
			if (isTruncationStop(stopReason)) {
				return { ok: false, kind: "truncated", text: truncationNotice(label, stopReason, trimmed), usage };
			}
			return { ok: true, text: trimmed, usage };
		} catch (error) {
			const errName = String(error?.name ?? "Error");
			const detail = String(error?.message ?? error).slice(0, 160);
			const kind = reason === "idle" || reason === "hard" || errName === "AbortError" || errName === "TimeoutError" ? "timeout" : "network";
			return {
				ok: false,
				kind,
				text: `${label}: ${kind === "timeout" ? `stalled (${reason === "idle" ? `no data for ${idleMs}ms` : `over ${hardLimitMs}ms`})` : `${errName}: ${detail}`}`,
			};
		} finally {
			clearTimeout(idleTimer);
			clearTimeout(hardTimer);
		}
	}

	async function consult(request) {
		// 旧实现只重试 timeout / network：限流（429）与 5xx 直接失败，主模型只能立刻重发，
		// 于是又撞上同一个 429。现在对可重试状态做有限退避，并尊重 Retry-After。
		let attempt = 0;
		let last = { ok: false, text: "" };
		for (;;) {
			const result = await consultOnce(request);
			attempt += 1;
			emit(request.eventName ?? "ai-assist/consult", {
				model: config.model,
				apiFormat,
				label: request.label,
				ok: result.ok,
				kind: result.ok ? null : (result.kind ?? null),
				status: result.status ?? null,
				attempt,
				tokensIn: result.usage?.input_tokens ?? null,
				tokensOut: result.usage?.output_tokens ?? null,
			});
			if (result.ok) return { ok: true, text: finish(result.text, result.usage, attempt) };
			last = result;
			const retryable =
				result.kind === "timeout" ||
				result.kind === "network" ||
				(result.kind === "http" && RETRYABLE_STATUS.has(result.status));
			if (!retryable || attempt >= MAX_CONSULT_ATTEMPTS) {
				const note = attempt > 1 ? ` (tried ${attempt} times)` : "";
				return { ok: false, text: `${result.text}${note}${retryable ? " Retries exhausted; try fewer files or a smaller task, or split it in two." : ""}` };
			}
			const backoff = result.retryAfterMs ?? Math.round(RETRY_BASE_MS * 2 ** (attempt - 1) * (1 + Math.random() * 0.5));
			const wait = Math.min(RETRY_MAX_MS, Math.max(0, backoff));
			if (wait > 0) await new Promise((done) => setTimeout(done, wait));
		}
	}

	function finish(text, usage, attempts) {
		const note = attempts > 1 ? "\n\n[retried after a stall]" : "";
		const footer = usage ? `\n\n[${assistantLabel.toLowerCase()} ${config.model} · in ${usage.input_tokens ?? "?"} / out ${usage.output_tokens ?? "?"} tokens]` : "";
		return text + footer + note;
	}

	function sessionCwd(exec) {
		try {
			const service = ctx.get("workingDirectory");
			const session = exec?.agent?.session;
			const value = session === void 0 ? void 0 : service?.get?.(session);
			if (typeof value === "string" && value.length > 0) return value;
		} catch {}
		return process.cwd();
	}

	async function readFiles(paths, cwd) {
		const files = [];
		const missing = [];
		const refused = [];
		const allowSensitive = config.allowSensitiveFiles === true;
		const allowOutside = config.allowOutsideWorkspace === true;
		let total = 0;
		// 同一个路径重复出现时不重复发送（模型偶尔会这么写，等于白烧一倍上下文）。
		const seen = new Set();
		const unique = [];
		for (const entry of paths) {
			const wanted = String(entry ?? "").trim();
			if (wanted.length === 0 || seen.has(wanted)) continue;
			seen.add(wanted);
			unique.push(wanted);
		}
		// 超过 codeMaxFiles 的部分以前被静默丢弃：顾问没看到，模型也不知道。
		const dropped = unique.slice(config.codeMaxFiles);
		for (const wanted of unique.slice(0, config.codeMaxFiles)) {
			const isAbsolutePath = /^[a-zA-Z]:[\\/]/.test(wanted) || wanted.startsWith("/") || wanted.startsWith("\\\\");
			// 相对路径只按会话工作目录解析。旧实现还会把裸相对路径按 process.cwd() 再试一次，
			// 那等于给"读到工作区之外"留了后门。
			const candidates = isAbsolutePath ? [wanted] : [resolve(cwd, wanted)];

			const blocked = (() => {
				for (const candidate of candidates) {
					if (!allowSensitive && isSensitivePath(candidate)) {
						return { path: wanted, reason: "looks like a secret (key/credential/env file); sending it to the external model would leak it" };
					}
					if (!allowOutside && !isInsideWorkspace(cwd, candidate)) {
						return { path: wanted, reason: `is outside the session workspace (${cwd})` };
					}
				}
				return undefined;
			})();
			if (blocked !== undefined) {
				refused.push(blocked);
				continue;
			}

			let loaded;
			let lastError = "";
			for (const candidate of candidates) {
				try {
					const info = await stat(candidate);
					if (!info.isFile()) { lastError = `${candidate} is not a file`; continue; }
					if (info.size > config.codeFileBytes) {
						loaded = { path: wanted, note: `(skipped: ${info.size} bytes > ${config.codeFileBytes}; paste only the relevant part into task)` };
						break;
					}
					// 单位必须一致：info.size 是字节，content.length 是字符。
					// 旧代码把字符累加进字节预算，中文文件会被低估约 3 倍，从而撑爆上下文。
					if (total + info.size > config.codeTotalBytes) {
						loaded = { path: wanted, note: "(skipped: total budget exhausted)" };
						break;
					}
					const content = await readFile(candidate, "utf8");
					total += Buffer.byteLength(content, "utf8");
					loaded = { path: wanted, content };
					break;
				} catch (error) {
					lastError = String(error?.code ?? error?.message ?? error);
				}
			}
			if (loaded === undefined) missing.push(`${wanted} (tried ${candidates.join(", ")}; ${lastError || "not found"})`);
			else files.push(loaded);
		}
		return { files, missing, refused, dropped, totalBytes: total };
	}

	// ── 硬闸门：① 字符额度 ② 连续自我编辑 ③ 周期性请教 ──────────────────────
	if (config.gate?.enabled !== false) {
		const trivialChars = config.gate?.trivialChars ?? 60;
		const freeChars = config.gate?.freeChars ?? 1200;
		const streakLimit = config.gate?.maxConsecutiveSelfEdits ?? 12;
		const everyActions = config.gate?.consultEveryActions ?? 25;
		const shellDetection = config.gate?.shellDetection ?? "legacy";
		const trivialBudgetChars = config.gate?.trivialBudgetChars ?? 0;
		const gateTag = `[${assistantLabel}-assist gate]`;

		// 死配置检测：periodic 比 streak 更晚触发时，周期分支永远轮不到（实测两者轨迹逐位相同）。
		// 只发一个事件，不改行为——默认配置就会命中，因为它确实是出厂默认里的一个问题。
		if (policyRuntime === null && everyActions > 0 && streakLimit > 0 && everyActions > streakLimit) {
			emit("ai-assist/config-warning", {
				code: "periodic-unreachable",
				consultEveryActions: everyActions,
				maxConsecutiveSelfEdits: streakLimit,
				message:
					`consultEveryActions=${everyActions} is larger than maxConsecutiveSelfEdits=${streakLimit}, ` +
					"so the periodic review can never fire before the streak limit and has no effect. " +
					"Lower consultEveryActions below the streak limit (or set it to 0) if you want it to do anything.",
			});
		}
		// ── 可选：策略引擎接管闸门（policy.mode !== "legacy"）────────────────
		const policyMode = String(config.policy?.mode ?? "legacy").toLowerCase();
		const presetName = policyMode.toUpperCase();
		policyRuntime = null;
		if (policyMode !== "legacy") {
			if (PRESETS[presetName] === void 0) {
				emit("ai-assist/config-warning", {
					code: "unknown-policy-mode",
					mode: policyMode,
					known: Object.keys(PRESETS).map((k) => k.toLowerCase()),
					message: `policy.mode "${policyMode}" is not a known strategy; falling back to legacy gate behaviour.`,
				});
			} else {
				policyRuntime = {
					preset: presetName,
					policy: createPolicy({ preset: presetName, options: { ...(config.policy?.options ?? {}) } }),
				};
				emit("ai-assist/config-warning", {
					code: "policy-mode-active",
					mode: presetName,
					description: policyRuntime.policy.describe(),
					message:
						`policy.mode=${presetName} takes over the gate: gate.freeChars / refillRatio / refillBase / ` +
						"maxConsecutiveSelfEdits / consultEveryActions are ignored. gate.shellDetection still applies.",
				});
			}
		}

		const ACTION_TOOLS = new Set(["write", "edit", "pwsh", "ops_bash", "spawn_teammate", "subagent", "workflow", "schedule_create"]);

		const decideToolCall = (exec) => {
			const tool = String(exec?.name ?? "");
			const agent = exec?.agent;
			if (agent === void 0) return void 0;
			const args = exec?.arguments ?? {};
			const state = gateStateOf(agent);
			if (state.credits === void 0) state.credits = freeChars;
			if (state.streak === void 0) state.streak = 0;
			if (state.actions === void 0) state.actions = 0;

			const bump = () => {
				state.actions += 1;
				return void 0;
			};

			if (everyActions > 0 && ACTION_TOOLS.has(tool) && state.actions >= everyActions) {
				return `${gateTag} Blocked: ${state.actions} compute/edit actions have run since the last consultation, with no independent check on the reasoning. Before continuing, call ${config.toolName} and ask it to review your current derivation and the numbers you are about to rely on — state the model/assumption, the formulas, the measured values, and the conclusion you intend to report. Only then resume. (This check is periodic: every ${everyActions} actions, edit or not.)`;
			}

			let size = 0;
			let kind = "";
			if (tool === "write") {
				size = String(args.content ?? "").length;
				kind = "write";
			} else if (tool === "edit") {
				size = String(args.new_string ?? "").length;
				kind = "edit";
			} else if (tool === "ops_bash" || tool === "pwsh") {
				const command = String(args.command ?? "");
				const detected = shellSourceWrite(command, shellDetection);
				if (detected === null) return bump();
				size = detected.size;
				kind = detected.kind;
			} else if (ACTION_TOOLS.has(tool)) {
				return bump();
			} else {
				return void 0;
			}

			const filePath = String(args.file_path ?? args.path ?? args.filePath ?? "");
			if (kind !== "shell-redirect" && DOC_EXTENSIONS.some((extension) => filePath.toLowerCase().endsWith(extension))) return bump();
			if (size <= trivialChars) {
				// 默认（trivialBudgetChars=0）保持旧行为：琐碎修改永久免费。
				// 设了累计上界后，一旦累计超限就按普通编辑计费——堵住「无限次微改」。
				if (trivialBudgetChars <= 0 || (state.trivialSpent ?? 0) + size <= trivialBudgetChars) {
					state.trivialSpent = (state.trivialSpent ?? 0) + size;
					return bump();
				}
			}
			if (state.streak >= streakLimit) {
				return `${gateTag} Blocked this ${kind}: ${state.streak} consecutive source edits without consulting the coder model. Call ${config.toolName}_code now with the task and every affected file path, then apply what it returns. (Consulting resets this counter and grants editing credit in proportion to the code you get back.)`;
			}
			if (state.credits >= size) {
				state.credits -= size;
				state.streak += 1;
				return bump();
			}
			return `${gateTag} Blocked this ${kind} (${size} chars): self-edit credit is down to ${Math.max(0, state.credits)} chars. Call ${config.toolName}_code now with the task and every affected file path, apply exactly what it returns, then retry. Editing credit comes from the code a consultation returns (plus ${config.gate?.refillBase ?? 2000} chars); single edits of ${trivialChars} chars or less and .md/.txt files are always free.`;
		};

		/**
		 * 策略引擎的 reason 是研究文档的语言（中文），且不指名该调用哪个工具。
		 * 模型读的是这些字符串，所以插件侧补一句**可执行的英文指引**——
		 * 保留引擎的细节，同时保证「读完之后知道下一步做什么」。
		 */
		const POLICY_HINT = {
			scope: () =>
				`Call ${config.toolName}_code with the task and the exact paths you must change, then apply what it returns. A consultation only authorises the files it covers.`,
			credit: () =>
				`Call ${config.toolName}_code with the task and every affected file path. Editing credit comes from the code a consultation returns (plus ${config.gate?.refillBase ?? 2000} chars); single edits of ${config.trivialChars ?? config.gate?.trivialChars ?? 60} chars or less and .md/.txt files are always free.`,
			streak: () => `Call ${config.toolName}_code now, before another self-edit. Consulting resets this counter.`,
			periodic: () => `Call ${config.toolName} to review the reasoning and the numbers you are about to rely on, then resume.`,
			rateCap: () => `You have consulted several times in a short window. Do some work first, then ask again.`,
			risk: () => `This change is large or risky relative to the current authorisation. Narrow it, or consult ${config.toolName} and review it first.`,
			ev: () => `The expected value of this action is negative. Do it yourself, or consult ${config.toolName} if you are unsure.`,
			maxBlockStreak: () => `Too many consecutive blocks with no progress. Stop and report what is blocking you instead of retrying.`,
		};

		/** 策略裁决：把工具调用归一化后交给策略引擎；阻断时返回给模型看的英文原因。 */
		const policyGuard = (exec) => {
			const agent = exec?.agent;
			if (agent === void 0) return void 0;
			const action = normalizeAction(exec, { shellDetection: config.gate?.shellDetection ?? "legacy" });
			const verdict = policyRuntime.policy.beforeAction(policyStateFor(agent), action, {});
			if (verdict.decision !== "block") return void 0;
			const blockedBy = verdict.meta?.blockedBy;
			const hint = (POLICY_HINT[blockedBy] ?? (() => `Consult ${config.toolName}_code or ${config.toolName} before continuing.`))();
			return `${gateTag} ${verdict.reason}
${hint}`;
		};

		ctx.tools.guard((exec) => {
			const verdict = policyRuntime !== null ? policyGuard(exec) : decideToolCall(exec);
			// 只在真正阻断时发事件：放行的动作太频繁，全量上报会把信道淹掉。
			if (verdict !== undefined) {
				const state = gateStateOf(exec?.agent);
				emit("ai-assist/gate", {
					tool: String(exec?.name ?? ""),
					decision: "block",
					reason: String(verdict).slice(0, 200),
					credits: typeof state.credits === "number" ? state.credits : null,
					streak: state.streak ?? null,
				});
			}
			return verdict;
		});
	}

	// ── <toolName>：通用请教 ─────────────────────────────────────────────────
	ctx.tools.register({
		name: config.toolName,
		description: `Consult the ${assistantLabel} model (${config.model}) for thinking-only work: architecture choices, algorithms, debugging hypotheses, tricky root causes, code review, math. ${assistantLabel} has NO tools and cannot read files or run commands, so put every fact it needs into \`prompt\`. For WRITING CODE use ${config.toolName}_code instead.`,
		parameters: {
			type: "object",
			properties: {
				prompt: { type: "string", description: "The complete question, with all context it needs (code, errors, constraints)." },
				max_tokens: { type: "number", description: `Answer budget in tokens (default ${config.maxTokens}).` },
			},
			required: ["prompt"],
		},
		output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: String(value) }] },
		async execute(args, exec) {
			const prompt = String(args?.prompt ?? "").trim();
			if (prompt.length === 0) return `${config.toolName}: empty prompt.`;
			const budget = Number.isInteger(args?.max_tokens) && args.max_tokens > 0 ? Math.min(args.max_tokens, config.maxTokens) : config.maxTokens;
			const result = await consult({ instructions: config.systemPrompt, prompt, budget, label: config.toolName });
			emit("ai-assist/consult-result", {
				tool: config.toolName,
				ok: result.ok,
				codeChars: result.ok ? codeCharsOf(result.text) : 0,
			});
			if (result.ok) creditAfterConsult(exec?.agent, config, result.text, { kind: "think", files: [] });
			return result.text;
		},
	});

	// ── <toolName>_code：写代码（自动带上文件内容） ────────────────────────────
	ctx.tools.register({
		name: `${config.toolName}_code`,
		description: `Hand a CODING task to the ${assistantLabel} model (${config.model}). Pass the task plus the paths of every file it must change; the tool reads them, sends task + code to ${assistantLabel}, and returns a unified diff or complete files. YOU then apply them with your own tools and compile/test. Use this for essentially all non-trivial code writing. Feed build errors back in a second call if the first attempt fails.`,
		parameters: {
			type: "object",
			properties: {
				task: { type: "string", description: "What must be implemented or fixed, with the acceptance criteria and any constraints." },
				paths: { type: "array", items: { type: "string" }, description: `Files the change touches (absolute or workspace-relative). Their current content is sent to ${assistantLabel}.` },
				max_tokens: { type: "number", description: `Answer budget in tokens (default ${config.maxTokens}).` },
			},
			required: ["task"],
		},
		output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: String(value) }] },
		async execute(args, exec) {
			const task = String(args?.task ?? "").trim();
			if (task.length === 0) return `${config.toolName}_code: empty task.`;
			const wantPaths = Array.isArray(args?.paths) ? args.paths : [];
			const cwd = sessionCwd(exec);
			const { files, missing, refused, dropped, totalBytes } = await readFiles(wantPaths, cwd);
			if (refused.length > 0) {
				emit("ai-assist/read-refused", { tool: `${config.toolName}_code`, refused: refused.map((entry) => entry.path) });
				return (
					`ERROR: refused to read ${refused.length} file(s); nothing was sent to ${assistantLabel}:\n` +
					refused.map((entry) => `  - ${entry.path} ${entry.reason}`).join("\n") +
					`\nThis is a safety default, not a bug: ask_ai_code sends file content to an external endpoint. ` +
					`If the file is genuinely needed, the user can enable allowSensitiveFiles / allowOutsideWorkspace, ` +
					`or paste only the non-secret parts into \`task\`.`
				);
			}
			if (missing.length > 0) {
				return `ERROR: could not read ${missing.length} requested file(s) from the session working directory ${cwd}:\n${missing.map((entry) => "  - " + entry).join("\n")}\nCorrect the paths (relative to ${cwd}) or paste the needed content into \`task\`, then call again. No ${assistantLabel} request was sent.`;
			}
			const budget = Number.isInteger(args?.max_tokens) && args.max_tokens > 0 ? Math.min(args.max_tokens, config.maxTokens) : config.maxTokens;
			const sections = [`TASK:\n${task}`, `PROJECT ROOT (file paths are relative to this): ${cwd}`];
			if (files.length > 0) {
				sections.push(
					files
						.map((file) => {
							if (file.content !== undefined) return `### FILE: ${file.path}\n\`\`\`\n${file.content}\n\`\`\``;
							return `### FILE: ${file.path}\n${file.note}`;
						})
						.join("\n\n"),
				);
			} else {
				sections.push("### FILES\n(none supplied — create new files at sensible paths and say so)");
			}
			if (dropped.length > 0) {
				// 显式告诉顾问"还有这些文件没给你"，否则它会基于不完整的代码库作答。
				const list = dropped.join(", ");
				sections.push(
					`### NOT INCLUDED (over codeMaxFiles=${config.codeMaxFiles}, ${dropped.length} more): ${list}\n` +
						"Ask the orchestrator to send these if you need them; do not guess their contents.",
				);
			}
			sections.push(`(# context: ${files.length} file(s), ${totalBytes} bytes)`);
			sections.push("Reminder: the orchestrator applies your output verbatim; use exact paths, code only, and one `# verify` bash block.");
			const result = await consult({ instructions: config.codeSystemPrompt, prompt: sections.join("\n\n"), budget, label: `${config.toolName}_code` });
			emit("ai-assist/consult-result", {
				tool: `${config.toolName}_code`,
				ok: result.ok,
				files: files.length,
				codeChars: result.ok ? codeCharsOf(result.text) : 0,
			});
			if (result.ok) {
				// 只有 code 型咨询才带文件范围：S6 靠它决定授权给哪些文件。
				creditAfterConsult(exec?.agent, config, result.text, { kind: "code", files: files.map((f) => f.path) });
			}
			return result.text;
		},
	});
}
