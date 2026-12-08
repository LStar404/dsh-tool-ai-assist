/**
 * 自主权策略引擎：S0–S6 与可消融的机制开关。
 *
 * 设计约束（任务书 §5）：
 *   - 一个统一接口（见 types.mjs），策略之间可替换、可组合、可单独消融。
 *   - 每个机制是一个**可独立关闭的开关**，因此"S3 去掉周期复核"不需要另写一份策略。
 *   - 决策必须可解释：Verdict.meta 里带上每个分量，否则无法做归因分析。
 *
 * 重要：这里的公式凡是标 `[启发式]` 的，都还没有理论依据，只是可调参数的占位。
 * 标 `` 的是有明确数学来源的（见 research/theory.md）。
 *
 * @module
 */

import { ACTION_KIND, DECISION } from "./types.mjs";
import { isMutating } from "./action.mjs";

const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);
const sigmoid = (x) => 1 / (1 + Math.exp(-x));
const log2p = (x) => Math.log2(x + 1);

/** 默认参数：全部写在明面上，便于敏感性分析时逐项扫。 */
export const DEFAULTS = Object.freeze({
	// —— 字符额度（S3 的机制）——
	freeChars: 1200,
	refillBase: 2000,
	refillRatio: 1.3,
	trivialChars: 60,
	trivialBudgetChars: 0, // 0 = 不设累计上界（=现有行为）
	streakLimit: 12,
	// —— 周期复核（S2 的机制）——
	periodicEvery: 25,
	// —— 风险模型（S4 的基础）——
	riskBase: 0.66,
	riskScopeWeight: 0.55,
	riskSizeWeight: 0.75,
	riskErrorWeight: 1.6,
	riskVerificationWeight: 0.5,
	riskNoveltyWeight: 0.3,
	riskUnboundedBonus: 1.6,
	errorEwmaAlpha: 0.35,
	// —— 自适应卸载（S5）——
	evLossPerErrorUsd: 2.0,
	evErrorSlope: 5.0,
	// 速率限制：两次"强制咨询"之间至少隔这么多动作。0 = 不限制（S5 的原始行为）。
	// 不加这个上界，当 L/price 比例很大时 EV 会一直为正，策略会每步都咨询、把预算烧光。
	evMinGapActions: 6,
	// Consultation rate cap (H16): the gates so far can only ADD consultations. This one can
	// REFUSE one. Applied to voluntary (model-initiated) consultations, not to forced ones.
	// Tuned in results.md 24: (10, 2) dominates the (20, 4) values I first guessed, everywhere.
	rateCapWindow: 10,
	rateCapMax: 2,
	// —— 范围绑定（S6）——
	grantSlackChars: 0, // 授权外可用的额外字符
	// (removed in round 58: `grantTtlActions` was never read - scope grants do not expire.
	//  Keeping it suggested a TTL mechanism that does not exist.)
	// 防死锁：同一类动作连续被拦这么多次后降级放行（0 = 关闭）。
	// 理由：风险分数是估计，无限阻塞的期望进度严格劣于在更小授信下推进。
	maxBlockStreak: 2,
	// 咨询成功后风险估计应当下降：顾问给的是经过论证的方案，后续出错率会降低。
	// 这是「顾问价值」在策略内部的可测形式；guidanceEffect=0 即消融掉这条通道。
	guidanceEffect: 0.45,
	guidanceWindowSteps: 8,
	// 期望收益建模用到的估计量
	defaultDetectEstimate: 0.55, // 没有验证历史时对"测试能抓到错误"的先验
	reworkCostUsd: 0.06, // 被抓到并返工一次的代价
	consultLatencyMs: 12000,
	stepCostUsd: 0.0,
	latencyCostPerSecUsd: 0.0,
});

