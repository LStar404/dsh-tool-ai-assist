import test from "node:test";
import assert from "node:assert/strict";
import { SseFramer, sseData, isTruncationStop } from "../lib/stream.mjs";

/** 用旧的切帧逻辑跑同一份输入，作为对照：证明修复的确改变了行为。 */
function legacyFrames(input) {
	const out = [];
	let buf = input;
	let index;
	while ((index = buf.indexOf("\n\n")) >= 0) {
		out.push(buf.slice(0, index));
		buf = buf.slice(index + 2);
	}
	return out;
}

test("LF 分隔：两帧都能切出来（回归基线）", () => {
	const framer = new SseFramer();
	const frames = framer.push('data: {"a":1}\n\ndata: {"b":2}\n\n');
	assert.equal(frames.length, 2);
	assert.equal(sseData(frames[0]), '{"a":1}');
	assert.equal(sseData(frames[1]), '{"b":2}');
});

test("CRLF 分隔：旧逻辑切出 0 帧，新逻辑切出 2 帧", () => {
	const input = 'event: x\r\ndata: {"a":1}\r\n\r\ndata: {"b":2}\r\n\r\n';
	assert.equal(legacyFrames(input).length, 0, "对照：旧逻辑确实一帧都切不出");
	const frames = new SseFramer().push(input);
	assert.equal(frames.length, 2);
	assert.equal(sseData(frames[0]), '{"a":1}');
});

test("只有 CR 的流：末尾孤立的 CR 必须先扣住（它可能是 CRLF 的前半）", () => {
	// 这是流式解析的固有歧义：收到 "\r" 时无法判断后面是否还有 "\n"。
	// 正确行为是扣住它，等下一个 chunk 或 flush。
	const framer = new SseFramer();
	const first = framer.push('data: {"a":1}\r\rdata: {"b":2}\r\r');
	assert.equal(first.length, 1, "前两帧的分隔符完整，可以确定");
	const rest = framer.flush();
	assert.equal(rest.length, 1, "flush 时把最后一帧补出来");
	assert.equal(sseData(rest[0]), '{"b":2}');
});

test("跨 chunk 边界断开在 \\r\\n\\r\\n 中间也不会丢帧或串帧", () => {
	const framer = new SseFramer();
	const frames = [];
	// 逐字符喂进去，是最苛刻的切分
	for (const ch of 'data: {"a":1}\r\n\r\ndata: {"b":2}\r\n\r\n') frames.push(...framer.push(ch));
	assert.equal(frames.length, 2);
	assert.equal(sseData(frames[0]), '{"a":1}');
	assert.equal(sseData(frames[1]), '{"b":2}');
});

test("多行 data 按规范用换行拼接", () => {
	const frames = new SseFramer().push('data: {"a":\ndata: 1}\n\n');
	assert.equal(frames.length, 1);
	assert.equal(sseData(frames[0]), '{"a":\n1}');
});

test("event: 行被忽略，data 之外的字段不影响解析", () => {
	const frames = new SseFramer().push('event: content_block_delta\nid: 7\ndata: {"t":"x"}\n\n');
	assert.equal(sseData(frames[0]), '{"t":"x"}');
});

test("[DONE] 作为单独数据帧返回，由调用方判断", () => {
	const frames = new SseFramer().push("data: [DONE]\n\n");
	assert.equal(sseData(frames[0]), "[DONE]");
});

test("没有结尾空行时，flush 把残留帧吐出来", () => {
	const framer = new SseFramer();
	assert.equal(framer.push('data: {"a":1}').length, 0);
	const rest = framer.flush();
	assert.equal(rest.length, 1);
	assert.equal(sseData(rest[0]), '{"a":1}');
});

test("截断结束原因识别", () => {
	for (const reason of ["length", "max_tokens", "incomplete", "MAX_TOKENS"]) assert.ok(isTruncationStop(reason), reason);
	for (const reason of ["stop", "end_turn", "tool_calls", "", undefined]) assert.ok(!isTruncationStop(reason), String(reason));
});
