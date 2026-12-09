import {
	type App,
	Component,
	MarkdownRenderer,
	MarkdownView,
	type MarkdownPostProcessorContext,
} from "obsidian";
import { clearHighlightsInElement, highlightAnchorInElement } from "./anchor";
import { authorColorIndex, authorInitials, formatDisplayTime } from "./format";
import { normalizeVaultPath } from "./paths";
import type { CommentStore } from "./store";
import type { CommentThread, VaultCommentsSettings } from "./types";

export interface ReadingViewCallbacks {
	getSettings: () => VaultCommentsSettings;
	getAuthorName: () => string;
	onOpenThread: (notePath: string, threadId: string) => void;
	onAddCommentFromReading: (notePath: string, selectedText?: string) => void;
	onOpenSidebar: () => void;
}

interface PanelState {
	expanded: boolean;
	showResolved: boolean;
	replyingThreadId: string | null;
}

/**
 * Manages Reading Mode comment rendering on both Desktop and Mobile:
 * 1. Inline `<mark class="vc-highlight">` anchor highlights via MarkdownPostProcessor + live refresh.
 * 2. A sleek, collapsible Reading Mode comments panel injected at the top of `.markdown-preview-sizer`
 *    so comments (both anchored and note-level) are immediately readable and replyable in Reading View.
 */
export class ReadingViewController {
	private app: App;
	private store: CommentStore;
	private callbacks: ReadingViewCallbacks;
	private panelStateByNote = new Map<string, PanelState>();
	private renderComponents = new Map<HTMLElement, Component>();
	private refreshTimers = new Map<string, number>();

	constructor(app: App, store: CommentStore, callbacks: ReadingViewCallbacks) {
		this.app = app;
		this.store = store;
		this.callbacks = callbacks;
	}

	private getPanelState(notePath: string, openCount: number): PanelState {
		const existing = this.panelStateByNote.get(notePath);
		if (existing) return existing;
		const settings = this.callbacks.getSettings();
		const created: PanelState = {
			expanded: openCount > 0,
			showResolved: settings.showResolvedByDefault,
			replyingThreadId: null,
		};
		this.panelStateByNote.set(notePath, created);
		return created;
	}

	/**
	 * Invoked by `plugin.registerMarkdownPostProcessor` for every rendered markdown section in Reading Mode.
	 */
	async postProcessSection(el: HTMLElement, ctx: MarkdownPostProcessorContext): Promise<void> {
		const settings = this.callbacks.getSettings();
		if (!settings.showInReadingMode) {
			return;
		}
		const notePath = normalizeVaultPath(ctx.sourcePath);
		if (!notePath || this.store.isCommentFile(notePath)) {
			return;
		}

		// Schedule a lightweight debounced refresh of the Reading Mode top panel for this note
		this.schedulePanelRefresh(notePath);

		if (!settings.highlightAnchors) {
			return;
		}

		const threads = await this.store.getThreadsForNote(notePath);
		if (threads.length === 0) {
			return;
		}

		const openCount = threads.filter((t) => t.status === "open").length;
		const state = this.getPanelState(notePath, openCount);
		const visibleThreads = threads.filter(
			(t) => t.anchor && (t.status === "open" || state.showResolved)
		);

		for (const thread of visibleThreads) {
			highlightAnchorInElement(el, thread, (threadId) => {
				this.callbacks.onOpenThread(notePath, threadId);
			});
		}
	}

	schedulePanelRefresh(notePath: string): void {
		const normalized = normalizeVaultPath(notePath);
		if (!normalized) return;
		const existing = this.refreshTimers.get(normalized);
		if (existing !== undefined) {
			window.clearTimeout(existing);
		}
		const timer = window.setTimeout(() => {
			this.refreshTimers.delete(normalized);
			void this.refreshViewsForNote(normalized, false);
		}, 40);
		this.refreshTimers.set(normalized, timer);
	}

