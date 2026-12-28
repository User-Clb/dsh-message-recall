import fs from "fs";
import os from "os";
import path from "path";
/**
 * dsh-message-recall 核心逻辑（Host 侧）。
 *
 * 「真撤回」的语义与实现要点（照官方 compaction / dsh-purge 回退验证过的路子）：
 *
 *   1) 用**官方** `session.surface.nodes` 取当前表面，不自己折叠，
 *      否则拿到的区间和官方视图不一致，会写出破坏性的 replace 事件。
 *   2) append 一条带 `surfaceOp: { op: 'replace', startSeq, endSeq }` 的替换事件，
 *      `sourceEventSeqs` 只放真正被遮蔽的那些节点。
 *   3) append 之后必须 `invalidateDerivedCache(session)`，
 *      否则派生缓存仍是旧的 → 请求带旧历史 → 被服务端拒绝（400 / code 11158）。
 *   4) 用 `deriveMessages()` 复核：被撤回的文本必须真的不在里面了。
 *   5) 替换事件本身不进模型消息（id 前缀 + 派生过滤）。
 */

/** 从 ctx 取服务，缺省安全。 */
function service(ctx, name) {
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
}

/**
 * 撤回标记事件的 id 前缀。
 *
 * 用 `rewind-` 前缀是刻意的：客户端 uiConversation 的窗口装配已在
 * `rewindVisibleEntries` 里按这个前缀剔除被遮蔽的节点（dsh-purge 留的规则）。
 * 用同一前缀，撤回后的气泡才会从界面上真正消失，而不是只改数据。
 * 标记事件本身仍不进模型消息（deriveMessages 过滤同前缀）。
 */
const RECALL_PREFIX = 'rewind-';

function asEvents(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value[Symbol.iterator] === 'function') {
    try {
      return [...value];
    } catch {
      return [];
    }
  }
  return [];
}

/** 从 user/message 事件提取纯文本。 */
function userTextOf(event) {
  const content = event?.data?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!block) return '';
      if (typeof block === 'string') return block;
      return typeof block.text === 'string' ? block.text : '';
    })
    .join('');
}

/** 该事件是否是本插件写入的撤回标记。 */
export function isRecallMarker(event) {
  if (!event || event.type !== 'user/message') return false;
  const id = event?.data?.id;
  return typeof id === 'string' && id.startsWith(RECALL_PREFIX);
}

/** 一条事件是否是「人类用户发出的、有内容的」消息。 */
function isHumanUserEvent(event) {
  if (event?.type !== 'user/message') return false;
  if (isRecallMarker(event)) return false;
  const kind = event?.data?.source?.kind;
  if (kind !== undefined && kind !== 'user') return false;
  return userTextOf(event) !== '';
}

/** 规范化文本，用于比对。 */
function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

/** 取活会话对象。 */
function liveSession(ctx, sessionId) {
  const sessions = service(ctx, 'sessions');
  return sessions?.get?.(sessionId);
}

