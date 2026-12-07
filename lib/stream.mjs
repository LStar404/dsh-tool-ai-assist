/**
 * SSE 分帧器。
 *
 * 为什么单独抽出来：原实现用 `buffer.indexOf("\n\n")` 切帧，而 SSE 规范允许 CRLF (``\r\n``)
 * 与单独的 CR 作为行结束符。遇到发 ``\r\n\r\n`` 的网关时，帧永远不会出队 →
 * 文本永远是空的 → 一路挂到 idle 超时 → 整轮重发。症状是"某些中转特别慢/特别贵"，
 * 而不是报错，所以很难被用户定位。抽成纯函数后可以直接单测这两种换行。
 *
 * 行为契约：
 *   push(chunk) -> string[]   返回这次新完整出来的帧（不含分隔符）
 *   flush()     -> string[]   流结束时把残留的最后一帧吐出来（可选）
 *
 * 跨 chunk 边界的 ``\r\n`` 会被正确处理：末尾的孤立 ``\r`` 先扣住，下一个 chunk 到了再判断。
 *
 * @module
 */
export class SseFramer {
	#buffer = "";
	#heldCr = false;

	/** @param {string} chunk */
	push(chunk) {
		this.#buffer += String(chunk ?? "");
		this.#normalize();
		return this.#drain();
	}

	/** 流结束：把缓冲区里剩下的内容当作最后一帧（如果没有以空行结尾）。 */
	flush() {
		this.#normalize();
		const out = this.#drain();
		const rest = this.#buffer.trim();
		this.#buffer = "";
		if (rest.length > 0) out.push(rest);
		return out;
	}

	#normalize() {
		let text = this.#buffer;
		if (this.#heldCr) {
			text = `\r${text}`;
			this.#heldCr = false;
		}
		if (text.endsWith("\r")) {
			this.#heldCr = true;
			text = text.slice(0, -1);
		}
		this.#buffer = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	}

	#drain() {
		const frames = [];
		let index;
		while ((index = this.#buffer.indexOf("\n\n")) >= 0) {
			frames.push(this.#buffer.slice(0, index));
			this.#buffer = this.#buffer.slice(index + 2);
		}
		return frames;
	}
}

/**
 * 从一个 SSE 帧里取出 data 字段（多行 data 按规范用 \n 连接）。
 * @param {string} frame
 * @returns {string}
 */
export function sseData(frame) {
	const lines = String(frame ?? "").split("\n").filter((line) => line.startsWith("data:"));
	if (lines.length === 0) return "";
	return lines.map((line) => line.slice(5).trim()).join("\n").trim();
}

/** 判断结束原因是否意味着"回答被输出预算截断"。 */
export function isTruncationStop(stopReason) {
	const reason = String(stopReason ?? "").toLowerCase();
	return reason === "length" || reason === "max_tokens" || reason === "incomplete";
}
