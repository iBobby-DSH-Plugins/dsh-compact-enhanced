window.__ModuleLoader__.load({
	id: "dsh-compact-enhanced",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		let react = require("react");
		let react_jsx_runtime = require("react/jsx-runtime");
		const REMOVE_COMMAND = "/compact-enhanced-remove";
		// src/queue-view.ts
		const ITEM_PREFIX = "dsh-compact-enhanced:";
		function compactItemId(commandId) {
			return ITEM_PREFIX + commandId;
		}
		/** Insert display-only entries at their position among the still-pending native messages. */
		function mergeQueue(native, pending, makeRow) {
			if (pending.length === 0) return native;
			const nativeIndices = new Map(native.map((message, index) => [message.id, index]));
			const result = [];
			let cursor = 0;
			for (const item of pending) {
				let before = cursor;
				for (const id of item.earlierMessageIds) before = Math.max(before, (nativeIndices.get(id) ?? -1) + 1);
				result.push(...native.slice(cursor, before), makeRow(item));
				cursor = before;
			}
			result.push(...native.slice(cursor));
			return result;
		}
		// src/client.tsx
		const DOCK = "conversation.input.dock";
		const CHAT_NODE = "conversation.chat.node";
		const EMPTY_PENDING = [];
		const EMPTY_INBOX = {
			"next-turn": [],
			"next-step": []
		};
		const css = `
[data-queue-dock] li:has([data-compact-queue-label]) > div:last-child > button:is(:first-child, :last-child),
[data-chat-flow-kind="manual-compaction"]:has([data-compact-queue-hidden]) {
  display: none;
}
`;
		/** Shadow one native slot entry, forwarding its locale and business props. */
		function wrapNative(slots, name, selector, wrap) {
			slots.inject(name, () => {
				let native;
				let remove;
				function update() {
					const entry = slots.entries(name).find((candidate) => (candidate.options.priority ?? 0) === 0 && ("id" in selector ? candidate.options.id === selector.id : candidate.options.key === selector.key));
					if (entry === native) return;
					remove?.();
					remove = void 0;
					native = entry;
					if (entry === void 0) return;
					remove = slots.register({
						name,
						...selector,
						priority: -10,
						order: entry.options.order,
						locale: entry.locale,
						inject: entry.inject
					}, wrap(entry.component));
				}
				const unsubscribe = slots.subscribe(name, update);
				update();
				return () => {
					unsubscribe();
					remove?.();
				};
			});
		}
		const name = "compact-enhanced-queue";
		const inject = [
			"slots",
			"remote",
			"remote.commands"
		];
		function apply(ctx) {
			ctx.effect(() => {
				const style = document.createElement("style");
				style.textContent = css;
				document.head.append(style);
				return () => style.remove();
			}, "queued compaction styles");
			wrapNative(ctx.slots, DOCK, { id: "queue" }, (Native) => function MixedQueue(props) {
				const inbox = props.useProjection("inbox") ?? EMPTY_INBOX;
				const pending = props.useProjection("compactEnhancedQueue") ?? EMPTY_PENDING;
				const compactions = (0, react.useMemo)(() => new Map(pending.map((item) => [compactItemId(item.commandId), item.commandId])), [pending]);
				const rows = (0, react.useMemo)(() => mergeQueue(inbox["next-turn"], pending, (item) => {
					const id = compactItemId(item.commandId);
					return {
						id,
						content: [{
							type: "text",
							text: id
						}],
						source: { kind: "compact-enhanced" }
					};
				}), [inbox, pending]);
				const merged = (0, react.useMemo)(() => ({
					...inbox,
					"next-turn": rows
				}), [inbox, rows]);
				async function updateQueue(itemId, action) {
					const commandId = compactions.get(itemId);
					if (commandId === void 0) return props.updateQueue(itemId, action);
					if (action.kind !== "remove") throw new Error("Queued compactions only support removal.");
					const response = await ctx.get("remote").commands.execute(props.sessionId, `${REMOVE_COMMAND} ${commandId}`, []);
					if (!response.ok || response.value?.result.kind !== "success") throw new Error("Could not remove the queued compaction.");
				}
				return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Native, {
					...props,
					useProjection: () => merged,
					updateQueue,
					renderFactorySlot: (key, owner) => key === "conversation.user.text" && typeof owner.text === "string" && compactions.has(owner.text) ? /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
						"data-compact-queue-label": "",
						children: "/compact"
					}) : props.renderFactorySlot(key, owner)
				});
			});
			wrapNative(ctx.slots, CHAT_NODE, { key: "manual-compaction" }, (Native) => function CompactHistory(props) {
				const text = props.node.data.command.outcome?.text;
				if (text === "Compaction queued after earlier messages. Later messages will wait." || text === "Compaction started in the background." || text === "Queued compaction removed.") return /* @__PURE__ */ (0, react_jsx_runtime.jsx)("span", {
					"data-compact-queue-hidden": "",
					hidden: true
				});
				return /* @__PURE__ */ (0, react_jsx_runtime.jsx)(Native, { ...props });
			});
		}
		exports.apply = apply;
		exports.inject = inject;
		exports.name = name;
		return module.exports;
	}
});

//# sourceMappingURL=client.js.map