import {
	type App,
	Component,
	MarkdownRenderer,
	MarkdownView,
	Notice,
	type MarkdownPostProcessorContext,
} from "obsidian";
import {
	clearHighlightsInElement,
	highlightAnchorInElement,
	sortThreadsByDocumentOrder,
} from "./anchor";
import { authorColorIndex, authorInitials, formatDisplayTime } from "./format";
import { normalizeVaultPath } from "./paths";
import type { CommentStore } from "./store";
import type { CommentThread, VaultCommentsSettings } from "./types";

export interface PreviewSelectionContext {
	anchor: string;
	contextBefore?: string;
	contextAfter?: string;
}

export interface ReadingViewCallbacks {
	getSettings: () => VaultCommentsSettings;
	getAuthorName: () => string;
	onOpenThread: (notePath: string, threadId: string) => void;
	onAddCommentFromReading: (notePath: string, selection?: PreviewSelectionContext) => void;
	onOpenSidebar: () => void;
	onJumpToAnchor: (notePath: string, thread: CommentThread) => void;
}

interface PanelState {
	expanded: boolean;
	userToggledExpanded: boolean;
	showResolved: boolean;
	userToggledResolved: boolean;
	replyingThreadId: string | null;
	shouldFocusReply: boolean;
	activeNavThreadId: string | null;
}

function isInsidePluginUiOrEmbed(el: HTMLElement): boolean {
	return Boolean(
		el.hasAttribute("data-vc-comment-render") ||
			el.closest(
				".vc-reading-panel, .vc-sidebar, .vc-modal, [data-vc-comment-render], .markdown-embed, .embedded-backlinks"
			)
	);
}

function computePanelRenderKey(
	notePath: string,
	threads: CommentThread[],
	state: PanelState,
	authorName: string
): string {
	const threadSig = threads
		.map(
			(t) =>
				`${t.id}:${t.status}:${t.anchor ?? ""}:${t.messages.length}:${t.messages
					.map((m) => `${m.author}|${m.timestamp}|${m.body.length}`)
					.join(",")}`
		)
		.join(";");
	return `${notePath}|exp:${state.expanded ? 1 : 0}|res:${state.showResolved ? 1 : 0}|rep:${state.replyingThreadId ?? ""}|nav:${state.activeNavThreadId ?? ""}|auth:${authorName}|${threadSig}`;
}

/**
 * Extracts selected text and surrounding context only if the DOM selection lies inside
 * the given note's preview content (and not inside the comments panel or another pane).
 */