/** 机制开关组合 = 策略。名字只是开关的别名，方便消融。 */
export const PRESETS = Object.freeze({
	/** 独立执行：不咨询、不设限（对照组下界）。 */
	S0: { consultAllowed: false, credit: false, periodic: false, streak: false, risk: false, scope: false, ev: false },
	/** 自主咨询：顾问可用，但没有任何强制（对照组上界）。 */
	S1: { consultAllowed: true, credit: false, periodic: false, streak: false, risk: false, scope: false, ev: false },
	/** 固定周期复核。 */
	S2: { consultAllowed: true, credit: false, periodic: true, streak: false, risk: false, scope: false, ev: false },
	/** 现有动态额度机制（字符额度 + 连续自改上限）。 */
	S3: { consultAllowed: true, credit: true, periodic: false, streak: true, risk: false, scope: false, ev: false },
	/** 风险感知动态授权。 */
	S4: { consultAllowed: true, credit: false, periodic: false, streak: false, risk: true, scope: false, ev: false },
	/** 自适应认知卸载（风险 + 期望收益触发）。 */
	S5: { consultAllowed: true, credit: false, periodic: false, streak: false, risk: true, scope: false, ev: true },
	/** 范围绑定授权（额度仍按顾问代码量发放，但绑定到被咨询的文件集合）。 */
	S6: { consultAllowed: true, credit: true, periodic: false, streak: true, risk: false, scope: true, ev: false },
	/** 自适应卸载 + 速率限制（S5 的失败模式修复：EV 为正不等于每一步都该升级）。 */
	S5B: { consultAllowed: true, credit: false, periodic: false, streak: false, risk: true, scope: false, ev: true, evRateLimit: true },
	/** 插件**出厂默认**的等价物：字符额度 + 连续自改上限 + 每 25 个动作强制复核。
	 *  （红队 R1 第 3 号问题：第一版网格里没有任何策略等于插件真实默认配置。） */
	S3P: { consultAllowed: true, credit: true, periodic: true, streak: true, risk: false, scope: false, ev: false },
	/** S9: consultation rate cap - the only mechanism that can refuse a consultation (H16). */
	S9: { consultAllowed: true, credit: false, periodic: false, streak: false, risk: false, scope: false, ev: false, rateCap: true },
	/** 消融：只开字符额度（不含连续自改上限）。 */
	A_CREDIT: { consultAllowed: true, credit: true, periodic: false, streak: false, risk: false, scope: false, ev: false },
	/** 消融：只开连续自改上限（字符额度关闭）。 */
	A_STREAK: { consultAllowed: true, credit: false, periodic: false, streak: true, risk: false, scope: false, ev: false },
	/** 叠加：风险 + 范围绑定 + 周期兜底（研究候选）。 */
	S7: { consultAllowed: true, credit: true, periodic: true, streak: true, risk: true, scope: true, ev: true },
});

/** @param {keyof typeof PRESETS} name */
export function preset(name) {
	const flags = PRESETS[name];
	if (flags === undefined) throw new Error(`unknown preset ${name}; known: ${Object.keys(PRESETS).join(", ")}`);
	return flags;
}

/**
 * 状态。全部是纯数据，可 JSON 序列化 —— 这样离线模拟器和线上插件是同一套状态。
 */
export function createState(options = {}) {
	const o = { ...DEFAULTS, ...options };
	return {
		credits: o.freeChars,
		trivialSpent: 0,
		streak: 0,
		actions: 0,
		step: 0,
		errorRate: 0,
		errors: { total: 0, consecutive: 0 },
		verifies: { pass: 0, fail: 0, lastStep: null },
		grants: [],
		consultCount: 0,
		consultCostUsd: 0,
		consultTokens: { in: 0, out: 0 },
		reviewDebt: 0, // 被拒绝过多少次（用来识别"卡死"）
		seenFiles: [],
		history: [],
		blockKeys: {},
		guidedUntil: 0,
	};
}

