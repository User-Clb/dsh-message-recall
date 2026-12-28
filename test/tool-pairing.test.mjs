/**
 * tool-pairing 平衡回归：撤回带 tool-call 的助手消息不能留下孤儿 tool/result。
 *
 * 复现 2026-12-28 现场：surface 上 assistant/message(seq 2128, 1 个 tool-call)
 * 后跟 tool/result(seq 2132)。旧版 scope='only' 只遮蔽 2128，留下 2132，
 * 内核 compaction 在下一次模型切换时抛
 *   "tool-pairing balance: tool/result at surface seq 2132 has no matching tool-call (corrupt surface)"
 * 并包装成 MODEL_SWITCH_COMPACTION_FAILED；上游也会以「工具调用记录对不上」返回 400。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerRecall } from '../src/recall.js';

function makeSession(events) {
  const log = [...events];
  const appended = [];
  const nodes = events.filter((event) => event.surfaceOp === 'append').map((event) => event.seq);
  return {
    appended,
    snapshotEvents: () => log,
    surface: { get nodes() { return [...nodes]; } },
    append(type, data, opts) {
      const event = { type, seq: log.length, time: Date.now(), data, ...opts };
      log.push(event);
      appended.push(event);
      const op = opts?.surfaceOp;
      if (op === undefined || op === 'append') nodes.push(event.seq);
      else if (op && typeof op === 'object' && op.op === 'replace') {
        for (let i = nodes.length - 1; i >= 0; i -= 1) {
          if (nodes[i] >= op.startSeq && nodes[i] <= op.endSeq) nodes.splice(i, 1);
        }
        nodes.push(event.seq);
      }
      return event;
    },
    deriveMessages() {
      const set = new Set(nodes);
      return log.filter((e) => set.has(e.seq) && (e.type === 'user/message' || e.type === 'assistant/message'))
        .map((e) => ({ id: e.data?.id ?? e.data?.message?.id, role: e.type === 'user/message' ? 'user' : 'assistant', content: e.data?.content ?? e.data?.message?.content ?? [] }));
    },
  };
}

/** 与内核 @deepseek-ai/dsh-compaction/tool-pairing 的 eventDelta 一致。 */
function delta(event) {
  if (event?.type === 'assistant/message') {
    return (event.data?.message?.content ?? []).filter((b) => b?.type === 'tool-call').length;
  }
  if (event?.type === 'tool/result') return -1;
  return 0;
}

function assertBalanced(session) {
  const bySeq = new Map(session.snapshotEvents().map((e) => [e.seq, e]));
  let open = 0;
  for (const seq of session.surface.nodes) {
    open += delta(bySeq.get(seq));
    assert.ok(open >= 0, `surface seq ${seq} 出现 tool-pairing 失衡`);
  }
}

function makeCtx(session, sessionId) {
  if (!session.id) session.id = sessionId;
  return {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === sessionId ? session : undefined), list: () => [session] };
      if (name === 'agents') return { get: () => ({ phase: { kind: 'idle' }, inbox: { nextTurn: [], nextStep: [] } }) };
      if (name === 'sessionController') return { updateQueue: async () => {} };
      throw new Error(`unknown service ${name}`);
    },
  };
}

const user = (seq, id, text) => ({
  type: 'user/message', seq, time: 1700000000000 + seq, surfaceOp: 'append',
  data: { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
});
const assistant = (seq, id, content) => ({
  type: 'assistant/message', seq, time: 1700000000000 + seq, surfaceOp: 'append',
  data: { message: { id, role: 'assistant', content } },
});
const toolResult = (seq, callId) => ({
  type: 'tool/result', seq, time: 1700000000000 + seq, surfaceOp: 'append', sourceEventSeqs: [seq - 1],
  data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'ok' }], id: `tr-${callId}` }, isError: false },
});

test('scope=only 撤回带 tool-call 的助手消息时连带遮蔽配对 tool/result', async () => {
  const sessionId = 's-pairing';
  const session = makeSession([
    user(0, 'u0', '开始干活'),
    assistant(1, 'a1', [
      { type: 'text', text: '先看日志' },
      { type: 'tool-call', id: 'call_1', name: 'ops_bash', arguments: '{}' },
    ]),
    toolResult(2, 'call_1'),
    assistant(3, 'a2', [{ type: 'text', text: '结论' }]),
    user(4, 'u1', '继续'),
  ]);
  assertBalanced(session);
  const result = await registerRecall.recall(makeCtx(session, sessionId), { sessionId, seq: 1, scope: 'only' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.startSeq, 1);
  assert.equal(result.endSeq, 2, '必须连带遮蔽配对的 tool/result');
  assert.equal(result.recalledCount, 2);
  const marker = session.appended.at(-1);
  assert.deepEqual(marker.surfaceOp, { op: 'replace', startSeq: 1, endSeq: 2 });
  assert.deepEqual(marker.sourceEventSeqs, [1, 2]);
  assert.ok(marker.data.recalledIds.includes('a1'));
  assert.ok(!session.surface.nodes.includes(2), 'tool/result 必须离开表面');
  assert.ok(session.surface.nodes.includes(3) && session.surface.nodes.includes(4), '后续轮次保留');
  assertBalanced(session);
});

test('多条 tool-call / tool/result 一次补齐到平衡', async () => {
  const sessionId = 's-pairing-multi';
  const session = makeSession([
    user(0, 'u0', '跑两条命令'),
    assistant(1, 'a1', [
      { type: 'tool-call', id: 'call_a', name: 'ops_bash', arguments: '{}' },
      { type: 'tool-call', id: 'call_b', name: 'ops_bash', arguments: '{}' },
    ]),
    toolResult(2, 'call_a'),
    toolResult(3, 'call_b'),
    assistant(4, 'a2', [{ type: 'text', text: '结束' }]),
  ]);
  const result = await registerRecall.recall(makeCtx(session, sessionId), { sessionId, seq: 1, scope: 'only' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.endSeq, 3);
  assert.deepEqual(session.appended.at(-1).sourceEventSeqs, [1, 2, 3]);
  assert.ok(!session.surface.nodes.includes(2) && !session.surface.nodes.includes(3));
  assertBalanced(session);
});

test('既有损坏历史（起点前已有孤儿 result）拒绝撤回，不写 replace 事件', async () => {
  const sessionId = 's-already-corrupt';
  const session = makeSession([
    toolResult(0, 'orphan'),
    user(1, 'u0', '你好'),
    assistant(2, 'a1', [{ type: 'text', text: '无工具调用' }]),
  ]);
  const result = await registerRecall.recall(makeCtx(session, sessionId), { sessionId, seq: 1, scope: 'only' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unbalanced-history');
  assert.equal(session.appended.length, 0);
});

test('配对缺口跨过后续人类用户消息时拒绝撤回，避免吞掉别的轮次', async () => {
  const sessionId = 's-cross-turn';
  const session = makeSession([
    assistant(0, 'a0', [{ type: 'tool-call', id: 'call_x', name: 'ops_bash', arguments: '{}' }]),
    user(1, 'u0', '新的一轮'),
    assistant(2, 'a1', [{ type: 'text', text: '回复' }]),
    toolResult(3, 'call_x'),
  ]);
  const result = await registerRecall.recall(makeCtx(session, sessionId), { sessionId, seq: 0, scope: 'only' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'unbalanced-history');
  assert.equal(session.appended.length, 0);
});
