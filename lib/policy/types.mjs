/**
 * 统一策略接口（types）。
 *
 * 设计目标（对应任务书 §5）：
 *   - 所有策略共享同一个 `Policy` 形状，可独立单测、可替换、可组合、可消融。
 *   - 策略只看「归一化动作 + 状态」，不认识任何具体工具实现，因此也能在离线模拟器里跑。
 *
 * 一个策略必须实现：
 *   id, describe()
 *   initial(opts) -> state
 *   beforeAction(state, action, env) -> Verdict
 *   onOutcome(state, action, outcome, env) -> void      // 动作执行后回填真实结果（错误/测试）
 *   onConsult(state, consult, env) -> void              // 顾问调用返回后结算
 *   snapshot(state) -> object                           // 可观测
 *
 * Verdict.decision:
 *   "allow" —— 放行
 *   "block" —— 拒绝，reason 会变成给主模型的错误文本（必须包含下一步该做什么）
 *   "warn"  —— 放行但在返回值里附加提醒（不改变控制流）
 *
 * @typedef {import("./action.mjs").ActionInfo} ActionInfo
 */

export const DECISION = Object.freeze({ ALLOW: "allow", BLOCK: "block", WARN: "warn" });

/** 动作类别：决定风险模型的输入。 */
export const ACTION_KIND = Object.freeze({
	READ: "read",
	WRITE: "write",
	EDIT: "edit",
	SHELL_WRITE: "shell-write",
	SHELL_OP: "shell-op",
	DELEGATE: "delegate",
	CONSULT: "consult",
	VERIFY: "verify",
});

/** @typedef {{decision: "allow"|"block"|"warn", reason?: string, spent?: number, meta?: object}} Verdict */

/**
 * 动作执行结果。用于把「模型自报的错误」和「客观验证」区分开——
 * 这是风险估计唯一可信的信号来源。
 * @typedef {{
 *   ok?: boolean,
 *   error?: string|null,
 *   verified?: boolean|null,   // 客观验证（编译/测试/断言）结果；null = 未验证
 *   repeated?: boolean,        // 是否与该会话中之前的错误同类
 *   charsChanged?: number,
 * }} Outcome
 */

/**
 * 顾问调用结算。
 *   ok=false 的调用不发放任何授权（防止"失败也充值"）。
 *   files 是本次咨询真正覆盖的文件集合，S6 用它构造授权范围。
 * @typedef {{
 *   kind: "think"|"code",
 *   ok: boolean,
 *   files?: string[],
 *   codeChars?: number,
 *   tokensIn?: number,
 *   tokensOut?: number,
 *   costUsd?: number,
 *   latencyMs?: number,
 *   truncated?: boolean,
 *   failureKind?: string|null,
 * }} Consult
 */

/**
 * 环境：策略不自己读时钟/配置，全部由 env 注入，保证可复现。
 * @typedef {{
 *   now: number,
 *   pricePerCallUsd: number,
 *   tokensLeft: number,
 *   timeLeftMs: number,
 *   lossPerErrorUsd: number,
 * }} Env
 */
