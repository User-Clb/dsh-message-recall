// dsh-message-recall 客户端 v4 —— 适配新内核（v4 会话格式），高兼容。
//
// 设计原则：
//   1. 绝不覆盖 conversation.chat.node 渲染器（会干扰内核 key 仲裁）。
//   2. 绝不依据本地隐藏缓存 return null（缓存误判 = 吞消息）。
//   3. 按钮走新内核官方 list slot：
//        conversation.chat.user-actions      (owner: {messageId}) 每条用户消息
//        conversation.chat.assistant-actions (owner: {messageId}) 每条助手回复
//      steering 消息与 pending 气泡用 DOM 层补按钮。
//   4. 撤回后的 UI 移除：不改整个事件窗口（保留 turn/start 等生命周期事件），
//      只按 rewind 标记把被遮蔽的事件从窗口里过滤掉；重进会话时同样过滤。
//   5. pending 气泡（已发送未处理）点击调官方 /recall-pending -> updateQueue(remove)。
window.__DSH_RECALL_LOADED__ = Date.now();
window.__ModuleLoader__.load({
  id: "dsh-message-recall",
  factory: (require) => {
    const React = require("react");
    const h = React.createElement;
    let createPortal = null;
    try { createPortal = require("react-dom").createPortal; } catch { /* ignore */ }

    const NAME = "dsh-message-recall";
    const ROUTE = "/dsh-message-recall";
    const PENDING_BTN_ATTR = "data-dsh-recall-pending";
    const STEERING_BTN_ATTR = "data-dsh-recall-steering";
    const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    const TEXT = {
      zh: {
        recall: "撤回", only: "仅撤回这条消息", from: "撤回这条及之后的所有消息",
        fromWarn: "撤回这条及之后的所有消息（不可恢复）", turn: "撤回整个回复轮次（不可恢复）",
        busy: "撤回中…", failed: "撤回失败", ok: "已撤回",
      },
      en: {
        recall: "Recall", only: "Recall only this message", from: "Recall this and all later messages",
        fromWarn: "Recall this and all later messages (cannot be undone)", turn: "Recall the whole reply turn (cannot be undone)",
        busy: "Recalling…", failed: "Recall failed", ok: "Recalled",
      },
    };
    function dict() {
      try { return String(document.documentElement?.lang ?? "zh").toLowerCase().startsWith("en") ? TEXT.en : TEXT.zh; }
      catch { return TEXT.zh; }
    }

    /* ---------- 传输 ---------- */
    function routeUrl(action) { return new URL(`${ROUTE}/${action}`, window.location.origin).toString(); }
    async function callApi(action, payload, timeoutMs = 90000) {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(routeUrl(action), {
          method: "POST", credentials: "same-origin", cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload ?? {}), signal: controller.signal,
        });
        const text = await response.text();
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch { throw new Error(`HTTP ${response.status}`); }
        if (!data || typeof data !== "object") throw new Error(`HTTP ${response.status}`);
        return data;
      } catch (error) {
        if (error?.name === "AbortError") throw new Error("撤回超时");
        const message = String(error?.message ?? error);
        if (/failed to fetch|networkerror|load failed/i.test(message)) throw new Error("连不上撤回接口，请确认 DSH 仍在运行");
        throw error;
      } finally { window.clearTimeout(timer); }
    }

    /* ---------- 图标 / 样式 ---------- */
    const RECALL_SVG =
      '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">'
      + '<path d="M6.2 3.4 2.2 6.9l4 3.5V8.1h2.9c2.2 0 3.7 1.1 4.7 2.9-.3-3.1-2.2-5.3-4.7-5.3H6.2V3.4Z"'
      + ' stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"/></svg>';
    const ICON_BTN = {
      display: "inline-flex", alignItems: "center", justifyContent: "center",
      width: "24px", height: "24px", padding: "0", border: "0", borderRadius: "6px",
      background: "transparent", color: "inherit", opacity: 0.72, cursor: "pointer", lineHeight: 1,
    };
    const MENU_STYLE = {
      position: "fixed", minWidth: "205px", opacity: 1, zIndex: 2147483000,
      padding: "4px", borderRadius: "8px", border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.24))",
      background: "var(--dsw-alias-bg-elevated, #1f1f1f)", boxShadow: "0 6px 20px rgba(0,0,0,.3)",
      display: "flex", flexDirection: "column", gap: "2px",
    };
    const ITEM_STYLE = {
      display: "block", width: "100%", padding: "7px 10px", border: "0", borderRadius: "6px",
      background: "transparent", color: "inherit", textAlign: "left", fontSize: "12px",
      whiteSpace: "nowrap", cursor: "pointer",
    };

    /* ---------- 事件窗口过滤：按 rewind 标记隐藏被遮蔽事件 ---------- */
    const isRewindMarker = (ev) => {
      if (!ev || ev.type !== "user/message") return false;
      const id = ev?.data?.id;
      if (typeof id !== "string" || id.indexOf("rewind-") !== 0) return false;
      const op = ev?.surfaceOp;
      return !!op && typeof op === "object" && op.op === "replace";
    };
    const addRange = (set, a, b) => {
      a = Number(a); b = Number(b);
      if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || b < a) return;
      const cap = Math.min(b, a + 50000);
      for (let s = a; s <= cap; s += 1) set.add(s);
    };
    // 计算窗口内应隐藏的 seq 集合。
    // sourceEventSeqs 可能是数字，也可能是 [start,end] 区间（v4 会话格式的压缩表示）。
    const computeHidden = (entries) => {
      const hidden = new Set();
      const expandRanges = []; // 每个多节点撤回（整轮/及之后）的范围
      const events = [];
      for (const e of entries) { const ev = e?.event; if (ev) events.push(ev); }
      for (const ev of events) {
        if (!isRewindMarker(ev)) continue;
        const op = ev.surfaceOp;
        const a = Number(op.startSeq), b = Number(op.endSeq);
        addRange(hidden, a, b);
        const raw = ev.sourceEventSeqs;
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (typeof item === 'number') hidden.add(item);
            else if (Array.isArray(item) && item.length === 2) addRange(hidden, item[0], item[1]);
          }
        }
        const scope = ev?.data?.scope;
        if (scope === "from" || scope === "turn" || (scope === undefined && b > a)) {
          expandRanges.push([a, b]);
        }
      }
      if (hidden.size === 0 || expandRanges.length === 0) return hidden;
      // 多节点撤回（整轮/及之后）：把覆盖到的 turn 的生命周期事件也隐藏，
      // 但只隐藏非 surface 事件 —— 没被点名的用户消息保留。
      const SURFACE = new Set(["system/message", "developer/message", "user/message", "assistant/message", "tool/result"]);
      const turns = [];
      let open = null;
      for (const ev of events) {
        if (ev.type === "turn/start") open = { start: Number(ev.seq), end: Infinity };
        else if (ev.type === "turn/end" && open) { open.end = Number(ev.seq); turns.push(open); open = null; }
      }
      if (open) turns.push(open);
      for (const t of turns) {
        let overlaps = false;
        for (const [ra, rb] of expandRanges) {
          if (ra <= t.end && rb >= t.start) { overlaps = true; break; }
        }
        if (!overlaps) continue;
        for (const ev of events) {
          const s2 = Number(ev.seq);
          if (s2 >= t.start && s2 <= t.end && !SURFACE.has(ev.type)) hidden.add(s2);
        }
      }
      return hidden;
    };

    /* ---------- 撤回按钮（React 组件，挂到官方 slot） ---------- */
    function RecallAction(props) {
      const { sessionId, messageId, seq, onRecall, onReload, labels, assistantMode } = props;
      const t = labels ?? dict();
      const [busy, setBusy] = React.useState(false);
      const [menu, setMenu] = React.useState(false);
      const [menuPos, setMenuPos] = React.useState({ left: 0, top: 0 });
      const [notice, setNotice] = React.useState("");
      const wrapRef = React.useRef(null);
      const btnRef = React.useRef(null);

      React.useEffect(() => {
        if (!menu) return undefined;
        const close = (e) => {
          if (wrapRef.current && wrapRef.current.contains(e.target)) return;
          if (e.target?.closest?.("[data-dsh-recall-menu]")) return;
          setMenu(false);
        };
        document.addEventListener("mousedown", close, true);
        return () => document.removeEventListener("mousedown", close, true);
      }, [menu]);

      React.useLayoutEffect(() => {
        if (!menu || !btnRef.current) return;
        const rect = btnRef.current.getBoundingClientRect();
        setMenuPos({ left: Math.max(8, rect.right - 205), top: Math.max(8, rect.top - 96) });
      }, [menu]);

      const run = React.useCallback(async (scope) => {
        if (busy) return;
        setMenu(false); setBusy(true); setNotice("");
        try {
          let finalSeq = seq;
          if ((finalSeq === undefined || finalSeq === null) && messageId) {
            const surf = await callApi("surface", { sessionId }, 30000).catch(() => null);
            const found = surf?.ok && Array.isArray(surf.events)
              ? surf.events.find((e) => {
                  const id = e?.data?.id ?? e?.data?.message?.id ?? e?.id;
                  return String(id ?? "") === String(messageId);
                }) : null;
            if (found && Number.isFinite(Number(found.seq))) finalSeq = Number(found.seq);
          }
          const payload = { sessionId, scope };
          if (messageId) payload.messageId = messageId;
          if (Number.isFinite(Number(finalSeq))) payload.seq = Number(finalSeq);
          const result = await onRecall(payload);
          if (!result?.ok) throw new Error(result?.message ?? t.failed);
          // 撤回成功后，事件窗口里会出现 rewind 标记（Host 已 append）；
          // 过滤由 onReload 触发（同时订阅了 eventSource 变化，双保险）。
          try { await onReload?.(sessionId); } catch { /* ignore */ }
          setNotice(t.ok);
        } catch (error) {
          setNotice(String(error?.message ?? error));
        } finally { setBusy(false); }
      }, [busy, messageId, onRecall, onReload, seq, sessionId, t.failed, t.ok]);

      const item = (scope, label) => h("button", {
        type: "button", role: "menuitem", "data-dsh-recall-scope": scope, key: scope, style: ITEM_STYLE,
        onClick: (e) => { e.preventDefault(); e.stopPropagation(); void run(scope); },
        onMouseEnter: (e) => { e.currentTarget.style.background = "rgba(127,127,127,.16)"; },
        onMouseLeave: (e) => { e.currentTarget.style.background = "transparent"; },
      }, label);

      const menuEl = menu ? h("div", {
        role: "menu", "data-dsh-recall-menu": "",
        style: { ...MENU_STYLE, left: menuPos.left, top: menuPos.top },
      },
        assistantMode ? item("turn", t.turn) : item("only", t.only),
        assistantMode ? null : item("from", t.fromWarn)) : null;

      return h("span", { ref: wrapRef, style: { position: "relative", display: "inline-flex", alignItems: "center" } },
        h("button", {
          ref: btnRef, type: "button", title: busy ? t.busy : t.recall, "aria-label": busy ? t.busy : t.recall,
          "data-dsh-recall-button": "", disabled: busy,
          style: { ...ICON_BTN, opacity: busy ? 0.45 : ICON_BTN.opacity },
          onClick: (e) => { e.preventDefault(); e.stopPropagation(); if (!busy) setMenu((o) => !o); },
          onMouseEnter: (e) => { if (!busy) e.currentTarget.style.opacity = "1"; },
          onMouseLeave: (e) => { if (!busy) e.currentTarget.style.opacity = "0.72"; },
          dangerouslySetInnerHTML: { __html: RECALL_SVG },
        }),
        menuEl && createPortal ? createPortal(menuEl, document.body) : menuEl,
        notice ? h("span", { style: { fontSize: "11px", marginLeft: "4px", opacity: 0.75 } }, notice) : null,
      );
    }

    function apply(ctx) {
      const debug = (window.__DSH_RECALL_DEBUG__ = window.__DSH_RECALL_DEBUG__ || { registered: [], errors: [] });
      try { ctx.locale?.register?.("message-recall", TEXT); } catch (e) { debug.errors.push("locale:" + String(e)); }

      const recall = async (payload) => callApi("recall", payload);

      /* ---- 会话事件窗口过滤 ---- */
      const filters = new Map(); // sessionId -> { src, unsubscribe, scheduled }
      const getBinding = (sessionId) => {
        try { return ctx?.get?.("sessions", false)?.binding?.(sessionId); } catch { return undefined; }
      };
      const runFilter = (sessionId) => {
        const st = filters.get(sessionId);
        if (!st) return;
        const snap = st.src?.getSnapshot?.();
        if (!snap || !Array.isArray(snap.entries)) return;
        const entries = snap.entries;
        const hidden = computeHidden(entries);
        if (hidden.size === 0) return;
        let removed = 0;
        const kept = [];
        for (const e of entries) {
          const seq = Number(e?.event?.seq);
          if (Number.isFinite(seq) && hidden.has(seq)) { removed += 1; continue; }
          kept.push(e);
        }
        if (removed === 0) return;
        try { st.src.replace(kept, snap.hasMore === true); } catch (e) { debug.errors.push("filter-replace:" + String(e)); }
      };
      const scheduleFilter = (sessionId) => {
        const st = filters.get(sessionId);
        if (!st || st.scheduled) return;
        st.scheduled = true;
        window.setTimeout(() => {
          st.scheduled = false;
          try { runFilter(sessionId); } catch (e) { debug.errors.push("filter:" + String(e)); }
        }, 0);
      };
      const ensureFilter = (sessionId) => {
        if (!sessionId || filters.has(sessionId)) return;
        const binding = getBinding(sessionId);
        const src = binding?.eventSource;
        if (!src || typeof src.subscribe !== "function") return;
        const st = { src, unsubscribe: null, scheduled: false };
        filters.set(sessionId, st);
        try { st.unsubscribe = src.subscribe(() => scheduleFilter(sessionId)); } catch { /* ignore */ }
        scheduleFilter(sessionId);
        debug.registered.push("filter:" + String(sessionId).slice(0, 16));
      };
      // 撤回成功后：等 Host 的 rewind 标记经事件流到达，再过滤。
      const refreshFilter = async (sessionId) => {
        if (!sessionId) return false;
        ensureFilter(sessionId);
        for (const delay of [50, 200, 600, 1200]) {
          window.setTimeout(() => { try { runFilter(sessionId); } catch { /* ignore */ } }, delay);
        }
        return true;
      };

      /* 1) 官方 list slots —— 不覆盖 conversation.chat.node */
      const recallActionEntry = (props, assistantMode) => {
        const messageId = props?.messageId;
        if (!messageId) return null;
        const sessionId = props.sessionId;
        if (sessionId) noteSession(sessionId);
        if (sessionId) { try { ensureFilter(sessionId); } catch { /* ignore */ } }
        return h(RecallAction, {
          sessionId, messageId,
          onRecall: recall, onReload: refreshFilter,
          labels: dict(), assistantMode: !!assistantMode,
        });
      };

      ctx.slots.inject("conversation.chat.user-actions", () =>
        ctx.slots.register(
          { name: "conversation.chat.user-actions", id: "dsh-message-recall-user",
            order: 20, locale: "message-recall", inject: (sessionId) => ({ sessionId }) },
          (props) => recallActionEntry(props, false),
        ));
      debug.registered.push("user-actions");

      ctx.slots.inject("conversation.chat.assistant-actions", () =>
        ctx.slots.register(
          { name: "conversation.chat.assistant-actions", id: "dsh-message-recall-assistant",
            order: 20, locale: "message-recall", inject: (sessionId) => ({ sessionId }) },
          (props) => recallActionEntry(props, true),
        ));
      debug.registered.push("assistant-actions");

      /* 2) DOM 层：pending 气泡 + steering 行 */
      const pendingState = new Map(); // sessionId -> pending[]
      const loadAllPending = async () => {
        const data = await callApi("pending-all", {}, 30000).catch(() => null);
        if (!data?.ok || !Array.isArray(data.groups)) return [];
        for (const group of data.groups) {
          if (!group?.sessionId) continue;
          pendingState.set(group.sessionId, Array.isArray(group.pending) ? group.pending : []);
        }
        return data.groups;
      };
      const recallPendingMessage = async (sessionId, messageId, button) => {
        if (!sessionId || !messageId) return;
        if (button) { button.disabled = true; button.style.opacity = "0.45"; }
        try {
          const result = await callApi("recall-pending", { sessionId, messageId }, 30000);
          if (!result?.ok) throw new Error(result?.message ?? dict().failed);
          try {
            for (const bubble of Array.from(document.querySelectorAll("div[data-pending-steering]"))) {
              const btn = bubble.querySelector("[" + PENDING_BTN_ATTR + "]");
              if (btn && btn.getAttribute("data-message-id") === messageId) { bubble.style.display = "none"; break; }
            }
          } catch { /* ignore */ }
          await loadAllPending();
          scheduleSync();
        } catch (error) {
          if (button) { button.disabled = false; button.style.opacity = "0.72"; }
          console.warn("[dsh-message-recall] 撤回待处理消息失败:", error);
          await loadAllPending().catch(() => {});
          scheduleSync();
        }
      };
      const buildDomButton = (attr, sessionId, messageId, onClick) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.setAttribute(attr, "");
        btn.setAttribute("data-message-id", messageId);
        btn.setAttribute("aria-label", dict().recall);
        btn.title = dict().recall;
        btn.style.cssText = "display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:inherit;opacity:0.72;cursor:pointer;line-height:1;margin-left:4px";
        btn.innerHTML = RECALL_SVG;
        btn.addEventListener("click", (event) => {
          event.preventDefault(); event.stopPropagation();
          onClick(btn);
        });
        return btn;
      };
      const bubbleTextOf = (bubble) => {
        try {
          const clone = bubble.cloneNode(true);
          const row = clone.lastElementChild;
          if (row && row.tagName === "DIV" && row.querySelector("button") !== null) row.remove();
          return (clone.textContent || "").replace(/\s+/g, " ").trim();
        } catch { return ""; }
      };
      const syncPendingButtons = () => {
        const bubbles = Array.from(document.querySelectorAll("div[data-pending-steering]"));
        if (bubbles.length === 0) return;
        const remaining = [];
        for (const [sid, list] of pendingState) for (const item of list) remaining.push({ sid, item });
        if (remaining.length === 0) { void loadAllPending().then(() => scheduleSync()); return; }
        const ordered = [];
        for (const bubble of bubbles) {
          const text = bubbleTextOf(bubble);
          let idx = -1;
          if (text) {
            idx = remaining.findIndex((r) => r.item.text && text.includes(r.item.text.slice(0, 40)));
            if (idx < 0) idx = remaining.findIndex((r) => r.item.text && r.item.text.includes(text.slice(0, 40)));
          }
          if (idx >= 0) ordered.push(remaining.splice(idx, 1)[0]);
          else ordered.push(undefined);
        }
        if (ordered.every((o) => o === undefined) && remaining.length >= bubbles.length) {
          bubbles.forEach((_, i) => { ordered[i] = remaining[i]; });
        }
        bubbles.forEach((bubble, index) => {
          const entry = ordered[index];
          if (!entry || !entry.item?.id) return;
          const existing = bubble.querySelector("[" + PENDING_BTN_ATTR + "]");
          if (existing) {
            if (existing.getAttribute("data-message-id") === entry.item.id) return;
            existing.remove();
          }
          const actionRow = bubble.lastElementChild;
          if (!actionRow || actionRow.tagName !== "DIV") return;
          actionRow.appendChild(buildDomButton(PENDING_BTN_ATTR, entry.sid, entry.item.id,
            (btn) => { void recallPendingMessage(entry.sid, entry.item.id, btn); }));
        });
      };
      // steering 行（已被当前回合领取的用户消息）：用官方 slot 拿不到，
      // 在 DOM 层给它的动作行补一个撤回按钮；messageId 从 flow key 里取。
      const syncSteeringButtons = () => {
        const rows = Array.from(document.querySelectorAll('[data-chat-flow-kind="steering"]'));
        for (const row of rows) {
          const key = row.getAttribute("data-chat-flow-key") || row.getAttribute("data-chat-node-key") || "";
          const m = key.match(UUID_RE);
          if (!m) continue;
          const messageId = m[0];
          if (row.querySelector("[" + STEERING_BTN_ATTR + "]")) continue;
          const sessionId = currentSessionId || (pendingState.size === 1 ? [...pendingState.keys()][0] : undefined);
          if (!sessionId) continue;
          const actionRow = row.querySelector("div[data-actions-row]") || (() => {
            const btns = row.querySelectorAll("button");
            for (const b of btns) { if (b.closest("[data-dsh-recall-slot]") || b.hasAttribute("data-dsh-recall-button")) continue; const p = b.parentElement; if (p) return p; }
            return null;
          })();
          if (!actionRow) continue;
          actionRow.appendChild(buildDomButton(STEERING_BTN_ATTR, sessionId, messageId,
            (btn) => { void recallSteeringMessage(sessionId, messageId, btn); }));
        }
      };
      const recallSteeringMessage = async (sessionId, messageId, button) => {
        if (!sessionId || !messageId) return;
        if (button) { button.disabled = true; button.style.opacity = "0.45"; }
        try {
          const result = await callApi("recall", { sessionId, messageId, scope: "only" }, 30000);
          if (!result?.ok) throw new Error(result?.message ?? dict().failed);
          try { await refreshFilter(sessionId); } catch { /* ignore */ }
        } catch (error) {
          if (button) { button.disabled = false; button.style.opacity = "0.72"; }
          console.warn("[dsh-message-recall] 撤回 steering 消息失败:", error);
        }
      };
      let currentSessionId = undefined;
      const noteSession = (sid) => { if (sid) currentSessionId = sid; };

      let syncScheduled = false;
      function scheduleSync() {
        if (syncScheduled) return;
        syncScheduled = true;
        window.setTimeout(() => {
          syncScheduled = false;
          try { syncPendingButtons(); } catch (e) { debug.errors.push("pending-sync:" + String(e)); }
          try { syncSteeringButtons(); } catch (e) { debug.errors.push("steering-sync:" + String(e)); }
        }, 60);
      }
      ctx.effect(() => {
        let observer = null;
        const start = () => {
          if (!document.body) return false;
          try {
            observer = new MutationObserver(() => scheduleSync());
            observer.observe(document.body, { childList: true, subtree: true });
          } catch (e) { debug.errors.push("observer:" + String(e)); }
          void loadAllPending().then(() => scheduleSync());
          return true;
        };
        let timer = 0;
        if (!start()) timer = window.setInterval(() => { if (start()) window.clearInterval(timer); }, 300);
        else timer = window.setInterval(() => scheduleSync(), 1500);
        return () => { try { observer?.disconnect(); } catch {} window.clearInterval(timer); };
      }, "dsh-message-recall: dom buttons");
      debug.registered.push("dom-buttons");
    }

    return { name: NAME, inject: ["slots", "locale"], apply, __test: { dict } };
  },
});