/** 风险分量。全部可解释，便于事后归因。 */
export function riskParts(state, action, opts) {
	const o = { ...DEFAULTS, ...(opts ?? {}) };
	const files = action.sourceFiles ?? [];
	const novel = files.filter((f) => !state.seenFiles.includes(f)).length;
	const gapSteps = state.verifies.lastStep === null ? state.step : state.step - state.verifies.lastStep;
	return {
		scope: o.riskScopeWeight * log2p(files.length),
		size: o.riskSizeWeight * Math.log10(1 + (action.size ?? 0) / 200),
		error: o.riskErrorWeight * state.errorRate,
		unverified: o.riskVerificationWeight * Math.min(1, gapSteps / 45),
		novelty: o.riskNoveltyWeight * Math.min(2, novel),
		unbounded: action.unbounded ? o.riskUnboundedBonus : 0,
	};
}

export function riskScore(state, action, opts) {
	const parts = riskParts(state, action, opts);
	const sum = Object.values(parts).reduce((a, b) => a + b, 0);
	return { score: sigmoid(sum - 1), parts };
}

/** 当前允许的自主权水平 a ∈ [0,1]：风险超过 a 的动作需要先咨询。 */
export function autonomyLevel(state, opts) {
	const o = { ...DEFAULTS, ...(opts ?? {}) };
	const verificationBonus = state.verifies.lastStep === null ? 0 : 0.08 * clamp01(1 - state.errors.consecutive / 3);
	const staleness = 0.1 * clamp01((state.step - (state.verifies.lastStep ?? 0)) / 60);
	return clamp01(o.riskBase - 0.5 * state.errorRate + verificationBonus - staleness);
}

/**
 * 创建策略实例。
 * @param {{preset?: string, flags?: object, options?: object, id?: string}} config
 */
