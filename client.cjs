// dsh-message-recall 客户端 v3 —— 适配新内核，高兼容。
//
// 设计原则（避免此前所有回归）：
//   1. 绝不覆盖 conversation.chat.node 渲染器（会干扰内核 key 仲裁，
//      导致 user 消息落入 fallback「未知 surface 事件：user」）。
//   2. 绝不依据本地隐藏缓存 return null（缓存误判 = 吞掉所有消息）。
//   3. 用新内核官方 list slot：
//      - conversation.chat.user-actions  (owner: {messageId}) —— 每条用户消息
//      - conversation.chat.assistant-actions (owner: {messageId}) —— 每条助手回复
//   4. 撤回成功后从 Host 拉干净 surface 推给 eventSource.replace()，
//      被撤回消息自然从 UI 消失，且不碰任何 agent 运行态。
//   5. pending 气泡（已发送未处理，div[data-pending-steering]）用 DOM 层挂按钮，
//      点击调官方 /recall-pending -> sessionController.updateQueue(remove)。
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

    /* ---------- 官方 slot 条目：每个用户消息 / 助手回复一个撤回按钮 ---------- */
    function recallActionEntry(props) {
      const { messageId } = props ?? {};
      if (!messageId) return null;
      return h(RecallAction, {
        sessionId: props.sessionId, messageId,
        onRecall: props.onRecall, onReload: props.onReload,
        labels: dict(), assistantMode: !!props.assistantMode,
      });
    }

    function apply(ctx) {
      const debug = (window.__DSH_RECALL_DEBUG__ = window.__DSH_RECALL_DEBUG__ || { registered: [], errors: [] });
      try { ctx.locale?.register?.("message-recall", TEXT); } catch (e) { debug.errors.push("locale:" + String(e)); }

      const recall = async (payload) => callApi("recall", payload);

      // 撤回成功后：把 Host 当前干净 surface 推给该会话的官方 eventSource。
      // 被撤回消息不在 surface.nodes 里 -> UI 立即精确移除，且只作用该会话。
      const reloadSurface = async (sessionId) => {
        if (!sessionId) return false;
        const data = await callApi("surface", { sessionId }, 30000).catch(() => null);
        if (!data?.ok || !Array.isArray(data.events)) return false;
        const entries = data.events.map((event) => ({ event }));
        try {
          const source = ctx?.get?.("sessions", false)?.binding?.(sessionId)?.eventSource;
          if (source && typeof source.replace === "function") {
            source.replace(entries, false);
            return true;
          }
        } catch (e) { debug.errors.push("reload-surface:" + String(e)); }
        return false;
      };

      /* 1) 官方 list slots —— 不覆盖 conversation.chat.node！ */
      ctx.slots.inject("conversation.chat.user-actions", () =>
        ctx.slots.register(
          { name: "conversation.chat.user-actions", id: "dsh-message-recall-user",
            order: 20, locale: "message-recall", inject: (sessionId) => ({ sessionId }) },
          (props) => recallActionEntry({ ...props, onRecall: recall, onReload: reloadSurface }),
        ));
      debug.registered.push("user-actions");

      ctx.slots.inject("conversation.chat.assistant-actions", () =>
        ctx.slots.register(
          { name: "conversation.chat.assistant-actions", id: "dsh-message-recall-assistant",
            order: 20, locale: "message-recall", inject: (sessionId) => ({ sessionId }) },
          (props) => recallActionEntry({ ...props, onRecall: recall, onReload: reloadSurface, assistantMode: true }),
        ));
      debug.registered.push("assistant-actions");

      /* 2) pending 气泡（已发送、尚未被 agent 领取）—— DOM 层挂按钮 */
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
          // 即时隐藏气泡；内核 inbox 投影更新后也会移除它。
          try {
            for (const bubble of Array.from(document.querySelectorAll("div[data-pending-steering]"))) {
              const btn = bubble.querySelector("[" + PENDING_BTN_ATTR + "]");
              if (btn && btn.getAttribute("data-message-id") === messageId) { bubble.style.display = "none"; break; }
            }
          } catch { /* ignore */ }
          await loadAllPending();
          schedulePendingSync();
        } catch (error) {
          if (button) { button.disabled = false; button.style.opacity = "0.72"; }
          console.warn("[dsh-message-recall] 撤回待处理消息失败:", error);
        }
      };
      const buildPendingButton = (sessionId, messageId) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.setAttribute(PENDING_BTN_ATTR, "");
        btn.setAttribute("data-message-id", messageId);
        btn.setAttribute("aria-label", dict().recall);
        btn.title = dict().recall;
        btn.style.cssText = "display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:inherit;opacity:0.72;cursor:pointer;line-height:1;margin-left:4px";
        btn.innerHTML = RECALL_SVG;
        btn.addEventListener("click", (event) => {
          event.preventDefault(); event.stopPropagation();
          void recallPendingMessage(sessionId, messageId, btn);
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
        if (remaining.length === 0) { void loadAllPending().then(() => schedulePendingSync()); return; }
        // 消耗式文本匹配（跨会话精确，不会重复命中）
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
        // 文本都为空或数量恰好相等时按顺序兜底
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
          actionRow.appendChild(buildPendingButton(entry.sid, entry.item.id));
        });
      };
      let pendingSyncScheduled = false;
      function schedulePendingSync() {
        if (pendingSyncScheduled) return;
        pendingSyncScheduled = true;
        window.setTimeout(() => {
          pendingSyncScheduled = false;
          try { syncPendingButtons(); } catch (e) { debug.errors.push("pending-sync:" + String(e)); }
        }, 60);
      }
      ctx.effect(() => {
        let observer = null;
        const start = () => {
          if (!document.body) return false;
          try {
            observer = new MutationObserver(() => schedulePendingSync());
            observer.observe(document.body, { childList: true, subtree: true });
          } catch (e) { debug.errors.push("observer:" + String(e)); }
          void loadAllPending().then(() => schedulePendingSync());
          return true;
        };
        let timer = 0;
        if (!start()) timer = window.setInterval(() => { if (start()) window.clearInterval(timer); }, 300);
        else timer = window.setInterval(() => schedulePendingSync(), 1500);
        return () => { try { observer?.disconnect(); } catch {} window.clearInterval(timer); };
      }, "dsh-message-recall: pending bubbles");
      debug.registered.push("pending-dom");
    }

    return { name: NAME, inject: ["slots", "locale"], apply, __test: { dict } };
  },
});
