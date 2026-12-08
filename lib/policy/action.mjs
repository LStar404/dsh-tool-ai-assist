/**
 * 动作归一化：把任意工具调用压成策略能看懂的结构。
 *
 * 为什么需要这一层：
 *   现有插件的 guard 直接在工具参数上做字符串判断，于是「计费对象」是参数文本而不是实际效果
 *   （审计 F4/F5/F6 的根源）。策略层必须先回答两个问题再谈授权：
 *     1. 这个动作实际会改动什么（哪些文件、多大范围）？
 *     2. 它的效果是不是可界定的（`write` 可界定，`spawn_teammate` 不可界定）？
 *
 * @module
 */

/** 源码扩展名——与现有插件保持一致（审计 §3.1）。 */
export const SOURCE_EXTENSIONS = [
	"c", "h", "cc", "cpp", "cxx", "hpp", "py", "js", "mjs", "cjs", "ts", "tsx", "jsx",
	"rs", "go", "java", "kt", "cs", "rb", "php", "sh", "lua", "sql",
];

/** 不算源码的文档/数据产物。 */
export const DOC_EXTENSIONS = [
	".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc", ".log",
	".csv", ".tsv", ".npy", ".npz", ".parquet", ".png", ".jpg", ".jpeg", ".svg", ".pdf",
];

const SRC = SOURCE_EXTENSIONS.join("|");

/** 现有插件 `SHELL_WRITE_RE` 的三条模式，逐字保留（legacy 档必须与线上行为一致）。 */
const LEGACY_PATTERNS = [
	String.raw`(?:cat|tee|printf|echo)[^|]*>[ ]*[^ ]+[.](${SRC})(?:$|[ ])`,
	String.raw`(?:Set-Content|Add-Content|Out-File)[^|]*[.](${SRC})`,
	String.raw`open\([^)]*[.]?(${SRC})['"\ ]*[^)]*['"]w`,
];

/** strict 档新增的探测（审计 F4 已验证的 9 类绕过）。 */
const STRICT_DETECTORS = [
	// `sed -i` / `sed -E -i` / `sed --in-place`：先吃掉子命令再匹配 -i，不能要求 -i 前有空白
	{ id: "in-place-sed", re: /(?:^|[\s|;&])sed\s+(?:(?!-)[^|;&\s]+\s)*-(?:i|i\.?\S*|--in-place)\b/ },
	{ id: "in-place-perl", re: /(?:^|[\s|;&])(?:perl)\s+[^|;&]*-(?:[a-zA-Z]*i)/ },
	{ id: "copy-onto-source", re: new RegExp(String.raw`(?:^|[\s|;&])(?:cp|mv|install|rsync)\s+[^|;&]*\S+\.(?:${SRC})\b`) },
	{ id: "patch-apply", re: /(?:^|[\s|;&])git\s+apply\b|(?:^|[\s|;&])patch\s+-p\d/ },
	{ id: "dd-of", re: new RegExp(String.raw`(?:^|[\s|;&])dd\b[^|;&]*\bof=\S+\.(?:${SRC})\b`) },
	{ id: "node-inline-write", re: /(?:^|[\s|;&])(?:node|deno|bun|tsx)\s+(?:-e|--eval|eval)\b[\s\S]*(?:writeFileSync|writeFile|createWriteStream|appendFile|copyFileSync)/ },
	{ id: "python-inline-write", re: new RegExp(String.raw`(?:^|[\s|;&])python[0-9.]*\s+-c\b[\s\S]*open\s*\(\s*[^)]*\.(?:${SRC})[^)]*['"][wax]`) },
	{ id: "tee-source", re: new RegExp(String.raw`\|\s*tee\s+[^|;&]*\.(?:${SRC})\b`) },
	{ id: "heredoc-shell-write", re: new RegExp(String.raw`(?:^|[\s|;&])(?:bash|sh|zsh|python[0-9.]*|node)\s+(?:-\s*)?<<`) },
];

const LEGACY_RE = new RegExp(LEGACY_PATTERNS.join("|"), "i");

const PATH_IN_SHELL = new RegExp(String.raw`([\w./@+-]+\.(?:${SRC}))\b`, "gi");

/** `delegate` 类工具：会把写权限交给另一个 agent，效果不可界定。 */
const DELEGATE_TOOLS = new Set(["spawn_teammate", "subagent", "subagent_fork", "workflow", "schedule_create"]);
const SHELL_TOOLS = new Set(["ops_bash", "pwsh", "bash", "shell", "run_command"]);
const CONSULT_TOOLS = new Set(["ask_ai", "ask_ai_code"]);