	/**
	 * Refreshes all open MarkdownViews (or only those showing `targetNotePath`).
	 * When `reapplyHighlights` is true (e.g. after a comment is added/edited/resolved or synced from a bot),
	 * clears and re-applies inline anchor highlights in the live Reading Mode DOM without reloading the note.
	 */
	async refreshViewsForNote(targetNotePath?: string, reapplyHighlights = true): Promise<void> {
		const normalizedTarget = targetNotePath ? normalizeVaultPath(targetNotePath) : null;
		const views: MarkdownView[] = [];

		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) {
				const file = leaf.view.file;
				if (!file) return;
				const notePath = normalizeVaultPath(file.path);
				if (!normalizedTarget || notePath === normalizedTarget) {
					views.push(leaf.view);
				}
			}
		});

		for (const view of views) {
			await this.renderView(view, reapplyHighlights);
		}
	}

	private getPreviewSizer(view: MarkdownView): HTMLElement | null {
		return view.containerEl.querySelector<HTMLElement>(
			".markdown-preview-view .markdown-preview-sizer"
		);
	}

	private async renderView(view: MarkdownView, reapplyHighlights: boolean): Promise<void> {
		const file = view.file;
		if (!file) return;

		const notePath = normalizeVaultPath(file.path);
		const sizer = this.getPreviewSizer(view);
		if (!sizer) return;

		const settings = this.callbacks.getSettings();
		if (!settings.showInReadingMode || this.store.isCommentFile(notePath)) {
			this.removePanelFromSizer(sizer);
			clearHighlightsInElement(sizer);
			return;
		}

		const threads = await this.store.getThreadsForNote(notePath);
		const openThreads = threads.filter((t) => t.status === "open");
		const resolvedThreads = threads.filter((t) => t.status === "resolved");
		const state = this.getPanelState(notePath, openThreads.length);

		if (reapplyHighlights) {
			clearHighlightsInElement(sizer);
			if (settings.highlightAnchors && threads.length > 0) {
				const toHighlight = threads.filter(
					(t) => t.anchor && (t.status === "open" || state.showResolved)
				);
				for (const thread of toHighlight) {
					highlightAnchorInElement(sizer, thread, (threadId) => {
						this.callbacks.onOpenThread(notePath, threadId);
					});
				}
			}
		}

		if (threads.length === 0 && !settings.alwaysShowReadingBar) {
			this.removePanelFromSizer(sizer);
			return;
		}

		await this.mountOrUpdatePanel(sizer, notePath, threads, openThreads.length, resolvedThreads.length, state);
	}

	private removePanelFromSizer(sizer: HTMLElement): void {
		const existing = sizer.querySelector<HTMLElement>(":scope > .vc-reading-panel");
		if (existing) {
			const comp = this.renderComponents.get(existing);
			if (comp) {
				comp.unload();
				this.renderComponents.delete(existing);
			}
			existing.remove();
		}
	}

	private async mountOrUpdatePanel(
		sizer: HTMLElement,
		notePath: string,
		threads: CommentThread[],
		openCount: number,
		resolvedCount: number,
		state: PanelState
	): Promise<void> {
		let panel = sizer.querySelector<HTMLElement>(":scope > .vc-reading-panel");
		if (!panel) {
			panel = document.createElement("section");
			panel.className = "vc-reading-panel";
			panel.setAttribute("aria-label", "Note comments");

			// Place nicely below frontmatter/inline title header if present
			const anchorNode =
				sizer.querySelector(":scope > .mod-header") ??
				sizer.querySelector(":scope > .frontmatter-container") ??
				sizer.querySelector(":scope > .metadata-container");
			if (anchorNode && anchorNode.nextSibling) {
				sizer.insertBefore(panel, anchorNode.nextSibling);
			} else if (anchorNode) {
				sizer.appendChild(panel);
			} else {
				sizer.prepend(panel);
			}
		}

		// Clean previous MarkdownRenderer component
		const prevComp = this.renderComponents.get(panel);
		if (prevComp) {
			prevComp.unload();
		}
		const comp = new Component();
		comp.load();
		this.renderComponents.set(panel, comp);

		panel.empty();

		// Summary bar
		const bar = panel.createDiv({ cls: "vc-reading-bar" });

		const toggleBtn = bar.createEl("button", {
			cls: "vc-reading-toggle",
			attr: {
				type: "button",
				"aria-expanded": state.expanded ? "true" : "false",
			},
		});
		toggleBtn.createSpan({
			cls: "vc-chevron",
			text: state.expanded ? "▾" : "▸",
		});

		const summaryParts: string[] = [];
		if (openCount > 0) summaryParts.push(`${openCount} open`);
		if (resolvedCount > 0) summaryParts.push(`${resolvedCount} resolved`);
		const summaryLabel =
			summaryParts.length > 0 ? `Comments (${summaryParts.join(" · ")})` : "Comments (0)";
		toggleBtn.createSpan({ text: summaryLabel, cls: "vc-reading-summary" });

		toggleBtn.addEventListener("click", () => {
			state.expanded = !state.expanded;
			void this.refreshViewsForNote(notePath, false);
		});

		const barActions = bar.createDiv({ cls: "vc-reading-actions" });

		if (resolvedCount > 0) {
			const resToggle = barActions.createEl("button", {
				text: state.showResolved ? "Hide resolved" : `Show resolved (${resolvedCount})`,
				cls: "vc-btn-xs",
				attr: { type: "button" },
			});
			resToggle.addEventListener("click", () => {
				state.showResolved = !state.showResolved;
				void this.refreshViewsForNote(notePath, true);
			});
		}

		const addBtn = barActions.createEl("button", {
			text: "+ Comment",
			cls: "vc-btn-xs mod-cta",
			attr: {
				type: "button",
				title: "Add a comment (uses selected text if any)",
			},
		});
		// Capture current selection on mousedown/pointerdown before button focus clears it
		let pendingSelection = "";
		addBtn.addEventListener("pointerdown", () => {
			const sel = window.getSelection()?.toString().trim() ?? "";
			pendingSelection = sel;
		});
		addBtn.addEventListener("click", () => {
			const sel = pendingSelection || window.getSelection()?.toString().trim() || "";
			pendingSelection = "";
			this.callbacks.onAddCommentFromReading(notePath, sel || undefined);
		});

		if (threads.length > 0) {
			const rawBtn = barActions.createEl("button", {
				text: "File",
				cls: "vc-btn-xs",
				attr: { type: "button", title: "Open plain-text .comments.md file" },
			});
			rawBtn.addEventListener("click", () => {
				void this.store.openRawCommentFile(notePath);
			});
		}

		if (!state.expanded) {
			return;
		}

		const visibleThreads = threads.filter(
			(t) => t.status === "open" || state.showResolved
		);

		const listEl = panel.createDiv({ cls: "vc-reading-thread-list" });
		if (visibleThreads.length === 0) {
			listEl.createDiv({
				text:
					resolvedCount > 0
						? "All comment threads are resolved."
						: "No comments on this note yet.",
				cls: "vc-empty-state",
			});
			return;
		}

		for (const thread of visibleThreads) {
			await this.renderThreadCard(listEl, sizer, notePath, thread, state, comp);
		}
	}

	private async renderThreadCard(
		container: HTMLElement,
		sizer: HTMLElement,
		notePath: string,
		thread: CommentThread,
		state: PanelState,
		comp: Component
	): Promise<void> {
		const card = container.createDiv({
			cls: `vc-thread-card vc-thread-${thread.status}`,
		});
		card.dataset.vcThreadId = thread.id;

		// Top row: anchor quote (or Note comment label) + status + actions
		const topRow = card.createDiv({ cls: "vc-thread-card-header" });
		const left = topRow.createDiv({ cls: "vc-thread-card-title" });
		left.createSpan({
			text: thread.status === "resolved" ? "Resolved" : "Open",
			cls: `vc-status-pill vc-status-${thread.status}`,
		});

		if (thread.anchor) {
			const anchorBtn = left.createEl("button", {
				cls: "vc-anchor-chip",
				text: `“${thread.anchor.length > 72 ? thread.anchor.slice(0, 72) + "…" : thread.anchor}”`,
				attr: { type: "button", title: "Jump to highlighted text in note" },
			});
			anchorBtn.addEventListener("click", () => {
				this.scrollToHighlight(sizer, thread.id);
			});
		} else {
			left.createSpan({ text: "Note comment", cls: "vc-note-level-label" });
		}

		const actions = topRow.createDiv({ cls: "vc-btn-group" });
		const replyToggle = actions.createEl("button", {
			text: "Reply",
			cls: "vc-btn-xs",
			attr: { type: "button" },
		});
		replyToggle.addEventListener("click", () => {
			state.replyingThreadId = state.replyingThreadId === thread.id ? null : thread.id;
			void this.refreshViewsForNote(notePath, false);
		});

		const statusBtn = actions.createEl("button", {
			text: thread.status === "resolved" ? "Reopen" : "Resolve",
			cls: "vc-btn-xs",
			attr: { type: "button" },
		});
		statusBtn.addEventListener("click", () => {
			const nextStatus = thread.status === "resolved" ? "open" : "resolved";
			void this.store.setThreadStatus(
				notePath,
				thread.id,
				nextStatus,
				this.callbacks.getAuthorName()
			);
		});

		const detailBtn = actions.createEl("button", {
			text: "···",
			cls: "vc-btn-xs",
			attr: { type: "button", title: "Open thread details" },
		});
		detailBtn.addEventListener("click", () => {
			this.callbacks.onOpenThread(notePath, thread.id);
		});

		// Messages
		const msgWrap = card.createDiv({ cls: "vc-messages-list" });
		for (const msg of thread.messages) {
			const msgEl = msgWrap.createDiv({ cls: "vc-message" });
			const msgHead = msgEl.createDiv({ cls: "vc-message-header" });

			const authorEl = msgHead.createDiv({ cls: "vc-author-inline" });
			authorEl.createSpan({
				cls: `vc-avatar vc-avatar-c${authorColorIndex(msg.author)}`,
				text: authorInitials(msg.author),
			});
			authorEl.createSpan({ text: msg.author, cls: "vc-author-name" });

			msgHead.createSpan({
				text: msg.timestamp ? formatDisplayTime(msg.timestamp) : "",
				cls: "vc-timestamp",
				attr: { title: msg.timestamp || "" },
			});

			const bodyEl = msgEl.createDiv({ cls: "vc-message-body markdown-rendered" });
			await MarkdownRenderer.render(
				this.app,
				msg.body || "_(empty)_",
				bodyEl,
				notePath,
				comp
			);
		}

		// Inline reply box (when toggled open)
		if (state.replyingThreadId === thread.id) {
			const replyBox = card.createDiv({ cls: "vc-reply-box" });
			const input = replyBox.createEl("textarea", {
				cls: "vc-textarea vc-reply-textarea",
				attr: {
					rows: "2",
					placeholder: `Reply as ${this.callbacks.getAuthorName()}...`,
				},
			});

			const submit = async () => {
				const text = input.value.trim();
				if (!text) return;
				sendBtn.disabled = true;
				await this.store.addReply(
					notePath,
					thread.id,
					this.callbacks.getAuthorName(),
					text
				);
				state.replyingThreadId = null;
			};

			input.addEventListener("keydown", (evt) => {
				if ((evt.metaKey || evt.ctrlKey) && evt.key === "Enter") {
					evt.preventDefault();
					void submit();
				}
			});

			const row = replyBox.createDiv({ cls: "vc-btn-group vc-reply-actions" });
			const cancelBtn = row.createEl("button", {
				text: "Cancel",
				cls: "vc-btn-xs",
				attr: { type: "button" },
			});
			cancelBtn.addEventListener("click", () => {
				state.replyingThreadId = null;
				void this.refreshViewsForNote(notePath, false);
			});

			const sendBtn = row.createEl("button", {
				text: "Send reply",
				cls: "vc-btn-xs mod-cta",
				attr: { type: "button" },
			});
			sendBtn.addEventListener("click", () => {
				void submit();
			});

			window.setTimeout(() => input.focus(), 10);
		}
	}

	scrollToHighlight(sizer: HTMLElement, threadId: string): boolean {
		const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(threadId) : threadId;
		const mark = sizer.querySelector<HTMLElement>(`mark.vc-highlight[data-vc-thread-id="${escaped}"]`);
		if (!mark) return false;
		mark.scrollIntoView({ behavior: "smooth", block: "center" });
		mark.classList.add("vc-highlight-pulse");
		window.setTimeout(() => mark.classList.remove("vc-highlight-pulse"), 1400);
		return true;
	}

	/**
	 * Removes all Reading Mode panels and highlights across all open MarkdownViews (called on plugin unload).
	 */
	cleanup(): void {
		for (const timer of this.refreshTimers.values()) {
			window.clearTimeout(timer);
		}
		this.refreshTimers.clear();

		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) {
				const sizer = this.getPreviewSizer(leaf.view);
				if (sizer) {
					this.removePanelFromSizer(sizer);
					clearHighlightsInElement(sizer);
				}
			}
		});

		for (const comp of this.renderComponents.values()) {
			comp.unload();
		}
		this.renderComponents.clear();
	}
}
