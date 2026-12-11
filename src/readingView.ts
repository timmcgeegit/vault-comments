import {
	type App,
	MarkdownView,
	Notice,
	Platform,
	setIcon,
	type MarkdownPostProcessorContext,
} from "obsidian";
import {
	clearHighlightsInElement,
	highlightAnchorInElement,
	sortThreadsByDocumentOrder,
} from "./anchor";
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
	onOpenThread: (notePath: string, threadId: string) => void;
	onJumpToAnchor: (notePath: string, thread: CommentThread) => void;
}

function isInsidePluginUiOrEmbed(el: HTMLElement): boolean {
	return Boolean(
		el.hasAttribute("data-vc-comment-render") ||
			el.closest(
				".vc-sidebar, .vc-modal, .vc-selection-chip, [data-vc-comment-render], .markdown-embed, .embedded-backlinks"
			)
	);
}

/**
 * Extracts selected text and surrounding context only if the DOM selection lies inside
 * the given note's preview content (and not inside plugin UI or another pane).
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
	if (anchorEl?.closest(".vc-margin-indicator, .vc-selection-chip")) return null;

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
 * Manages Reading Mode inline highlights and optional right-margin comment icons
 * without injecting any top-of-document or floating comment collector over the note.
 */
export class ReadingViewController {
	private app: App;
	private store: CommentStore;
	private callbacks: ReadingViewCallbacks;
	private activeNavThreadByNote = new Map<string, string>();
	private refreshTimers = new Map<string, number>();
	private viewRenderSeq = new WeakMap<MarkdownView, number>();

	constructor(app: App, store: CommentStore, callbacks: ReadingViewCallbacks) {
		this.app = app;
		this.store = store;
		this.callbacks = callbacks;
	}

	/**
	 * Steps to the next (+1) or previous (-1) anchored comment in document order for `view`.
	 */
	async stepComment(view: MarkdownView, direction: 1 | -1): Promise<void> {
		const file = view.file;
		if (!file) return;
		const notePath = normalizeVaultPath(file.path);
		const settings = this.callbacks.getSettings();
		const threads = await this.store.getThreadsForNote(notePath);

		const visible = sortThreadsByDocumentOrder(
			threads.filter(
				(t) => t.anchor?.trim() && (t.status === "open" || settings.showResolvedByDefault)
			),
			view.data
		);
		if (visible.length === 0) {
			new Notice("No anchored comments to navigate in this note.");
			return;
		}

		const activeId = this.activeNavThreadByNote.get(notePath) ?? null;
		const currentIdx = activeId ? visible.findIndex((t) => t.id === activeId) : -1;
		let nextIdx: number;
		if (currentIdx === -1) {
			nextIdx = direction > 0 ? 0 : visible.length - 1;
		} else {
			nextIdx = (currentIdx + direction + visible.length) % visible.length;
		}

		const target = visible[nextIdx];
		this.activeNavThreadByNote.set(notePath, target.id);
		this.callbacks.onJumpToAnchor(notePath, target);
	}

	setActiveNavThread(notePath: string, threadId: string): void {
		const normalized = normalizeVaultPath(notePath);
		if (normalized) {
			this.activeNavThreadByNote.set(normalized, threadId);
		}
	}

	/**
	 * Invoked by `plugin.registerMarkdownPostProcessor` for every rendered markdown section in Reading Mode.
	 */
	async postProcessSection(el: HTMLElement, ctx: MarkdownPostProcessorContext): Promise<void> {
		if (isInsidePluginUiOrEmbed(el)) {
			return;
		}

		const settings = this.callbacks.getSettings();
		if (!settings.highlightAnchors) {
			return;
		}

		const notePath = normalizeVaultPath(ctx.sourcePath);
		if (!notePath || this.store.isCommentFile(notePath)) {
			return;
		}

		const threads = await this.store.getThreadsForNote(notePath);
		if (threads.length === 0) {
			return;
		}

		if (isInsidePluginUiOrEmbed(el)) {
			return;
		}

		const visibleThreads = threads.filter(
			(t) => t.anchor && (t.status === "open" || settings.showResolvedByDefault)
		);

		let highlightedAny = false;
		for (const thread of visibleThreads) {
			const matched = highlightAnchorInElement(
				el,
				thread,
				(threadId) => {
					this.activeNavThreadByNote.set(notePath, threadId);
					this.callbacks.onOpenThread(notePath, threadId);
				},
				{ requireContextMatch: true }
			);
			if (matched) {
				highlightedAny = true;
			}
		}

		if (highlightedAny && settings.showMarginIcons && !Platform.isMobile) {
			this.scheduleMarginSync(notePath);
		}
	}

	scheduleMarginSync(notePath: string): void {
		const normalized = normalizeVaultPath(notePath);
		if (!normalized) return;
		const existing = this.refreshTimers.get(normalized);
		if (existing !== undefined) {
			window.clearTimeout(existing);
		}
		const timer = window.setTimeout(() => {
			this.refreshTimers.delete(normalized);
			void this.refreshViewsForNote(normalized, false);
		}, 60);
		this.refreshTimers.set(normalized, timer);
	}