export function extractPreviewSelectionContext(view: MarkdownView): PreviewSelectionContext | null {
	const sel = window.getSelection();
	if (!sel || sel.rangeCount === 0) return null;
	const rawText = sel.toString().trim();
	if (!rawText) return null;

	const previewEl = view.containerEl.querySelector<HTMLElement>(".markdown-preview-view");
	if (!previewEl) return null;

	const anchorNode = sel.anchorNode;
	const focusNode = sel.focusNode;
	if (!anchorNode || !previewEl.contains(anchorNode)) return null;
	if (focusNode && !previewEl.contains(focusNode)) return null;

	const anchorEl =
		anchorNode.nodeType === Node.ELEMENT_NODE
			? (anchorNode as Element)
			: anchorNode.parentElement;
	if (anchorEl?.closest(".vc-reading-panel")) return null;

	const anchor = rawText.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
	if (!anchor) return null;

	let contextBefore: string | undefined;
	let contextAfter: string | undefined;
	try {
		const range = sel.getRangeAt(0);
		const blockEl =
			(range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
				? (range.commonAncestorContainer as Element)
				: range.commonAncestorContainer.parentElement
			)?.closest("p, li, blockquote, td, th, h1, h2, h3, h4, h5, h6, div") ?? previewEl;

		const beforeRange = document.createRange();
		beforeRange.setStart(blockEl, 0);
		beforeRange.setEnd(range.startContainer, range.startOffset);
		const beforeText = beforeRange.toString().replace(/\s+/g, " ").trim();
		if (beforeText) {
			contextBefore = beforeText.slice(-32).trim() || undefined;
		}

		const afterRange = document.createRange();
		afterRange.setStart(range.endContainer, range.endOffset);
		afterRange.setEnd(blockEl, blockEl.childNodes.length);
		const afterText = afterRange.toString().replace(/\s+/g, " ").trim();
		if (afterText) {
			contextAfter = afterText.slice(0, 32).trim() || undefined;
		}
	} catch {
		// DOM range boundary errors are non-fatal; anchor alone is still usable
	}

	return { anchor, contextBefore, contextAfter };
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
	private replyDrafts = new Map<string, string>();
	private renderComponents = new Map<HTMLElement, Component>();
	private refreshTimers = new Map<string, number>();
	private viewRenderSeq = new WeakMap<MarkdownView, number>();

	constructor(app: App, store: CommentStore, callbacks: ReadingViewCallbacks) {
		this.app = app;
		this.store = store;
		this.callbacks = callbacks;
	}

	private getPanelState(notePath: string, openCount: number): PanelState {
		const settings = this.callbacks.getSettings();
		const defaultExpanded = settings.expandReadingPanelByDefault && openCount > 0;
		const existing = this.panelStateByNote.get(notePath);
		if (existing) {
			if (!existing.userToggledExpanded) {
				existing.expanded = defaultExpanded;
			}
			if (!existing.userToggledResolved) {
				existing.showResolved = settings.showResolvedByDefault;
			}
			return existing;
		}
		const created: PanelState = {
			expanded: defaultExpanded,
			userToggledExpanded: false,
			showResolved: settings.showResolvedByDefault,
			userToggledResolved: false,
			replyingThreadId: null,
			shouldFocusReply: false,
			activeNavThreadId: null,
		};
		this.panelStateByNote.set(notePath, created);
		return created;
	}

	/**
	 * Steps to the next (+1) or previous (-1) anchored comment in document order for `view`.
	 */
	async stepComment(view: MarkdownView, direction: 1 | -1): Promise<void> {
		const file = view.file;
		if (!file) return;
		const notePath = normalizeVaultPath(file.path);
		const threads = await this.store.getThreadsForNote(notePath);
		const openCount = threads.filter((t) => t.status === "open").length;
		const state = this.getPanelState(notePath, openCount);

		const visible = sortThreadsByDocumentOrder(
			threads.filter((t) => t.anchor?.trim() && (t.status === "open" || state.showResolved)),
			view.data
		);
		if (visible.length === 0) {
			new Notice("No anchored comments to navigate in this note.");
			return;
		}

		const currentIdx = state.activeNavThreadId
			? visible.findIndex((t) => t.id === state.activeNavThreadId)
			: -1;
		let nextIdx: number;
		if (currentIdx === -1) {
			nextIdx = direction > 0 ? 0 : visible.length - 1;
		} else {
			nextIdx = (currentIdx + direction + visible.length) % visible.length;
		}

		const target = visible[nextIdx];
		state.activeNavThreadId = target.id;
		this.callbacks.onJumpToAnchor(notePath, target);
		if (this.isInPreviewMode(view)) {
			void this.refreshViewsForNote(notePath, false, false);
		}
	}

	setActiveNavThread(notePath: string, threadId: string): void {
		const normalized = normalizeVaultPath(notePath);
		const existing = this.panelStateByNote.get(normalized);
		if (existing && existing.activeNavThreadId !== threadId) {
			existing.activeNavThreadId = threadId;
			void this.refreshViewsForNote(normalized, false, false);
		}
	}

	/**
	 * Invoked by `plugin.registerMarkdownPostProcessor` for every rendered markdown section in Reading Mode.
	 */
	async postProcessSection(el: HTMLElement, ctx: MarkdownPostProcessorContext): Promise<void> {
		// Never process markdown rendered inside our own comment panels, sidebar, modals, or note embeds
		if (isInsidePluginUiOrEmbed(el)) {
			return;
		}

		const settings = this.callbacks.getSettings();
		if (!settings.showInReadingMode) {
			return;
		}
		const notePath = normalizeVaultPath(ctx.sourcePath);
		if (!notePath || this.store.isCommentFile(notePath)) {
			return;
		}

		// Ensure the Reading Mode panel is mounted (a no-op if already mounted and up-to-date)
		this.schedulePanelRefresh(notePath);

		if (!settings.highlightAnchors) {
			return;
		}

		const threads = await this.store.getThreadsForNote(notePath);
		if (threads.length === 0) {
			return;
		}

		// Re-check after async read in case element is now inside plugin UI or detached
		if (isInsidePluginUiOrEmbed(el)) {
			return;
		}

		const openCount = threads.filter((t) => t.status === "open").length;
		const state = this.getPanelState(notePath, openCount);
		const visibleThreads = threads.filter(
			(t) => t.anchor && (t.status === "open" || state.showResolved)
		);

		for (const thread of visibleThreads) {
			highlightAnchorInElement(
				el,
				thread,
				(threadId) => {
					this.callbacks.onOpenThread(notePath, threadId);
				},
				{ requireContextMatch: true }
			);
		}
	}

	schedulePanelRefresh(notePath: string, reapplyHighlights = false): void {
		const normalized = normalizeVaultPath(notePath);
		if (!normalized) return;
		const existing = this.refreshTimers.get(normalized);
		if (existing !== undefined) {
			window.clearTimeout(existing);
		}
		const timer = window.setTimeout(() => {
			this.refreshTimers.delete(normalized);
			void this.refreshViewsForNote(normalized, reapplyHighlights);
		}, 40);
		this.refreshTimers.set(normalized, timer);
	}

	/**
	 * Refreshes all open MarkdownViews (or only those showing `targetNotePath`).
	 * When `reapplyHighlights` is true (e.g. after a comment is added/edited/resolved or synced from a bot),
	 * clears and re-applies inline anchor highlights in the live Reading Mode DOM without reloading the note.
	 */
	async refreshViewsForNote(
		targetNotePath?: string,
		reapplyHighlights = true,
		forcePanelRender = false
	): Promise<void> {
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

		await Promise.all(
			views.map((view) => this.renderView(view, reapplyHighlights, forcePanelRender))
		);
	}

	private getPreviewSizer(view: MarkdownView): HTMLElement | null {
		return view.containerEl.querySelector<HTMLElement>(
			".markdown-preview-view .markdown-preview-sizer"
		);
	}

	private isInPreviewMode(view: MarkdownView): boolean {
		return typeof view.getMode === "function" ? view.getMode() === "preview" : false;
	}

	private async renderView(
		view: MarkdownView,
		reapplyHighlights: boolean,
		forcePanelRender: boolean
	): Promise<void> {
		const file = view.file;
		if (!file) return;

		const notePath = normalizeVaultPath(file.path);
		const sizer = this.getPreviewSizer(view);
		if (!sizer) return;

		const seq = (this.viewRenderSeq.get(view) ?? 0) + 1;
		this.viewRenderSeq.set(view, seq);

		const settings = this.callbacks.getSettings();
		if (!settings.showInReadingMode || this.store.isCommentFile(notePath)) {
			this.removePanelFromSizer(sizer);
			clearHighlightsInElement(sizer);
			return;
		}

		// Do not mount or re-render Reading Mode panels into hidden preview DOM while in Edit / Live Preview mode
		if (!this.isInPreviewMode(view)) {
			// If the hidden sizer still carries a stale panel from a previous note, remove it cleanly
			const stalePanel = sizer.querySelector<HTMLElement>(":scope > .vc-reading-panel");
			if (stalePanel && stalePanel.dataset.vcNotePath !== notePath) {
				this.removePanelFromSizer(sizer);
			}
			return;
		}

		const threads = await this.store.getThreadsForNote(notePath);
		if (this.viewRenderSeq.get(view) !== seq) {
			return;
		}
		if (!view.file || normalizeVaultPath(view.file.path) !== notePath || !this.isInPreviewMode(view)) {
			return;
		}

		const openThreads = threads.filter((t) => t.status === "open");
		const resolvedThreads = threads.filter((t) => t.status === "resolved");
		const state = this.getPanelState(notePath, openThreads.length);
		const orderedThreads = sortThreadsByDocumentOrder(threads, view.data);

		const previewEl = view.containerEl.querySelector<HTMLElement>(".markdown-preview-view");
		const scrollBeforeHighlights = previewEl?.scrollTop ?? 0;

		if (reapplyHighlights) {
			clearHighlightsInElement(sizer);
		}
		if (settings.highlightAnchors && orderedThreads.length > 0) {
			const toHighlight = orderedThreads.filter(
				(t) => t.anchor && (t.status === "open" || state.showResolved)
			);
			for (const thread of toHighlight) {
				highlightAnchorInElement(sizer, thread, (threadId) => {
					state.activeNavThreadId = threadId;
					this.callbacks.onOpenThread(notePath, threadId);
				});
			}
		} else if (!settings.highlightAnchors) {
			clearHighlightsInElement(sizer);
		}

		// Keep viewport stationary after highlight DOM mutations
		if (previewEl && reapplyHighlights && Math.abs(previewEl.scrollTop - scrollBeforeHighlights) > 1) {
			previewEl.scrollTop = scrollBeforeHighlights;
		}

		if (orderedThreads.length === 0 && !settings.alwaysShowReadingBar) {
			this.removePanelFromSizer(sizer);
			return;
		}

		await this.mountOrUpdatePanel(
			view,
			sizer,
			notePath,
			orderedThreads,
			openThreads.length,
			resolvedThreads.length,
			state,
			seq,
			forcePanelRender
		);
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

	private positionPanelInSizer(sizer: HTMLElement, panel: HTMLElement): void {
		// Place nicely below frontmatter/inline title header (and never above Obsidian's virtual scroll pusher)
		const anchorNode =
			sizer.querySelector(":scope > .mod-header") ??
			sizer.querySelector(":scope > .frontmatter-container") ??
			sizer.querySelector(":scope > .metadata-container") ??
			sizer.querySelector(":scope > .markdown-preview-pusher");

		if (anchorNode) {
			if (panel.parentElement !== sizer || panel.previousElementSibling !== anchorNode) {
				sizer.insertBefore(panel, anchorNode.nextSibling);
			}
		} else if (panel.parentElement !== sizer) {
			sizer.prepend(panel);
		}
	}

	private async mountOrUpdatePanel(
		view: MarkdownView,
		sizer: HTMLElement,
		notePath: string,
		threads: CommentThread[],
		openCount: number,
		resolvedCount: number,
		state: PanelState,
		seq: number,
		forceRender: boolean
	): Promise<void> {
		let panel = sizer.querySelector<HTMLElement>(":scope > .vc-reading-panel");
		const authorName = this.callbacks.getAuthorName();
		const renderKey = computePanelRenderKey(notePath, threads, state, authorName);

		// Skip rebuilding DOM if panel is already up-to-date (prevents flicker & lost focus while scrolling)
		if (panel && !forceRender && panel.dataset.vcRenderKey === renderKey) {
			this.positionPanelInSizer(sizer, panel);
			return;
		}

		// Preserve any in-progress reply textarea text and panel scroll position before rebuilding
		let prevListScrollTop = 0;
		if (panel) {
			const activeTextarea = panel.querySelector<HTMLTextAreaElement>(".vc-reply-textarea");
			if (activeTextarea && state.replyingThreadId) {
				this.replyDrafts.set(`${notePath}::${state.replyingThreadId}`, activeTextarea.value);
			}
			const existingList = panel.querySelector<HTMLElement>(".vc-reading-thread-list");
			if (existingList) {
				prevListScrollTop = existingList.scrollTop;
			}
		}

		const visibleThreads = threads.filter(
			(t) => t.status === "open" || state.showResolved
		);
		const anchoredVisible = visibleThreads.filter((t) => Boolean(t.anchor?.trim()));
		const activeNavIndex = state.activeNavThreadId
			? anchoredVisible.findIndex((t) => t.id === state.activeNavThreadId)
			: -1;

		// Build new content offscreen first so overlapping async renders never produce partial or duplicate DOM
		const staging = document.createElement("div");
		staging.dataset.vcCommentRender = "true";
		const comp = new Component();
		comp.load();

		try {
			// Summary bar
			const bar = staging.createDiv({ cls: "vc-reading-bar" });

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
				state.userToggledExpanded = true;
				void this.refreshViewsForNote(notePath, false, true);
			});

			const barActions = bar.createDiv({ cls: "vc-reading-actions" });

			if (anchoredVisible.length > 0) {
				const navGroup = barActions.createDiv({ cls: "vc-nav-group" });
				const prevBtn = navGroup.createEl("button", {
					text: "‹",
					cls: "vc-btn-xs vc-nav-btn",
					attr: { type: "button", title: "Previous comment in note", "aria-label": "Previous comment" },
				});
				prevBtn.addEventListener("click", () => {
					void this.stepComment(view, -1);
				});

				navGroup.createSpan({
					text:
						activeNavIndex >= 0
							? `${activeNavIndex + 1}/${anchoredVisible.length}`
							: `0/${anchoredVisible.length}`,
					cls: "vc-nav-counter",
					attr: { title: "Anchored comment position in note" },
				});

				const nextBtn = navGroup.createEl("button", {
					text: "›",
					cls: "vc-btn-xs vc-nav-btn",
					attr: { type: "button", title: "Next comment in note", "aria-label": "Next comment" },
				});
				nextBtn.addEventListener("click", () => {
					void this.stepComment(view, 1);
				});
			}

			if (resolvedCount > 0) {
				const resToggle = barActions.createEl("button", {
					text: state.showResolved ? "Hide resolved" : `Resolved (${resolvedCount})`,
					cls: "vc-btn-xs",
					attr: { type: "button" },
				});
				resToggle.addEventListener("click", () => {
					state.showResolved = !state.showResolved;
					state.userToggledResolved = true;
					void this.refreshViewsForNote(notePath, true, true);
				});
			}

			const sidebarBtn = barActions.createEl("button", {
				text: "Sidebar",
				cls: "vc-btn-xs",
				attr: { type: "button", title: "Open Comments Sidebar alongside this note" },
			});
			sidebarBtn.addEventListener("click", () => {
				this.callbacks.onOpenSidebar();
			});

			const addBtn = barActions.createEl("button", {
				text: "+ Comment",
				cls: "vc-btn-xs mod-cta",
				attr: {
					type: "button",
					title: "Add a comment (uses selected text if any)",
				},
			});
			// Capture current selection before button focus clears it (desktop + mobile)
			let pendingSelection: PreviewSelectionContext | null = null;
			const captureSelection = () => {
				const sel = extractPreviewSelectionContext(view);
				if (sel) {
					pendingSelection = sel;
				}
			};
			addBtn.addEventListener("pointerdown", captureSelection);
			addBtn.addEventListener("mousedown", captureSelection);
			addBtn.addEventListener("touchstart", captureSelection, { passive: true });
			addBtn.addEventListener("click", () => {
				const sel = pendingSelection ?? extractPreviewSelectionContext(view);
				pendingSelection = null;
				this.callbacks.onAddCommentFromReading(notePath, sel ?? undefined);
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

			if (state.expanded) {
				const listEl = staging.createDiv({ cls: "vc-reading-thread-list" });
				if (visibleThreads.length === 0) {
					listEl.createDiv({
						text:
							resolvedCount > 0
								? "All comment threads are resolved."
								: "No comments on this note yet.",
						cls: "vc-empty-state",
					});
				} else {
					for (const thread of visibleThreads) {
						await this.renderThreadCard(listEl, notePath, thread, state, comp);
						if (this.viewRenderSeq.get(view) !== seq) {
							comp.unload();
							return;
						}
					}
				}
			}

			// Final staleness check before committing to live DOM
			if (
				this.viewRenderSeq.get(view) !== seq ||
				!view.file ||
				normalizeVaultPath(view.file.path) !== notePath ||
				!this.isInPreviewMode(view)
			) {
				comp.unload();
				return;
			}

			const previewEl = view.containerEl.querySelector<HTMLElement>(".markdown-preview-view");
			const prevScrollTop = previewEl?.scrollTop ?? 0;

			panel = sizer.querySelector<HTMLElement>(":scope > .vc-reading-panel");
			const prevPanelHeight = panel ? panel.offsetHeight : 0;
			const panelAboveViewport =
				panel && previewEl ? panel.offsetTop + prevPanelHeight <= prevScrollTop + 40 : prevScrollTop > 40;

			if (!panel) {
				panel = document.createElement("section");
				panel.setAttribute("aria-label", "Note comments");
			}
			panel.className = `vc-reading-panel ${
				state.expanded ? "vc-reading-panel-expanded" : "vc-reading-panel-collapsed"
			}`;
			this.positionPanelInSizer(sizer, panel);

			const prevComp = this.renderComponents.get(panel);
			if (prevComp) {
				prevComp.unload();
			}
			this.renderComponents.set(panel, comp);

			panel.empty();
			while (staging.firstChild) {
				panel.appendChild(staging.firstChild);
			}
			panel.dataset.vcNotePath = notePath;
			panel.dataset.vcRenderKey = renderKey;

			// Restore internal list scroll position when expanded
			const newList = panel.querySelector<HTMLElement>(".vc-reading-thread-list");
			if (newList && prevListScrollTop > 0) {
				newList.scrollTop = prevListScrollTop;
			}

			// Compensate note scroll position if panel height changed above the user's current reading position
			if (previewEl && prevScrollTop > 0 && panelAboveViewport) {
				const heightDelta = panel.offsetHeight - prevPanelHeight;
				if (heightDelta !== 0) {
					previewEl.scrollTop = Math.max(0, prevScrollTop + heightDelta);
				}
			}

			if (state.replyingThreadId && state.shouldFocusReply) {
				state.shouldFocusReply = false;
				const textarea = panel.querySelector<HTMLTextAreaElement>(".vc-reply-textarea");
				if (textarea) {
					window.setTimeout(() => {
						if (textarea.isConnected) {
							textarea.focus({ preventScroll: true });
						}
					}, 10);
				}
			}
		} catch (err) {
			comp.unload();
			throw err;
		}
	}

	private async renderThreadCard(
		container: HTMLElement,
		notePath: string,
		thread: CommentThread,
		state: PanelState,
		comp: Component
	): Promise<void> {
		const card = container.createDiv({
			cls: `vc-thread-card vc-thread-${thread.status} ${
				state.activeNavThreadId === thread.id ? "vc-card-focused" : ""
			}`,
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
				state.activeNavThreadId = thread.id;
				this.callbacks.onJumpToAnchor(notePath, thread);
			});
		} else {
			left.createSpan({ text: "Note comment", cls: "vc-note-level-label" });
		}

		if (thread.heading) {
			left.createSpan({
				text: `§ ${thread.heading}`,
				cls: "vc-heading-pill",
				attr: { title: `Section: ${thread.heading}` },
			});
		}

		const actions = topRow.createDiv({ cls: "vc-btn-group" });
		const replyToggle = actions.createEl("button", {
			text: "Reply",
			cls: "vc-btn-xs",
			attr: { type: "button" },
		});
		replyToggle.addEventListener("click", () => {
			const opening = state.replyingThreadId !== thread.id;
			state.replyingThreadId = opening ? thread.id : null;
			state.shouldFocusReply = opening;
			void this.refreshViewsForNote(notePath, false, true);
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
			bodyEl.dataset.vcCommentRender = "true";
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
			const draftKey = `${notePath}::${thread.id}`;
			const replyBox = card.createDiv({ cls: "vc-reply-box" });
			const input = replyBox.createEl("textarea", {
				cls: "vc-textarea vc-reply-textarea",
				attr: {
					rows: "2",
					placeholder: `Reply as ${this.callbacks.getAuthorName()}...`,
				},
			});
			input.value = this.replyDrafts.get(draftKey) ?? "";
			input.addEventListener("input", () => {
				this.replyDrafts.set(draftKey, input.value);
			});

			const submit = async () => {
				const text = input.value.trim();
				if (!text) return;
				sendBtn.disabled = true;
				const prevReplying = state.replyingThreadId;
				// Clear replyingThreadId before write so the store onChange re-render closes the box
				state.replyingThreadId = null;
				this.replyDrafts.delete(draftKey);
				try {
					await this.store.addReply(
						notePath,
						thread.id,
						this.callbacks.getAuthorName(),
						text
					);
				} catch (err) {
					console.error("[Vault Comments] Failed saving reply:", err);
					new Notice("Could not save reply. Check console for details.");
					state.replyingThreadId = prevReplying;
					this.replyDrafts.set(draftKey, text);
					sendBtn.disabled = false;
				}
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
				this.replyDrafts.delete(draftKey);
				void this.refreshViewsForNote(notePath, false, true);
			});

			const sendBtn = row.createEl("button", {
				text: "Send reply",
				cls: "vc-btn-xs mod-cta",
				attr: { type: "button" },
			});
			sendBtn.addEventListener("click", () => {
				void submit();
			});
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
		this.replyDrafts.clear();
	}
}
