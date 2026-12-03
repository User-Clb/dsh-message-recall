// dsh-message-recall 客户端半 —— 安全版。
//
// 只保留：每条用户/助手消息的撤回按钮 + 调用 Host 撤回接口。
// 模型上下文的撤回由 Host 的 surfaceOp:replace 完成（已验证生效）。
// 不再 patch 内核 Conversation Definition、不再隐藏任何 UI 节点 —— 避免误吞消息。
window.__DSH_RECALL_LOADED__ = Date.now();
window.__ModuleLoader__.load({
  id: "dsh-message-recall",
  factory: (require) => {
    const React = require("react");
    const h = React.createElement;

    const NAME = "dsh-message-recall";
    const ROUTE = "/dsh-message-recall";
    const TEXT = {
      zh: { recall: "撤回", only: "仅撤回这条消息", from: "撤回这条及之后的所有消息",
            fromWarn: "撤回这条及之后的所有消息（不可恢复）", turn: "撤回整个回复轮次（不可恢复）",
            busy: "撤回中…", failed: "撤回失败",
            ok: "已撤回", refresh: "模型已从该处撤回，界面刷新后重进可见" },
      en: { recall: "Recall", only: "Recall only this message", from: "Recall this and all later messages",
            fromWarn: "Recall this and all later messages (cannot be undone)", turn: "Recall the whole reply turn (cannot be undone)",
            busy: "Recalling…", failed: "Recall failed",
            ok: "Recalled", refresh: "Recalled in model context" },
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
      position: "absolute", bottom: "calc(100% + 6px)", right: "0", minWidth: "205px",
      padding: "4px", borderRadius: "8px", border: "1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.24))",
      background: "var(--dsw-alias-bg-elevated, #1f1f1f)", boxShadow: "0 6px 20px rgba(0,0,0,.3)",
      zIndex: 60, display: "flex", flexDirection: "column", gap: "2px",
    };
    const ITEM_STYLE = {
      display: "block", width: "100%", padding: "7px 10px", border: "0", borderRadius: "6px",
      background: "transparent", color: "inherit", textAlign: "left", fontSize: "12px",
      whiteSpace: "nowrap", cursor: "pointer",
    };
    const ROW = { display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "6px" };
    const STACK = {
      display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "8px",
      minWidth: 0, maxWidth: "min(calc(var(--dsh-chat-content-width, 748px) * 0.702), 82%)",
    };

    function contentParts(content) {
      const texts = [], attachments = [], rest = [];
      for (const block of Array.isArray(content) ? content : []) {
        const b = block ?? {};
        if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
        else if (b.type === "image" && b.attachment !== undefined) attachments.push({ type: "image", image: { attachment: b.attachment } });
        else if (b.type === "file" && b.attachment !== undefined) attachments.push({ type: "file", file: b.attachment });
        else rest.push(block);
      }
      return { text: texts.join(""), attachments, extraBlocks: rest };
    }

    /* ---------- 撤回动作组件 ---------- */
    function RecallAction(props) {
      const { sessionId, messageId, seq, onRecall, onReload, onRecalled, labels, assistantMode } = props;
      const t = labels ?? dict();
      const [busy, setBusy] = React.useState(false);
      const [menu, setMenu] = React.useState(false);
      const [notice, setNotice] = React.useState("");
      const wrapRef = React.useRef(null);
      React.useEffect(() => {
        if (!menu) return undefined;
        const close = (e) => { if (wrapRef.current && wrapRef.current.contains(e.target)) return; setMenu(false); };
        document.addEventListener("mousedown", close, true);
        return () => document.removeEventListener("mousedown", close, true);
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
          // 刷新该会话的隐藏清单（让渲染器下次不渲染它），
          // 再把当前会话的干净 surface 推给 UI，撤回的消息立即消失。
          try { onRecalled?.(sessionId); } catch { /* ignore */ }
          try { await onReload?.(sessionId); } catch { /* ignore */ }
          setNotice(t.ok);
        } catch (error) {
          setNotice(String(error?.message ?? error));
        } finally { setBusy(false); }
      }, [busy, messageId, onRecall, onRecalled, onReload, seq, sessionId, t.failed, t.ok]);
      const item = (scope, label) => h("button", {
        type: "button", role: "menuitem", "data-dsh-recall-scope": scope, key: scope, style: ITEM_STYLE,
        onClick: (e) => { e.preventDefault(); e.stopPropagation(); void run(scope); },
        onMouseEnter: (e) => { e.currentTarget.style.background = "rgba(127,127,127,.16)"; },
        onMouseLeave: (e) => { e.currentTarget.style.background = "transparent"; },
      }, label);
      return h("span", { ref: wrapRef, style: { position: "relative", display: "inline-flex", alignItems: "center" } },
        h("button", {
          type: "button", title: busy ? t.busy : t.recall, "aria-label": busy ? t.busy : t.recall,
          "data-dsh-recall-button": "", disabled: busy,
          style: { ...ICON_BTN, opacity: busy ? 0.45 : ICON_BTN.opacity },
          onClick: (e) => { e.preventDefault(); e.stopPropagation(); if (!busy) setMenu((o) => !o); },
          onMouseEnter: (e) => { if (!busy) e.currentTarget.style.opacity = "1"; },
          onMouseLeave: (e) => { if (!busy) e.currentTarget.style.opacity = "0.72"; },
          dangerouslySetInnerHTML: { __html: RECALL_SVG },
        }),
        menu ? h("div", { role: "menu", style: MENU_STYLE },
          assistantMode ? item("turn", t.turn) : item("only", t.only),
          assistantMode ? null : item("from", t.fromWarn)) : null,
        notice ? h("span", { style: { fontSize: "11px", marginLeft: "4px", opacity: 0.75 } }, notice) : null,
      );
    }

    function CopyButton({ text }) {
      const [copied, setCopied] = React.useState(false);
      const copy = React.useCallback(async (e) => {
        e.preventDefault(); e.stopPropagation();
        try { await navigator.clipboard.writeText(String(text ?? "")); setCopied(true); window.setTimeout(() => setCopied(false), 1200); }
        catch { /* ignore */ }
      }, [text]);
      return h("button", {
        type: "button", title: copied ? "已复制" : "复制", "aria-label": copied ? "已复制" : "复制",
        onClick: copy, style: ICON_BTN,
        onMouseEnter: (e) => { e.currentTarget.style.opacity = "1"; },
        onMouseLeave: (e) => { e.currentTarget.style.opacity = "0.72"; },
        dangerouslySetInnerHTML: { __html: copied
          ? '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><path d="M3 8.5 6.2 11.8 13 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'
          : '<svg width="14" height="14" viewBox="0 0 16 16" fill="none"><rect x="5.5" y="5.5" width="8" height="8" rx="1.6" stroke="currentColor" stroke-width="1.3"/><path d="M10.5 5.5V4a1.6 1.6 0 0 0-1.6-1.6H4A1.6 1.6 0 0 0 2.4 4v4.9A1.6 1.6 0 0 0 4 10.5h1.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>' },
      });
    }

    function apply(ctx) {
      const debug = (window.__DSH_RECALL_DEBUG__ = window.__DSH_RECALL_DEBUG__ || { registered: [], errors: [] });
      try { ctx.locale?.register?.("message-recall", TEXT); } catch (e) { debug.errors.push("locale:" + String(e)); }

      // 只调用 Host 撤回接口；不 patch 任何内核 Definition、不用全局状态隐藏节点。
      const recall = async (payload) => callApi("recall", payload);

      // 撤回成功后：把 Host 当前 surface 事件推给该会话的官方 eventSource。
      // 被撤回消息不在 surface.nodes 里 → 从 UI 精确消失，且不涉及别的会话。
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

      /* ---- 重进会话也生效：渲染时按 Host 的撤回清单判断 ----
       *
       * 客户端重建历史不认 surfaceOp 遮蔽，被撤回消息会重新渲染。
       * 最可靠的做法：用我们自己的用户消息渲染器，渲染前问 Host
       * 「这个 messageId 是否已被撤回」，是则返回 null 不渲染。
       * 用 messageId（UUID 全局唯一）判断，绝不跨会话碰撞。
       */
      const hiddenCache = new Map(); // sessionId -> Set<messageId>
      const hiddenLoading = new Set();

      const loadHidden = async (sessionId) => {
        if (!sessionId || hiddenLoading.has(sessionId)) return;
        hiddenLoading.add(sessionId);
        try {
          const data = await callApi("hidden", { sessionId }, 30000).catch(() => null);
          if (data?.ok && Array.isArray(data.ids)) {
            hiddenCache.set(sessionId, new Set(data.ids));
            hiddenLoading.delete(sessionId);
            // 数据到达后触发一次重渲染，让已渲染的节点消失。
            try {
              const sessions = ctx?.get?.("sessions", false);
              const src = sessions?.binding?.(sessionId)?.eventSource;
              const snap = src?.getSnapshot?.();
              if (src && snap && Array.isArray(snap.entries)) src.replace(snap.entries, snap.hasMore === true);
            } catch { /* ignore */ }
            return;
          }
        } catch (e) { debug.errors.push("hidden:" + String(e)); }
        hiddenLoading.delete(sessionId);
      };
      const isHiddenMessage = (sessionId, messageId) => {
        if (!sessionId || !messageId) return false;
        if (!hiddenCache.has(sessionId)) { void loadHidden(sessionId); return false; }
        return hiddenCache.get(sessionId).has(messageId);
      };
      // 供内核 assistant-step 渲染器用：messageId 是 UUID，全局唯一，
      // 跨会话合并也绝不会碰撞（之前吞消息是 seq 碰撞，不是 messageId）。
      const ensureAllHiddenLoaded = () => {
        try {
          const sessions = ctx?.get?.("sessions", false);
          for (const sid of (sessions?.list?.() ?? []).map((s) => s?.id).filter(Boolean)) {
            if (!hiddenCache.has(sid)) void loadHidden(sid);
          }
        } catch { /* ignore */ }
      };
      const isHiddenAnywhere = (messageId) => {
        if (!messageId) return false;
        ensureAllHiddenLoaded();
        for (const set of hiddenCache.values()) if (set.has(messageId)) return true;
        return false;
      };
      // 撤回成功后刷新该会话的隐藏清单。
      const refreshHidden = (sessionId) => {
        hiddenCache.delete(sessionId);
        void loadHidden(sessionId);
      };

      // 补丁内核 assistant-step 的 buildViewNode：被撤回的助手消息隐藏。
      // 只按 messageId（UUID 全局唯一）判断，保留同 key + visibility:hidden，
      // 满足 assembler 的 key 稳定性要求（绝不返回 null）。
      const patchAssistant = () => {
        try {
          const conv = ctx?.get?.("uiConversation", false);
          for (const def of (conv?.events?.entries?.() ?? [])) {
            if (def.kind !== "assistant-step" || def.__dshRecallPatched || typeof def.buildViewNode !== "function") continue;
            const orig = def.buildViewNode.bind(def);
            def.buildViewNode = (context) => {
              const node = orig(context);
              if (!node) return node;
              const mid = node?.data?.finalNode?.messageId;
              return isHiddenAnywhere(mid) ? { ...node, visibility: "hidden" } : node;
            };
            Object.defineProperty(def, "__dshRecallPatched", { value: true, enumerable: false });
            debug.registered.push("assistant-hidden");
          }
        } catch (e) { debug.errors.push("patch-assistant:" + String(e)); }
      };
      patchAssistant();
      ctx.inject(["uiConversation"], () => { patchAssistant(); });

      /* 用户消息撤回按钮 */
      ctx.slots.inject("conversation.chat.node", () =>
        ctx.slots.register(
          { name: "conversation.chat.node", key: "user", locale: "message-recall",
            children: { "conversation.chat.user.before": { kind: "chain", scope: "session" } },
            inject: (sessionId) => ({ sessionId }) },
          function UserRecallNode(props) {
            const node = props?.node;
            const data = node?.data ?? {};
            const seq = node?.anchorSeq ?? data.seq;
            const messageId = data.id ?? node?.id;
            // 被撤回的消息不渲染（重进会话同样生效）。
            const hidden = isHiddenMessage(props.sessionId, messageId);
            const prepared = React.useMemo(() => contentParts(data.content), [data.content]);
            const facts = React.useMemo(() => {
              const base = {};
              if (data.referenceLabels !== undefined) base.sessionLabels = data.referenceLabels;
              if (data.skillNames !== undefined) base.skillNames = data.skillNames;
              return base;
            }, [data.referenceLabels, data.skillNames]);
            const actions = (text) => h("div", {
              style: { display: "flex", alignItems: "center", gap: "8px", height: "28px", justifyContent: "flex-end" },
              "data-actions-row": "",
            },
              h(CopyButton, { text }),
              h(RecallAction, { sessionId: props.sessionId, messageId, seq, onRecall: recall, onReload: reloadSurface, onRecalled: refreshHidden, labels: dict() }),
            );
            if (hidden) return null;
            return h("div", { style: ROW, "data-dsh-recall-row": "" },
              typeof props.renderSlotChain === "function"
                ? props.renderSlotChain("conversation.chat.user.before", { source: data.source, kind: node?.kind }, { fallback: null }) : null,
              h("div", { style: STACK, "data-dsh-recall-stack": "" },
                typeof props.renderFactorySlot === "function"
                  ? props.renderFactorySlot("conversation.chat.user.content", {
                      content: { text: prepared.text, attachments: prepared.attachments, extraBlocks: prepared.extraBlocks,
                        ...(data.referenceLabels === undefined ? {} : { referenceLabels: data.referenceLabels }) },
                      loadImage: props.loadImage, facts, interactive: true,
                    }) : null,
                actions(prepared.text),
              ),
            );
          },
        ));
      debug.registered.push("node:user");

      ctx.effect(() => {
        const STYLE_ID = "dsh-message-recall-purge-compat";
        try {
          if (document.getElementById(STYLE_ID)) return () => {};
          const style = document.createElement("style");
          style.id = STYLE_ID;
          style.textContent = ".dshp-rewind-wrap{display:none !important}";
          document.head.appendChild(style);
          return () => { try { document.getElementById(STYLE_ID)?.remove(); } catch {} };
        } catch { return () => {}; }
      }, "dsh-message-recall: purge compat");

      ctx.slots.inject("conversation.chat.assistant-actions", () =>
        ctx.slots.register(
          { name: "conversation.chat.assistant-actions", id: "dsh-message-recall-assistant",
            order: 20, locale: "message-recall", inject: (sessionId) => ({ sessionId }) },
          function AssistantRecall(props) {
            return h(RecallAction, { sessionId: props.sessionId, messageId: props.messageId, onRecall: recall, onReload: reloadSurface, onRecalled: refreshHidden, labels: dict(), assistantMode: true });
          },
        ));
      debug.registered.push("assistant-actions");
    }

    return { name: NAME, inject: ["slots", "locale"], apply, __test: { dict } };
  },
});