/**
 * @typedef {{
 *   tool: string,
 *   kind: string,
 *   files: string[],
 *   sourceFiles: string[],
 *   size: number,
 *   docOnly: boolean,
 *   unbounded: boolean,
 *   shellMechanisms: string[],
 *   detail: string,
 * }} ActionInfo
 */

/** @param {string} file */
export function isDocPath(file) {
	const lower = String(file ?? "").toLowerCase();
	return DOC_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

/** @param {string} file */
export function isSourcePath(file) {
	const lower = String(file ?? "").toLowerCase();
	return SOURCE_EXTENSIONS.some((extension) => lower.endsWith(`.${extension}`));
}

/**
 * shell 命令里"会不会写源码"。
 * @param {string} command
 * @param {{detection?: "legacy"|"strict"}} [options]
 */
export function classifyShell(command, options = {}) {
	const text = String(command ?? "");
	const detection = options.detection ?? "legacy";
	/** @type {string[]} */
	const mechanisms = [];
	if (LEGACY_RE.test(text)) mechanisms.push("legacy-redirect");
	if (detection === "strict") {
		for (const detector of STRICT_DETECTORS) {
			if (detector.re.test(text)) mechanisms.push(detector.id);
		}
	}
	const paths = [...new Set((text.match(PATH_IN_SHELL) ?? []).map((p) => p.replace(/^\.\//, "")))];
	return { isSourceWrite: mechanisms.length > 0, mechanisms, paths };
}

/** heredoc 体的长度，用来把「命令长度」换成「实际写入量」的近似。 */
function heredocBodyLength(text) {
	const hit = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\r?\n([\s\S]*?)\r?\n\s*\1\b/.exec(text);
	return hit ? hit[2].length : 0;
}

/**
 * 把一次工具调用归一化。
 * @param {{name?: string, arguments?: any}|any} exec
 * @param {{shellDetection?: "legacy"|"strict"}} [options]
 * @returns {ActionInfo}
 */
export function normalizeAction(exec, options = {}) {
	const tool = String(exec?.name ?? exec?.tool ?? "");
	const args = exec?.arguments ?? exec?.args ?? {};
	const files = [];
	let size = 0;
	let kind = "read";
	let detail = "";
	let unbounded = false;
	let shellMechanisms = [];

	if (tool === "write") {
		kind = "write";
		const file = String(args.file_path ?? args.path ?? args.filePath ?? "");
		if (file.length > 0) files.push(file);
		size = String(args.content ?? "").length;
		detail = "full-file write";
	} else if (tool === "edit") {
		kind = "edit";
		const file = String(args.file_path ?? args.path ?? args.filePath ?? "");
		if (file.length > 0) files.push(file);
		// 关键修正（审计 §3.1.1）：只数 new_string 会让"删掉整段"计费为 0。
		// 用被替换区域的表面积，删除与插入都算。
		size = Math.max(String(args.new_string ?? "").length, String(args.old_string ?? "").length);
		detail = "region replace";
	} else if (SHELL_TOOLS.has(tool)) {
		const command = String(args.command ?? "");
		const shell = classifyShell(command, { detection: options.shellDetection });
		shellMechanisms = shell.mechanisms;
		for (const path of shell.paths) files.push(path);
		if (shell.isSourceWrite) {
			kind = "shell-write";
			const body = heredocBodyLength(command);
			size = Math.max(body, command.length);
			detail = `shell write via ${shell.mechanisms.join("+")}`;
		} else {
			kind = "shell-op";
			size = 0;
			detail = "shell (no source write detected)";
		}
	} else if (DELEGATE_TOOLS.has(tool)) {
		kind = "delegate";
		unbounded = true;
		size = String(args.prompt ?? args.task ?? JSON.stringify(args) ?? "").length;
		detail = "delegates write authority to another agent";
	} else if (CONSULT_TOOLS.has(tool)) {
		kind = "consult";
		size = 0;
		detail = "advisor call";
	} else if (tool === "read" || tool === "grep" || tool === "glob") {
		kind = "read";
		size = 0;
		detail = "read-only";
	} else {
		kind = "read";
		size = 0;
		detail = `unclassified tool ${tool}`;
	}

	const sourceFiles = files.filter(isSourcePath);
	return {
		tool,
		kind,
		files,
		sourceFiles,
		size,
		docOnly: files.length > 0 && sourceFiles.length === 0 && files.every(isDocPath),
		unbounded,
		shellMechanisms,
		detail,
	};
}

/** 只有这几类动作会真正消耗/需要授权。 */
export function isMutating(action) {
	return ["write", "edit", "shell-write", "delegate"].includes(action.kind);
}