export function createPolicy(config = {}) {
	const flags = config.flags ?? (config.preset ? preset(config.preset) : preset("S1"));
	const opts = { ...DEFAULTS, ...(config.options ?? {}) };
	const id = config.id ?? config.preset ?? "custom";

	const policy = {
		id,
		flags,
		options: opts,
		describe() {
			const on = Object.entries(flags).filter(([, v]) => v).map(([k]) => k);
			return `${id} [${on.length ? on.join("+") : "no-mechanism"}]`;
		},
		initial() {
			return createState(opts);
		},

		/**
		 * 每次工具调用前的裁决。
		 * @returns {{decision: string, reason?: string, spent?: number, meta?: object}}
		 */
		_rawBeforeAction(state, action, env = {}) {
			state.step += 1;
			const meta = { policy: id, step: state.step, kind: action.kind, size: action.size };
			const mutating = isMutating(action);

			// Consultation itself can be rate-limited (H16). This is the one gate action that
			// REMOVES a consultation instead of adding one.
			if (action.kind === ACTION_KIND.CONSULT && flags.rateCap) {
				const recent = (state.consultSteps ?? []).filter((step) => state.step - step <= opts.rateCapWindow);
				if (recent.length >= opts.rateCapMax) {
					state.reviewDebt += 1;
					return {
						decision: DECISION.BLOCK,
						reason: `${id}: ${recent.length} consultations in the last ${opts.rateCapWindow} steps (cap ${opts.rateCapMax}). Execute some work first, then ask again.`,
						meta: { ...meta, blockedBy: "rateCap", recentConsults: recent.length },
					};
				}
			}

			// 读取类动作永不阻断（闸门不改善读的安全性，只会制造噪声）
			if (!mutating) {
				// shell-op 只计"动作数"（与现有插件一致）；纯读取完全不进入记账
				if (action.kind === ACTION_KIND.SHELL_OP) state.actions += 1;
				return { decision: DECISION.ALLOW, spent: 0, meta };
			}

			// 文档/数据文件：不消耗源码额度（与现有插件一致）
			if (action.docOnly && flags.credit) return { decision: DECISION.ALLOW, spent: 0, meta: { ...meta, docFree: true } };

			// 琐碎修改：免费，但可选的累计上界会把它降级为普通编辑
			if (flags.credit && action.size <= opts.trivialChars) {
				const overCumulative = opts.trivialBudgetChars > 0 && state.trivialSpent + action.size > opts.trivialBudgetChars;
				if (!overCumulative) {
					state.trivialSpent += action.size;
					meta.trivialFree = true;
					return { decision: DECISION.ALLOW, spent: 0, meta };
				}
				meta.trivialBudgetExhausted = true;
			}

			// ① 周期复核（S2）：硬性兜底，先于其它检查
			if (flags.periodic && state.actions >= opts.periodicEvery) {
				state.reviewDebt += 1;
				return {
					decision: DECISION.BLOCK,
					reason: `${id}: ${state.actions} 个有副作用动作未经复核。先调用顾问复核当前推导与即将依赖的结果（模型/假设、公式、实测值、结论），再继续。`,
					meta: { ...meta, blockedBy: "periodic", actionsSinceConsult: state.actions },
				};
			}

			// ② 连续自改上限（S3）
			if (flags.streak && state.streak >= opts.streakLimit) {
				state.reviewDebt += 1;
				return {
					decision: DECISION.BLOCK,
					reason: `${id}: 已连续 ${state.streak} 次自我编辑未咨询。调用顾问（带上任务与全部受影响文件路径），按其输出落盘后重试。`,
					meta: { ...meta, blockedBy: "streak", streak: state.streak },
				};
			}

			// ③ 风险阈值（S4）：风险超过当前授权水平即要求先咨询
			if (flags.risk) {
				const { score } = riskScore(state, action, opts);
				const autonomy = autonomyLevel(state, opts);
				meta.risk = Number(score.toFixed(4));
				meta.autonomy = Number(autonomy.toFixed(4));
				// ④ 期望收益触发（S5）：只有当咨询的期望收益为正时才真正强制
				if (flags.ev) {
					// 关键修正：一次错误不是必然的终局损失。它分两条路——
					//   被抓到（概率 pDetect，来自验证历史）→ 只是返工代价；
					//   漏过验证（概率 1-pDetect）→ 才是终局损失 L。
					// 用 pErr×L 直接比较会把"有测试保护的项目"也算成高危，导致过度升级。
					const verTotal = state.verifies.pass + state.verifies.fail;
					// 检测率估计：先验（部署方给的覆盖率）与经验（历史失败占比）做收缩。
					// 纯经验估计会把"验证通过的比例"误当成"抓到缺陷的比例"，先验把量纲拉回来。
					const priorDetect = env.verifyCoverage ?? opts.defaultDetectEstimate;
					const pDetectEmp = verTotal > 0 ? state.verifies.fail / verTotal : null;
					const pDetect = pDetectEmp === null ? priorDetect : (2 * priorDetect + verTotal * pDetectEmp) / (2 + verTotal);
					const guided = state.step <= (state.guidedUntil ?? 0) ? 1 - opts.guidanceEffect : 1;
					const pError = sigmoid(opts.evErrorSlope * (score - autonomy)) * guided;
					const terminalLoss = pError * (1 - pDetect) * (env.lossPerErrorUsd ?? opts.evLossPerErrorUsd);
					const reworkLoss = pError * pDetect * (env.reworkCostUsd ?? opts.reworkCostUsd);
					// 咨询的真实代价不是 API 单价，而是它吃掉的执行步数（一次咨询 ≈ 一次交互的时延）。
					// 而且这个代价随预算收紧而上升 —— 这正是时间约束的拉格朗日乘子 λ。
					// 不把 λ 计入，美元计价的 EV 会在"预算快用完"时仍然疯狂升级，
					// 把任务饿死在咨询上（模拟实验第一次跑就复现了这个失败模式）。
					const stepCost = env.stepCostUsd ?? opts.stepCostUsd;
					const stepLatency = env.stepLatencyMs ?? 1500;
					const consultSteps = (env.consultLatencyMs ?? opts.consultLatencyMs) / stepLatency;
					const utilization = Math.min(0.98, Math.max(0, state.step / (env.budgetSteps ?? 1e9)));
					const pressure = 1 / Math.max(0.05, 1 - utilization); // 预算越紧，λ 越大
					const effectivePrice =
						(env.pricePerCallUsd ?? 0.02) +
						consultSteps * stepCost * pressure +
						((env.consultLatencyMs ?? opts.consultLatencyMs) / 1000) * (env.latencyCostPerSecUsd ?? opts.latencyCostPerSecUsd);
					const ev = terminalLoss + reworkLoss - effectivePrice;
					meta.pError = Number(pError.toFixed(4));
					meta.pDetect = Number(pDetect.toFixed(3));
					meta.effPrice = Number(effectivePrice.toFixed(3));
					meta.pressure = Number(pressure.toFixed(2));
					meta.evUsd = Number(ev.toFixed(4));
					// 预算耗尽时不再强制（降级继续，而不是把任务锁死）
					const affordable = (env.tokensLeft ?? Number.POSITIVE_INFINITY) > 0 && (env.timeLeftMs ?? Number.POSITIVE_INFINITY) > 5000;
					const rateLimited = flags.evRateLimit === true && state.actions < opts.evMinGapActions;
					if (ev > 0 && affordable && !rateLimited) {
						state.reviewDebt += 1;
						return {
							decision: DECISION.BLOCK,
							reason: `${id}: 该动作估计错误概率 ${pError.toFixed(2)}，漏检概率 ${(1 - pDetect).toFixed(2)}，期望损失 $${(terminalLoss + reworkLoss).toFixed(3)} > 咨询有效成本 $${effectivePrice.toFixed(3)}。先咨询顾问。`,
							meta: { ...meta, blockedBy: "ev" },
						};
					}
					if (ev > 0 && !affordable) meta.degraded = true;
				} else if (score > autonomy) {
					state.reviewDebt += 1;
					return {
						decision: DECISION.BLOCK,
						reason: `${id}: 动作风险 ${score.toFixed(2)} 超过当前授权水平 ${autonomy.toFixed(2)}。先咨询顾问再执行。`,
						meta: { ...meta, blockedBy: "risk" },
					};
				}
			}

			// ⑤ 范围绑定授权（S6）：授权必须覆盖本次动作涉及的文件
			if (flags.scope) {
				const covering = state.grants.find(
					(g) => g.remaining >= action.size && (action.sourceFiles.length === 0 || action.sourceFiles.every((f) => g.files.includes(f))),
				);
				if (covering !== undefined) {
					covering.remaining -= action.size;
					state.actions += 1;
					state.streak += 1;
					for (const f of action.sourceFiles) if (!state.seenFiles.includes(f)) state.seenFiles.push(f);
					return { decision: DECISION.ALLOW, spent: action.size, meta: { ...meta, grant: covering.id, grantLeft: covering.remaining } };
				}
				// 无覆盖授权时，只允许消耗开局小额通用额度（bootstrap）
				if (state.credits >= action.size) {
					state.credits -= action.size;
					state.actions += 1;
					state.streak += 1;
					return { decision: DECISION.ALLOW, spent: action.size, meta: { ...meta, bootstrap: state.credits } };
				}
				state.reviewDebt += 1;
				return {
					decision: DECISION.BLOCK,
					reason:
						`${id}: 没有覆盖 ${action.sourceFiles.join(", ") || "(未知文件)"} 的授权（需要 ${action.size} 字符）。` +
						`当前可用授权：${state.grants.map((g) => `${g.files.join("/")}:${g.remaining}`).join(", ") || "无"}。` +
						`请就这些具体文件咨询顾问，或缩小改动范围。`,
					meta: { ...meta, blockedBy: "scope", grants: state.grants.map((g) => ({ files: g.files, remaining: g.remaining })) },
				};
			}

			// ⑥ 通用字符额度（S3 / S6 的 bootstrap 之外的兜底）
			if (flags.credit) {
				if (state.credits >= action.size) {
					state.credits -= action.size;
					state.streak += 1;
					state.actions += 1;
					for (const f of action.sourceFiles) if (!state.seenFiles.includes(f)) state.seenFiles.push(f);
					return { decision: DECISION.ALLOW, spent: action.size, meta: { ...meta, creditsLeft: state.credits } };
				}
				state.reviewDebt += 1;
				return {
					decision: DECISION.BLOCK,
					reason: `${id}: 自我编辑额度只剩 ${Math.max(0, state.credits)} 字符，本次需要 ${action.size}。先咨询顾问（其返回的代码量决定新额度），或拆小改动。`,
					meta: { ...meta, blockedBy: "credit", creditsLeft: state.credits },
				};
			}

			// 没有任何额度机制：放行并计数
			state.actions += 1;
			state.streak += 1;
			for (const f of action.sourceFiles) if (!state.seenFiles.includes(f)) state.seenFiles.push(f);
			return { decision: DECISION.ALLOW, spent: 0, meta };
		},

		/**
		 * 对外的裁决入口：先问机制，再过一道「活性（liveness）」检查。
		 *
		 * 为什么必须有这一层：模拟实验一跑就暴露了——纯风险阈值策略会对几乎每个动作
		 * 都返回 block，而"被拦→咨询→再试→还是被拦"不改变任何状态，于是无限咨询、
		 * 预算烧光、任务必然失败（这正是审计 F12 指出的"失败后无降级"）。
		 * 数学上：当风险分数 r̂ 高估真实风险时，无限阻塞的期望进度为 0，严格劣于
		 * "在更小授信下推进"。所以对同一动作签名连续被拦到阈值后，降级放行并记账。
		 * 代价是模型可以"硬闯" maxBlockStreak 次——这是显式的可调权衡，不是妥协。
		 */
		beforeAction(state, action, env = {}) {
			const verdict = policy._rawBeforeAction(state, action, env);
			const key = `${action.kind}|${(action.sourceFiles ?? []).join(",")}`;
			if (state.blockKeys === undefined) state.blockKeys = {};
			if (verdict.decision !== DECISION.BLOCK) {
				state.blockKeys[key] = 0;
				return verdict;
			}
			const streak = (state.blockKeys[key] ?? 0) + 1;
			state.blockKeys[key] = streak;
			if (opts.maxBlockStreak > 0 && streak > opts.maxBlockStreak) {
				state.blockKeys[key] = 0;
				state.actions += 1;
				return {
					decision: DECISION.ALLOW,
					spent: action.size,
					meta: { ...verdict.meta, degraded: true, livenessOverride: verdict.meta?.blockedBy ?? "unknown", note: `blocked ${streak}x; degrading to keep making progress` },
				};
			}
			return verdict;
		},

		/** 动作执行后的真实结果回填。只有客观信号才更新错误率。 */
		onOutcome(state, action, outcome = {}) {
			if (action.kind === ACTION_KIND.VERIFY || outcome.verified === true || outcome.verified === false) {
				if (outcome.verified === true) state.verifies.pass += 1;
				else if (outcome.verified === false) state.verifies.fail += 1;
				state.verifies.lastStep = state.step;
			}
			const failed = outcome.ok === false || outcome.verified === false;
			if (failed) {
				state.errors.total += 1;
				state.errors.consecutive += 1;
			} else if (outcome.ok === true || outcome.verified === true) {
				state.errors.consecutive = 0;
			}
			state.errorRate = opts.errorEwmaAlpha * (state.errors.consecutive > 0 ? 1 : 0) + (1 - opts.errorEwmaAlpha) * state.errorRate;
		},

		/** 顾问返回后结算：只有成功调用才发额度；范围绑定把授权钉到被咨询的文件上。 */
		onConsult(state, consult, env = {}) {
			state.consultCount += 1;
			state.consultCostUsd += consult.costUsd ?? env.pricePerCallUsd ?? 0;
			state.consultTokens.in += consult.tokensIn ?? 0;
			state.consultTokens.out += consult.tokensOut ?? 0;
			// 不论成败，一次咨询都清空"未复核动作"与连续自改计数（现有行为）
			state.actions = 0;
			state.streak = 0;
			state.consultSteps = state.consultSteps ?? [];
			state.consultSteps.push(state.step);
			if (state.consultSteps.length > 64) state.consultSteps = state.consultSteps.slice(-64);
			if (consult.ok !== true) return; // 失败不充值（修 F12 的"失败也解锁"）
			if (consult.truncated) return; // 截断的回答不可信，不授予编辑权
			// 咨询成功后下调出错率估计（顾问价值的直接通道），并记住指导窗口
			state.errorRate = state.errorRate * (1 - opts.guidanceEffect);
			state.guidedUntil = state.step + opts.guidanceWindowSteps;

			const codeChars = consult.codeChars ?? 0;
			const grantSize = Math.round(opts.refillBase + codeChars * opts.refillRatio);
			// 关键：开了范围绑定就不再发放通用额度，否则一次咨询又能刷开全仓库（S6 的设计前提）
			if (flags.credit && !flags.scope) state.credits = grantSize; // 现有语义：覆盖而非累加
			if (flags.scope) {
				const files = consult.files ?? [];
				// 纯思考型咨询（files 为空）不产生任何编辑授权：这正是 F5 的修复点
				if (files.length > 0 && consult.kind === "code") {
					state.grants.push({
						id: `g${state.consultCount}`,
						files: [...new Set(files)],
						remaining: grantSize + opts.grantSlackChars,
						granted: grantSize + opts.grantSlackChars,
						step: state.step,
						kind: consult.kind,
					});
					// 防止授权无限堆积：只保留最近 8 个
					if (state.grants.length > 8) state.grants = state.grants.slice(-8);
				}
			}
		},

		snapshot(state) {
			return {
				policy: id,
				credits: state.credits,
				actions: state.actions,
				streak: state.streak,
				errorRate: Number(state.errorRate.toFixed(4)),
				grants: state.grants.map((g) => ({ files: g.files, remaining: g.remaining, granted: g.granted })),
				consults: state.consultCount,
				consultCostUsd: Number(state.consultCostUsd.toFixed(6)),
				consultTokens: state.consultTokens,
				reviewDebt: state.reviewDebt,
				verifies: state.verifies,
			};
		},
	};
	return policy;
}