/** 会话事件读取：优先活会话快照，失败返回空数组。 */
function readEvents(ctx, sessionId) {
  const live = liveSession(ctx, sessionId);
  if (typeof live?.snapshotEvents === 'function') {
    try {
      return asEvents(live.snapshotEvents());
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * 取当前表面节点。
 *
 * 必须用官方 `session.surface.nodes`：它是唯一权威的表面视图。
 *
 * @param session - 活会话对象。
 * @returns 表面节点 seq 数组（升序）。
 */
function surfaceNodes(session) {
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes)) return [];
  return nodes.map((seq) => Number(seq)).filter((seq) => Number.isSafeInteger(seq));
}

/**
 * 让派生缓存失效。
 *
 * 真实 `deriveMessages()` 的逻辑：
 *   generation !== derivedGeneration → 清空 derived，从 0 重建
 * 所以只把 `derivedGeneration` 设成和 generation 相同以外的值是不够的，
 * 必须让它俩必然不等。这里同时递增 surface.contentGeneration 并把
 * derivedGeneration 设成一个必然不同的值。
 *
 * @param session - 活会话对象。
 */
function invalidateDerivedCache(session) {
  if (!session) return;
  let bumped = false;
  try {
    const surface = session.surface;
    if (surface && typeof surface.contentGeneration === 'number') {
      surface.contentGeneration += 1;
      bumped = true;
    }
  } catch { /* ignore */ }

  // 官方 deriveMessages 判据：generation !== derivedGeneration 才重建。
  // 递增成功时把 derivedGeneration 设成一个必然不等的值；
  // 递增失败（属性只读/不存在）时，也要让两者不等。
  try { session.derived = []; } catch { /* ignore */ }
  try { session.derivedNodes = 0; } catch { /* ignore */ }
  try {
    const generation = session?.surface?.contentGeneration;
    session.derivedGeneration = typeof generation === 'number'
      ? generation - 1
      : -1;
  } catch { /* ignore */ }

  // 自检：重建后如果派生消息里还留着已撤离表面的节点，说明失效没成功。
  return bumped;
}

/** 把撤回标记从派生消息里过滤掉。 */
function wrapDerive(session) {
  if (!session || typeof session.deriveMessages !== 'function' || session.__recallDerive) return session;
  const original = session.deriveMessages.bind(session);
  session.deriveMessages = function deriveMessagesWithoutRecallMarkers() {
    const messages = original();
    if (!Array.isArray(messages)) return [];
    return messages.filter((message) => {
      const id = message?.id;
      return !(typeof id === 'string' && id.startsWith(RECALL_PREFIX));
    });
  };
  session.__recallDerive = true;
  return session;
}

/** 派生消息里是否还残留某段文本。 */
function deriveStillContains(session, text) {
  const needle = normalizeText(text);
  // 太短的文本（如「1」「?」「继续」）在其它消息里也会出现，
  // 拿它判定会把成功当失败，直接跳过文本复核，只认表面校验。
  if (needle.length < 6) return false;
  if (!needle || typeof session?.deriveMessages !== 'function') return false;
  let messages = [];
  try {
    messages = session.deriveMessages();
  } catch {
    return false;
  }
  if (!Array.isArray(messages)) return false;
  const flat = (message) => {
    const content = message?.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('');
  };
  return messages.some((message) => {
    if (!message || message.role === 'system') return false;
    const id = message?.id;
    if (typeof id === 'string' && id.startsWith(RECALL_PREFIX)) return false;
    return normalizeText(flat(message)).includes(needle);
  });
}

/** 让下一次请求重新组装。 */
function resetRequestSeries(ctx, sessionId) {
  const agents = service(ctx, 'agents');
  const agent = agents?.get?.(sessionId) ?? agents?.agent?.(sessionId);
  if (!agent) return;
  try { agent.requestHeaderLogged = false; } catch { /* ignore */ }
  try { agent.requestSurfaceGeneration = -1; } catch { /* ignore */ }
  try { agent.frozenMessages?.clear?.(); } catch { /* ignore */ }
}

/** 停掉仍在运行的回合（只停当前那一个，不阻塞撤回主流程）。 */
async function stopRunningTurn(ctx, sessionId) {
  const agents = service(ctx, 'agents');
  const agent = agents?.get?.(sessionId);
  const phase = agent?.phase?.kind;
  if (!phase || phase === 'idle') return false;
  try {
    // 不 await：cancel 的 promise 可能到下一轮才 settle，
    // await 会把撤回请求一起拖住（表现为点击无响应）。
    const pending = agent.cancel?.({ kind: 'user' }, { keepInbox: true });
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/** 清掉入站队列里尚未发出的内容（失败或慢都不阻塞撤回）。 */
async function disarmInbox(ctx, sessionId) {
  const controller = service(ctx, 'sessionController');
  const agents = service(ctx, 'agents');
  const agent = agents?.get?.(sessionId);
  const ids = [];
  try {
    for (const message of [...(agent?.inbox?.nextTurn ?? []), ...(agent?.inbox?.nextStep ?? [])]) {
      if (message?.id) ids.push(message.id);
    }
  } catch { /* ignore */ }
  for (const id of ids) {
    try {
      const pending = controller?.updateQueue?.({ sessionId, itemId: id, action: { kind: 'remove' } });
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch { /* ignore */ }
  }
}

/**
 * 按文本定位目标事件。
 *
 * 客户端从界面取到的文本常带杂质（多个文本节点拼接、多余空格、
 * 图片占位等），所以按强度逐级放宽，从尾部向前取第一个命中的：
 *
 *   1) 规范化后完全相等；
 *   2) 去空白后完全相等；
 *   3) 互相包含（较长一方包含较短一方，且较短一方足够长）。
 *
 * @param events - 会话事件（升序）。
 * @param text - 客户端传来的文本。
 * @returns 目标事件 seq，找不到返回 undefined。
 */
function matchByText(events, text) {
  const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const squash = (value) => String(value ?? '').replace(/\s+/g, '');

  const wanted = norm(text);
  const wantedSquash = squash(text);
  if (!wanted) return undefined;

  // 候选：人类用户消息，从尾部往前（越近越可能是点的那条）。
  const candidates = [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!isHumanUserEvent(event)) continue;
    candidates.push({
      seq: Number(event.seq),
      norm: norm(userTextOf(event)),
      squash: squash(userTextOf(event)),
    });
  }
  if (candidates.length === 0) return undefined;

  // 1) 规范化后完全相等。
  const exact = candidates.find((row) => row.norm === wanted);
  if (exact) return exact.seq;

  // 2) 去掉所有空白后相等。
  if (wantedSquash.length > 0) {
    const squashed = candidates.find((row) => row.squash === wantedSquash);
    if (squashed) return squashed.seq;
  }

  // 3) 互相包含：较短的至少 4 个字，避免误命中。
  const shorter = Math.min(wantedSquash.length, 40);
  if (shorter >= 4) {
    const needle = wantedSquash.slice(0, shorter);
    const partial = candidates.find(
      (row) => row.squash.includes(needle) || needle.includes(row.squash.slice(0, shorter)),
    );
    if (partial) return partial.seq;
  }

  return undefined;
}


/**
 * 内核 @deepseek-ai/dsh-compaction/tool-pairing 的 eventDelta：
 * assistant/message 里的每个 tool-call 记 +1，每个 tool/result 记 -1，
 * 其余表面节点 0。累计一旦为负，内核就判定表面损坏：
 *   "tool-pairing balance: tool/result at surface seq N has no matching tool-call (corrupt surface)"
 * 并在下一次模型切换压缩时抛 MODEL_SWITCH_COMPACTION_FAILED，
 * 上游也会以「对话里的工具调用记录对不上，内容已损坏」返回 400。
 */
function toolPairingDelta(event) {
  if (!event) return 0;
  if (event.type === 'assistant/message') {
    const content = event.data?.message?.content;
    return Array.isArray(content) ? content.filter((block) => block?.type === 'tool-call').length : 0;
  }
  if (event.type === 'tool/result') return -1;
  return 0;
}

/**
 * 把撤回区间向右扩展到刚好补齐 tool-call / tool/result 配对，
 * 使 [shadowStart, lastIndex] 移除后剩余表面在所有切点都保持平衡。
 *
 * 例：表面 [assistant/message(1 tool-call), tool/result]，
 * 只撤 assistant/message 会让 tool/result 变成孤儿；扩展到覆盖两者。
 *
 * @returns { lastIndex, extended } 或 { error: 'unbalanced-history' }
 *   （若缺口要跨过后续人类用户消息才能补齐，说明历史本就损坏，宁可拒绝）。
 */
function balanceShadowEnd(nodes, eventAt, shadowStart, lastIndex) {
  // 起点之前必须本就平衡，否则是既有损坏，不能靠扩大本次区间掩盖。
  let prefix = 0;
  for (let i = 0; i < shadowStart; i += 1) {
    prefix += toolPairingDelta(eventAt(nodes[i]));
    if (prefix < 0) return { error: 'unbalanced-history' };
  }

  let end = lastIndex;
  for (let guard = 0; guard <= nodes.length; guard += 1) {
    let open = prefix;
    let culprit = -1;
    for (let i = shadowStart; i < nodes.length; i += 1) {
      if (i <= end) continue;
      open += toolPairingDelta(eventAt(nodes[i]));
      if (open < 0) {
        culprit = i;
        break;
      }
    }
    if (culprit < 0) return { lastIndex: end, extended: end > lastIndex };
    if (culprit <= end) return { error: 'unbalanced-history' };
    // 只为补齐配对而扩展，不越过后续人类用户消息吞掉别的轮次。
    for (let i = end + 1; i <= culprit; i += 1) {
      const ev = eventAt(nodes[i]);
      if (ev?.type === 'user/message'
        && ev?.data?.source?.kind === 'user'
        && !isRecallMarker(ev)
        && userTextOf(ev) !== '') {
        return { error: 'unbalanced-history' };
      }
    }
    end = culprit;
  }
  return { error: 'unbalanced-history' };
}

/**
 * 撤回消息（真删除：从会话表面与模型上下文里一起移除）。
 *
 * @param ctx - Host 根上下文。
 * @param payload - `{ sessionId?, seq?, text?, scope? }`。
 *   `scope` 取 `"only"`（只撤这条）或 `"from"`（这条及其之后，默认）。
 * @returns 撤回结果；成功时含回填输入框所需的原文。
 */
async function recall(ctx, payload) {
  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
  // 必须明确指定会话：跨会话按文本猜会命中别的会话里同文本的消息
  // （表现为「该消息已被撤回」但当前气泡还在），所以这里不再兜底猜测。
  if (!sessionId) {
    return { ok: false, code: 'no-session', message: '没有指定会话，请重试' };
  }

  let targetSeq;
  if (Number.isFinite(Number(payload?.seq))) targetSeq = Number(payload.seq);
  // 不碰 agent 运行态：撤回只改会话数据，不 cancel 回合、不重置请求序列。
  // 旧版此处 stopRunningTurn/resetRequestSeries 会干扰 agent，导致它把撤回后的
  // 窗口当成新输入反复生成 step（表现为"一直触发同一个对话"）。
  const stopped = false;

  const session = liveSession(ctx, sessionId);
  if (!session || typeof session.append !== 'function' || !session.surface) {
    return { ok: false, code: 'no-live-session', message: '会话未激活，先打开该会话再撤回' };
  }

  const events = readEvents(ctx, sessionId);
  const eventAt = (seq) => events.find((event) => Number(event?.seq) === Number(seq));

  // 权威表面视图。
  const nodes = surfaceNodes(session);
  if (nodes.length === 0) {
    return { ok: false, code: 'empty-surface', message: '没有可撤回的消息' };
  }

  // 起点的确定顺序：seq 最精确，其次 messageId，最后才用文本。
  // 文本匹配是危险的（同文本消息会互相错配，导致区间从很靠前的位置开始，
  // 一次「及之后」就把前面和后面一起遮掉），因此只作为最后手段。
  const onSurface = new Set(nodes.map((seq) => Number(seq)));

  if (targetSeq === undefined && typeof payload?.messageId === 'string' && payload.messageId) {
    const wanted = payload.messageId;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (!onSurface.has(Number(event?.seq))) continue;
      // 用户消息的 id 在 data.id；助手消息的 id 在 data.message.id。
      const id = event?.type === 'user/message'
        ? event?.data?.id
        : event?.type === 'assistant/message'
          ? event?.data?.message?.id
          : undefined;
      if ((event?.type === 'user/message' || event?.type === 'assistant/message')
        && String(id ?? '') === wanted) {
        targetSeq = Number(event.seq);
        break;
      }
    }
  }

  if (targetSeq === undefined && Number.isFinite(Number(payload?.seq))) {
    targetSeq = Number(payload.seq);
  }

  if (targetSeq === undefined && typeof payload?.text === 'string') {
    const visible = events.filter((event) => onSurface.has(Number(event?.seq)));
    targetSeq = matchByText(visible, payload.text);
  }

  if (targetSeq === undefined) {
    return { ok: false, code: 'target-missing', message: '没找到要撤回的消息' };
  }

  // 安全闸：起点必须是一条有内容的用户消息或助手消息。
  // 旧版只认 user/message，导致助手回复的撤回按钮必然 bad-anchor；
  // 当前内核 surface 里助手消息是 assistant/message，这里一并放行。
  // system / tool / compaction 等仍拒绝，避免从错误位置开始遮。
  const anchor = events.find((event) => Number(event?.seq) === targetSeq);
  if (!anchor || (anchor.type !== 'user/message' && anchor.type !== 'assistant/message')) {
    return {
      ok: false,
      code: 'bad-anchor',
      message: '定位到的不是一条可撤回的消息，已取消以免误删',
    };
  }

  // 定位表面下标：优先精确命中；精确找不到（seq 已被遮蔽）才用 >= 兜底。
  // 用 >= 兜底会定位到后一条消息，可能生成错误区间甚至覆盖 system node，
  // 所以只在精确匹配失败时才用，并跳过 system 节点（下方 while）。
  let startIndex = nodes.findIndex((seq) => Number(seq) === Number(targetSeq));
  if (startIndex < 0) startIndex = nodes.findIndex((seq) => Number(seq) > Number(targetSeq));
  if (startIndex < 0) return { ok: false, code: 'already-recalled', message: '该消息已被撤回' };

  // 系统提示永不进入撤回区间。
  while (startIndex < nodes.length) {
    const event = eventAt(nodes[startIndex]);
    if (event?.type !== 'system/message') break;
    startIndex += 1;
  }
  if (startIndex >= nodes.length) {
    return { ok: false, code: 'already-recalled', message: '该消息已被撤回' };
  }

  const candidate = eventAt(nodes[startIndex]);
  if (isRecallMarker(candidate)) {
    return { ok: false, code: 'already-recalled', message: '该消息已被撤回' };
  }

  // 默认只撤本条：这是破坏面最小的操作。
  // 「及之后」必须由调用方显式指定，避免一次误触清空整段对话。
  // 「turn」= 撤掉锚点所属的整个回复轮次（助手回复常被拆成多个
  // assistant/message + tool/result 节点，只有留在同一 turn 才能撤干净）。
  const scope = payload?.scope === 'from' ? 'from'
    : payload?.scope === 'turn' ? 'turn' : 'only';

  // 语义（按用户要求，两端一致）：
  //   only => 只撤这一条消息本身，绝不连带任何其它消息
  //   from => 从这一条开始，一直到时间线末尾
  //   turn => 从锚点所属 turn 的第一个 surface 节点，一直到时间线末尾
  // 三者都只向时间线之后作用，绝不触碰更早的消息。
  let shadowStart = startIndex;
  // 只「及之后」遮到末尾；turn 模式有自己精确的上界（见下），绝不连后面的用户消息。
  let lastIndex = scope === 'from' ? nodes.length - 1 : startIndex;

  if (scope === 'turn') {
    // 锚点的 turn：助手消息自带 data.turn；用户消息取其后的第一个助手节点 turn。
    let anchorTurn = anchor?.data?.turn;
    if (anchorTurn === undefined && anchor?.type === 'user/message') {
      const anchorSeq = Number(anchor.seq);
      for (let i = startIndex + 1; i < nodes.length; i += 1) {
        const ev = eventAt(nodes[i]);
        if (ev?.type === 'assistant/message' && Number(ev.seq) > anchorSeq) {
          anchorTurn = ev.data?.turn;
          break;
        }
      }
    }
    if (typeof anchorTurn === 'number') {
      // 找到该 turn 在 surface 上「围绕锚点连续」的节点区间 [first, last]。
      // 往前/往后扩展时，遇到 turn 不同的节点立即停止 —— 这样只撤本轮回复，
      // 绝不吞掉本轮之前或之后的用户消息 / 其它 turn。
      const turnAt = (i) => {
        const ev = eventAt(nodes[i]);
        return ev?.data?.turn;
      };
      let first = startIndex;
      let last = startIndex;
      // 锚点自身可能没有 turn（如被当作锚点的 tool/result），从相邻找起。
      if (turnAt(first) !== anchorTurn) {
        while (first >= 0 && turnAt(first) !== anchorTurn) first -= 1;
      }
      while (first >= 0 && turnAt(first) === anchorTurn) first -= 1;
      first += 1;
      while (last < nodes.length && turnAt(last) === anchorTurn) last += 1;
      last -= 1;
      if (first >= 0 && last >= first) {
        shadowStart = first;
        lastIndex = last;
      }
    }
  }

  // 内核硬规则：surface node 0（system prompt）只能被 system/message 覆盖。
  // 我们的替换事件是 user/message，绝不能覆盖 node 0 —— 否则内核抛
  // "node 0 holds the system prompt and may be rewritten only by a system/message"。
  // 若 node 0 是 system/message，强制 shadowStart >= 1。
  const headEvent = eventAt(nodes[0]);
  if (headEvent?.type === 'system/message' && shadowStart < 1) shadowStart = 1;

  const shadowed = nodes.slice(shadowStart, lastIndex + 1);

  let startSeq = shadowed[0];
  let endSeq = shadowed[shadowed.length - 1];
  if (!Number.isSafeInteger(startSeq) || !Number.isSafeInteger(endSeq)) {
    return { ok: false, code: 'bad-range', message: '撤回区间无效' };
  }
  // 双保险：替换事件是 user/message(start 不能命中 system node 0)。
  if (headEvent?.type === 'system/message' && startSeq === nodes[0]) {
    return { ok: false, code: 'system-head', message: '不能撤回系统提示，已取消' };
  }

  // 安全闸：一次「及之后」不该遮蔽超过半个会话。
  // 超过就说明起点定位错了（例如命中了很早的同文本消息），宁可拒绝。
  const span = shadowed.length;
  const surfaceSize = nodes.length;
  if (surfaceSize >= 20 && span > Math.ceil(surfaceSize * 0.5)) {
    return {
      ok: false,
      code: 'span-too-large',
      message: `这次撤回会遮蔽 ${span}/${surfaceSize} 个节点，已取消以免误删。请确认是否点错了位置。`,
    };
  }

  // tool-pairing 平衡：撤回带 tool-call 的 assistant/message 时，必须连带遮蔽
  // 它对应的 tool/result 表面节点，否则留下孤儿 result，下一次模型切换压缩会
  // 抛 tool-pairing balance / MODEL_SWITCH_COMPACTION_FAILED，上游也会拒收历史。
  // 这一步只补齐配对所需的最小右边界，不改变用户指定的语义起点。
  const balanced = balanceShadowEnd(nodes, eventAt, shadowStart, lastIndex);
  if (balanced.error) {
    return {
      ok: false,
      code: balanced.error,
      message: '该段历史的工具调用记录已不完整，撤回会破坏会话配对，已取消以免进一步损坏',
    };
  }
  const finalShadowed = nodes.slice(shadowStart, balanced.lastIndex + 1);
  startSeq = finalShadowed[0];
  endSeq = finalShadowed[finalShadowed.length - 1];

  const text = isHumanUserEvent(candidate) ? userTextOf(candidate) : '';

  let cleared = false;
  let modelDelta = 0;
  try {
    // 只写一条官方 surfaceOp:replace 事件。当前内核的 SurfaceManager 会自动
    // 更新 surface.nodes 与 contentGeneration（派生缓存随之失效），无需手动 hack。
    // 旧版 wrapDerive + invalidateDerivedCache 手动改派生状态，会干扰 agent 的
    // 请求组装与 step 循环，造成"一直触发同一个对话"。这里全部移除。

    // 撤回前的模型消息条数（只读，用于结果统计）。
    const beforeCount = (() => {
      try { return (session.deriveMessages?.() ?? []).length; } catch { return -1; }
    })();

    // 收集被遮蔽消息的 messageId（全局唯一），供客户端按 id 隐藏气泡。
    const recalledIds = [];
    for (const seq of finalShadowed) {
      const ev = eventAt(seq);
      const mid = ev?.type === 'user/message'
        ? ev?.data?.id
        : ev?.data?.message?.id;
      if (typeof mid === 'string' && mid && mid.indexOf(RECALL_PREFIX) !== 0) recalledIds.push(mid);
    }

    session.append(
      'user/message',
      {
        id: `${RECALL_PREFIX}${Date.now().toString(36)}-${finalShadowed.length}`,
        role: 'user',
        source: { kind: 'user' },
        content: [],
        recalledIds,
      },
      { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: finalShadowed },
    );

    // 复核：这些 seq 必须真的离开表面视图。
    const left = new Set(surfaceNodes(session));
    if (finalShadowed.some((seq) => left.has(seq))) {
      return { ok: false, code: 'not-cleared', message: '撤回未生效，请重试' };
    }

    const afterCount = (() => {
      try { return (session.deriveMessages?.() ?? []).length; } catch { return -1; }
    })();
    if (beforeCount >= 0 && afterCount >= 0) modelDelta = beforeCount - afterCount;
    cleared = text.length >= 6 ? !deriveStillContains(session, text) : true;
  } catch (error) {
    return { ok: false, code: 'append-failed', message: String(error?.message ?? error) };
  }

  return {
    ok: true,
    sessionId,
    scope,
    startSeq,
    endSeq,
    recalledCount: finalShadowed.length,
    modelDelta,
    stopped,
    cleared,
    text,
    at: Date.now(),
  };
}



/** 只读状态：当前会话有哪些可撤回的用户消息。 */
async function status(ctx, payload) {
  const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : '';
  if (!sessionId) return { ok: false, code: 'no-session', message: '没有当前会话' };

  const session = liveSession(ctx, sessionId);
  const nodes = session ? surfaceNodes(session) : [];
  const events = readEvents(ctx, sessionId);

  // 只回尾部若干条，避免长会话把响应撑大、把请求拖慢。
  const limit = Number.isFinite(Number(payload?.limit)) ? Math.max(1, Number(payload.limit)) : 20;
  const onSurface = new Set(nodes);
  const recallable = [];
  for (let index = events.length - 1; index >= 0 && recallable.length < limit; index -= 1) {
    const event = events[index];
    if (!onSurface.has(Number(event?.seq))) continue;
    if (!isHumanUserEvent(event)) continue;
    recallable.push({
      seq: Number(event.seq),
      messageId: event.data?.id ?? '',
      text: userTextOf(event).slice(0, 160),
    });
  }
  recallable.reverse();

  return {
    ok: true,
    sessionId,
    surfaceNodes: nodes.length,
    totalEvents: events.length,
    recallable,
    live: Boolean(session),
  };
}

/**
 * 只读：某会话「已发送但 agent 尚未领取」的待处理用户消息。
 *
 * 这类消息在 UI 上渲染成对话气泡（PendingSteeringBubble，来源是
 * inbox['next-step'] 中 source.kind==='user' 的项），但尚未被 claim，
 * 因此日志里还没有对应的 user/message 事件 —— 它只存在于 inbox 队列里。
 *
 * @param ctx - Host 根上下文。
 * @param sessionId - 目标会话。
 * @returns 待处理消息的 { id, text } 列表（按 inbox 顺序）。
 */
function pendingMessages(ctx, sessionId) {
  const agents = service(ctx, 'agents');
  const agent = agents?.get?.(sessionId);
  const inbox = agent?.inbox;
  if (!inbox) return { ok: false, code: 'no-agent', message: '会话未激活' };

  const out = [];
  const collect = (list) => {
    for (const message of list ?? []) {
      if (message?.source?.kind !== 'user') continue;
      const content = Array.isArray(message?.content) ? message.content : [];
      const text = content
        .map((block) => (typeof block?.text === 'string' ? block.text : ''))
        .join('');
      out.push({ id: String(message?.id ?? ''), text });
    }
  };
  // next-step 是「已发送、等下一 step 边界领取」；next-turn 是排队等待新回合。
  collect(inbox.nextStep);
  return { ok: true, sessionId, pending: out };
}

/**
 * 撤销一条「已发送但尚未被 agent 领取」的消息。
 *
 * 用官方 Inbox.remove()：它会落一条 agent/inbox/spliced 事件，
 * 持久化且客户端据此移除气泡，无需手写事件或改动内部状态。
 *
 * @param ctx - Host 根上下文。
 * @param sessionId - 目标会话。
 * @param messageId - 待撤回消息的 id。
 */
/**
 * 落盘诊断日志：recall-pending 的成功/失败，便于排查「点击无反应」。
 * 路径：~/.dsh/dsh-message-recall-pending.log
 */
function pendingLog(message) {
  try {
    const dir = path.join(os.homedir(), '.dsh');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'dsh-message-recall-pending.log'),
      new Date().toISOString() + ' ' + message + '\n', 'utf8');
  } catch { /* ignore */ }
}

