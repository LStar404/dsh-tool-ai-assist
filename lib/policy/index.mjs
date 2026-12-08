/**
 * 策略层公共入口。
 * 对外只暴露「归一化动作 + 策略」两件事，插件与离线模拟器都从这里拿，保证同源。
 */
export * from "./types.mjs";
export * from "./action.mjs";
export * from "./policies.mjs";