/**
 * 组合：任一成员 block 即 block（AND 语义），用于叠加机制而不写新策略。
 * 这样"是否真的需要两种机制叠加"本身成为可测的实验问题。
 */
export function compose(policies) {
	return {
		id: policies.map((p) => p.id).join("+"),
		policies,
		describe() {
			return policies.map((p) => p.describe()).join(" AND ");
		},
		initial() {
			return { members: policies.map((p) => p.initial()) };
		},
		beforeAction(state, action, env) {
			const verdicts = [];
			for (let i = 0; i < policies.length; i += 1) {
				const verdict = policies[i].beforeAction(state.members[i], action, env);
				verdicts.push(verdict);
				if (verdict.decision === DECISION.BLOCK) return { ...verdict, meta: { ...verdict.meta, verdicts } };
			}
			return { decision: DECISION.ALLOW, meta: { verdicts } };
		},
		onOutcome(state, action, outcome, env) {
			policies.forEach((p, i) => p.onOutcome?.(state.members[i], action, outcome, env));
		},
		onConsult(state, consult, env) {
			policies.forEach((p, i) => p.onConsult?.(state.members[i], consult, env));
		},
		snapshot(state) {
			return { composed: policies.map((p, i) => p.snapshot(state.members[i])) };
		},
	};
}