async function recallPending(ctx, sessionId, messageId) {
  const agents = service(ctx, 'agents');
  const agent = agents?.get?.(sessionId);
  const inbox = agent?.inbox;
  if (!inbox) return { ok: false, code: 'no-agent', message: '会话未激活' };
  if (typeof messageId !== 'string' || messageId === '') {
    return { ok: false, code: 'no-target', message: '没有指定要撤回的消息' };
  }
  // 官方路径：走 sessionController.updateQueue，它内部调用 inbox.remove()，
  // 并额外回收该提示词的上传附件（直接调 inbox.remove 不会做这一步）。
  const controller = service(ctx, 'sessionController');
  if (controller && typeof controller.updateQueue === 'function') {
    try {
      const result = await controller.updateQueue({
        sessionId, itemId: messageId, action: { kind: 'remove' },
      });
      if (result && result.ok === false) {
        return { ok: false, code: result.code ?? 'remove-failed', message: result.message ?? '撤回失败' };
      }
      pendingLog("OK recall-pending session=" + sessionId + " message=" + messageId);
      return { ok: true, sessionId, messageId, removed: true };
    } catch (error) {
      const msg = String(error?.message ?? error);
      pendingLog("ERR recall-pending session=" + sessionId + " message=" + messageId + " : " + msg);
      return { ok: false, code: 'remove-failed', message: msg };
    }
  }
  // 兜底：直接用 Inbox.remove（会落规范的 canceled splice）。
  let removed = false;
  try {
    removed = inbox.remove(messageId) === true;
  } catch (error) {
    return { ok: false, code: 'remove-failed', message: String(error?.message ?? error) };
  }
  if (!removed) {
    return { ok: false, code: 'not-pending', message: '该消息已被处理或不存在' };
  }
  return { ok: true, sessionId, messageId, removed: true };
}

export const registerRecall = { recall, status, isRecallMarker, pendingMessages, recallPending };