	/**
	 * Refreshes Reading Mode inline highlights and right-margin icons across open MarkdownViews.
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

		await Promise.all(views.map((view) => this.renderView(view, reapplyHighlights)));
	}

	private getPreviewSizer(view: MarkdownView): HTMLElement | null {
		return view.containerEl.querySelector<HTMLElement>(
			".markdown-preview-view .markdown-preview-sizer"
		);
	}

	private isInPreviewMode(view: MarkdownView): boolean {
		return typeof view.getMode === "function" ? view.getMode() === "preview" : false;
	}

	private async renderView(view: MarkdownView, reapplyHighlights: boolean): Promise<void> {
		const file = view.file;
		if (!file) return;

		const notePath = normalizeVaultPath(file.path);
		const sizer = this.getPreviewSizer(view);
		if (!sizer) return;

		const seq = (this.viewRenderSeq.get(view) ?? 0) + 1;
		this.viewRenderSeq.set(view, seq);

		const settings = this.callbacks.getSettings();
		if (!settings.highlightAnchors || this.store.isCommentFile(notePath)) {
			clearHighlightsInElement(sizer);
			return;
		}

		if (!this.isInPreviewMode(view)) {
			return;
		}

		const threads = await this.store.getThreadsForNote(notePath);
		if (this.viewRenderSeq.get(view) !== seq) {
			return;
		}
		if (
			!view.file ||
			normalizeVaultPath(view.file.path) !== notePath ||
			!this.isInPreviewMode(view)
		) {
			return;
		}

		const orderedThreads = sortThreadsByDocumentOrder(threads, view.data);
		const visibleThreads = orderedThreads.filter(
			(t) => t.anchor && (t.status === "open" || settings.showResolvedByDefault)
		);

		const previewEl = view.containerEl.querySelector<HTMLElement>(".markdown-preview-view");
		const scrollBefore = previewEl?.scrollTop ?? 0;

		if (reapplyHighlights) {
			clearHighlightsInElement(sizer);
		}

		for (const thread of visibleThreads) {
			highlightAnchorInElement(sizer, thread, (threadId) => {
				this.activeNavThreadByNote.set(notePath, threadId);
				this.callbacks.onOpenThread(notePath, threadId);
			});
		}

		this.syncMarginIndicators(sizer, notePath, visibleThreads, settings);

		if (previewEl && reapplyHighlights && Math.abs(previewEl.scrollTop - scrollBefore) > 1) {
			previewEl.scrollTop = scrollBefore;
		}
	}

	/**
	 * Places sleek monochrome speech-bubble icons in the right margin of top-level sections
	 * (desktop only; never inside tables, lists, or inline prose).
	 */
	private syncMarginIndicators(
		sizer: HTMLElement,
		notePath: string,
		visibleThreads: CommentThread[],
		settings: VaultCommentsSettings
	): void {
		sizer.querySelectorAll(".vc-margin-indicator").forEach((el) => el.remove());
		sizer.querySelectorAll(".vc-margin-host").forEach((el) => el.classList.remove("vc-margin-host"));

		if (!settings.showMarginIcons || Platform.isMobile || visibleThreads.length === 0) {
			return;
		}

		const occupiedTopsBySection = new Map<HTMLElement, number[]>();

		for (const thread of visibleThreads) {
			const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(thread.id) : thread.id;
			const mark = sizer.querySelector<HTMLElement>(
				`mark.vc-highlight[data-vc-thread-id="${escaped}"]`
			);
			if (!mark) continue;

			// Walk up to the top-level section wrapper child of `.markdown-preview-sizer`
			let section: HTMLElement | null = mark.parentElement;
			while (section && section.parentElement !== sizer) {
				section = section.parentElement;
			}
			if (!section || section.parentElement !== sizer) continue;

			const sectionRect = section.getBoundingClientRect();
			const markRect = mark.getBoundingClientRect();
			let top = Math.max(0, Math.round(markRect.top - sectionRect.top));

			const usedTops = occupiedTopsBySection.get(section) ?? [];
			while (usedTops.some((existingTop) => Math.abs(existingTop - top) < 24)) {
				top += 24;
			}
			usedTops.push(top);
			occupiedTopsBySection.set(section, usedTops);

			section.classList.add("vc-margin-host");

			const statusClass =
				thread.status === "resolved" ? "vc-highlight-resolved" : "vc-highlight-open";
			const firstAuthor = thread.messages[0]?.author ?? "Comment";
			const count = thread.messages.length;
			const tooltip = `${firstAuthor} (${count} ${count === 1 ? "comment" : "comments"}) — click to open`;

			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = `vc-margin-indicator ${statusClass}`;
			btn.dataset.vcThreadId = thread.id;
			btn.style.top = `${top}px`;
			btn.title = tooltip;
			btn.setAttribute("aria-label", tooltip);

			const iconSpan = btn.createSpan({ cls: "vc-margin-icon" });
			setIcon(iconSpan, "message-square");
			if (count > 1) {
				btn.createSpan({ cls: "vc-margin-count", text: String(count) });
			}

			btn.addEventListener("click", (evt) => {
				evt.preventDefault();
				evt.stopPropagation();
				this.activeNavThreadByNote.set(notePath, thread.id);
				this.callbacks.onOpenThread(notePath, thread.id);
			});

			section.appendChild(btn);
		}
	}

	scrollToHighlight(sizer: HTMLElement, threadId: string): boolean {
		const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(threadId) : threadId;
		const mark = sizer.querySelector<HTMLElement>(
			`mark.vc-highlight[data-vc-thread-id="${escaped}"]`
		);
		if (!mark) return false;
		mark.scrollIntoView({ behavior: "smooth", block: "center" });
		mark.classList.add("vc-highlight-pulse");
		window.setTimeout(() => mark.classList.remove("vc-highlight-pulse"), 1400);
		return true;
	}

	/**
	 * Removes all highlights and margin icons across all open MarkdownViews (called on plugin unload).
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
					clearHighlightsInElement(sizer);
				}
			}
		});
	}
}
