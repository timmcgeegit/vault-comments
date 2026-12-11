import { type App, MarkdownView, setIcon } from "obsidian";
import { findThreadAtMarkdownOffset } from "./editorHighlights";
import { normalizeVaultPath } from "./paths";
import { extractPreviewSelectionContext } from "./readingView";
import type { CommentStore } from "./store";
import type { VaultCommentsSettings } from "./types";

export interface CapturedSelectionContext {
	anchor: string;
	contextBefore?: string;
	contextAfter?: string;
	heading?: string;
}

export interface SelectionChipCallbacks {
	getSettings: () => VaultCommentsSettings;
	extractEditorSelection: (view: MarkdownView) => CapturedSelectionContext | null;
	hasVisibleSidebar: () => boolean;
	onAddComment: (notePath: string, selection: CapturedSelectionContext) => void;
	onOpenThread: (notePath: string, threadId: string) => void;
}

interface ChipRect {
	left: number;
	right: number;
	top: number;
	bottom: number;
}

interface CmCoordsHost {
	cm?: {
		coordsAtPos?: (pos: number) => { left: number; right: number; top: number; bottom: number } | null;
	};
}

/**
 * Displays a compact floating pill directly below the active text highlight
 * ("Comment" on text selection in Reading Mode or Live Preview, and "View comment"
 * when placing the caret inside a highlighted comment in Live Preview without a visible sidebar).
 *
 * Designed specifically to work reliably on iOS/Android Obsidian Mobile where native selection
 * callouts appear above the highlight and tapping outside clears `window.getSelection()`.
 */
export class SelectionChipController {
	private app: App;
	private store: CommentStore;
	private callbacks: SelectionChipCallbacks;

	private chipEl: HTMLElement | null = null;
	private updateTimer: number | null = null;
	private recentSelection: {
		notePath: string;
		selection: CapturedSelectionContext;
		capturedAt: number;
	} | null = null;

	private activeAction: (() => void) | null = null;
	private lastHandledAt = 0;
	private pressingChip = false;

	private boundScheduleUpdate: () => void;
	private boundPointerDown: (evt: Event) => void;
	private boundScroll: (evt: Event) => void;
	private boundViewportChange: () => void;

	constructor(app: App, store: CommentStore, callbacks: SelectionChipCallbacks) {
		this.app = app;
		this.store = store;
		this.callbacks = callbacks;

		this.boundScheduleUpdate = () => this.scheduleUpdate(120);
		this.boundPointerDown = (evt: Event) => this.handleGlobalPointerDown(evt);
		this.boundScroll = (evt: Event) => this.handleScroll(evt);
		this.boundViewportChange = () => this.hide();
	}

	mount(): void {
		if (this.chipEl) return;

		const chip = document.createElement("button");
		chip.type = "button";
		chip.className = "vc-selection-chip";
		chip.style.display = "none";

		const markPressing = (evt: Event) => {
			evt.preventDefault();
			evt.stopPropagation();
			this.pressingChip = true;
			window.setTimeout(() => {
				this.pressingChip = false;
			}, 600);
		};

		const triggerAction = (evt: Event) => {
			evt.preventDefault();
			evt.stopPropagation();
			this.pressingChip = false;
			const now = Date.now();
			if (now - this.lastHandledAt < 350) return;
			this.lastHandledAt = now;
			const action = this.activeAction;
			this.hide();
			if (action) {
				action();
			}
		};

		// Prevent iOS/desktop focus loss on press from dismissing the chip before tap completes
		chip.addEventListener("touchstart", markPressing, { passive: false });
		chip.addEventListener("pointerdown", markPressing);
		chip.addEventListener("touchend", triggerAction, { passive: false });
		chip.addEventListener("mousedown", triggerAction);
		chip.addEventListener("click", triggerAction);

		document.body.appendChild(chip);
		this.chipEl = chip;

		document.addEventListener("selectionchange", this.boundScheduleUpdate);
		document.addEventListener("touchend", this.boundScheduleUpdate, { passive: true });
		document.addEventListener("mouseup", this.boundScheduleUpdate, { passive: true });
		document.addEventListener("keyup", this.boundScheduleUpdate, { passive: true });
		document.addEventListener("pointerdown", this.boundPointerDown, true);
		window.addEventListener("scroll", this.boundScroll, true);
		window.visualViewport?.addEventListener("resize", this.boundViewportChange);
	}

	destroy(): void {
		if (this.updateTimer !== null) {
			window.clearTimeout(this.updateTimer);
			this.updateTimer = null;
		}
		document.removeEventListener("selectionchange", this.boundScheduleUpdate);
		document.removeEventListener("touchend", this.boundScheduleUpdate);
		document.removeEventListener("mouseup", this.boundScheduleUpdate);
		document.removeEventListener("keyup", this.boundScheduleUpdate);
		document.removeEventListener("pointerdown", this.boundPointerDown, true);
		window.removeEventListener("scroll", this.boundScroll, true);
		window.visualViewport?.removeEventListener("resize", this.boundViewportChange);

		this.chipEl?.remove();
		this.chipEl = null;
		this.activeAction = null;
		this.recentSelection = null;
	}

	/**
	 * Returns a recently captured selection for `notePath` (within 6 seconds),
	 * useful when tapping a header button or command after iOS cleared `window.getSelection()`.
	 */
	getRecentSelection(notePath: string): CapturedSelectionContext | null {
		if (!this.recentSelection) return null;
		const normalized = normalizeVaultPath(notePath);
		if (this.recentSelection.notePath !== normalized) return null;
		if (Date.now() - this.recentSelection.capturedAt > 6000) {
			this.recentSelection = null;
			return null;
		}
		return this.recentSelection.selection;
	}

	clearRecentSelection(): void {
		this.recentSelection = null;
	}

	hide(): void {
		if (this.chipEl) {
			this.chipEl.style.display = "none";
		}
		this.activeAction = null;
	}

	private scheduleUpdate(delayMs: number): void {
		if (this.updateTimer !== null) {
			window.clearTimeout(this.updateTimer);
		}
		this.updateTimer = window.setTimeout(() => {
			this.updateTimer = null;
			this.updateNow();
		}, delayMs);
	}

	private handleGlobalPointerDown(evt: Event): void {
		if (!this.chipEl || this.chipEl.style.display === "none") return;
		const target = evt.target as Node | null;
		if (target && this.chipEl.contains(target)) {
			return;
		}
		this.hide();
	}

	private handleScroll(evt: Event): void {
		if (!this.chipEl || this.chipEl.style.display === "none") return;
		const target = evt.target as Element | null;
		if (target && target.closest?.(".modal-container")) {
			return;
		}
		this.hide();
	}

	private getDomSelectionBottomRect(container: HTMLElement): ChipRect | null {
		const sel = window.getSelection();
		if (!sel || sel.rangeCount === 0) return null;
		const anchorNode = sel.anchorNode;
		if (!anchorNode || !container.contains(anchorNode)) return null;

		try {
			const range = sel.getRangeAt(0);
			const rects = Array.from(range.getClientRects()).filter(
				(r) => r.width > 0 || r.height > 0
			);
			if (rects.length > 0) {
				// Use the last line rect so the chip sits right below the end of the highlight
				const last = rects[rects.length - 1];
				return {
					left: last.left,
					right: last.right,
					top: last.top,
					bottom: last.bottom,
				};
			}
			const bounding = range.getBoundingClientRect();
			if (bounding.width > 0 || bounding.height > 0) {
				return {
					left: bounding.left,
					right: bounding.right,
					top: bounding.top,
					bottom: bounding.bottom,
				};
			}
		} catch {
			return null;
		}
		return null;
	}

	private getEditorPosRect(view: MarkdownView, offset: number): ChipRect | null {
		const cm = (view.editor as unknown as CmCoordsHost | undefined)?.cm;
		const coords = cm?.coordsAtPos?.(offset);
		if (!coords) return null;
		return {
			left: coords.left,
			right: coords.right,
			top: coords.top,
			bottom: coords.bottom,
		};
	}

	private showAt(rect: ChipRect, iconId: string, label: string, onAction: () => void): void {
		if (!this.chipEl) return;

		this.activeAction = onAction;
		this.chipEl.empty();
		const iconWrap = this.chipEl.createSpan({ cls: "vc-selection-chip-icon" });
		setIcon(iconWrap, iconId);
		this.chipEl.createSpan({ text: label, cls: "vc-selection-chip-label" });

		// Measure offscreen-positioned chip
		this.chipEl.style.visibility = "hidden";
		this.chipEl.style.display = "inline-flex";
		const chipWidth = this.chipEl.offsetWidth || 108;
		const chipHeight = this.chipEl.offsetHeight || 34;

		const vv = window.visualViewport;
		const vpLeft = vv ? vv.offsetLeft : 0;
		const vpTop = vv ? vv.offsetTop : 0;
		const vpWidth = vv ? vv.width : window.innerWidth;
		const vpHeight = vv ? vv.height : window.innerHeight;
		const margin = 10;

		// Prefer placing directly BELOW the highlight (stays clear of iOS native top selection menu)
		let top = rect.bottom + 10;
		const maxBottom = vpTop + vpHeight - chipHeight - margin;
		if (top > maxBottom) {
			// If close to the mobile keyboard / bottom edge, try above the highlight or clamp just above keyboard
			const aboveTop = rect.top - chipHeight - 10;
			top = aboveTop >= vpTop + margin ? aboveTop : Math.max(vpTop + margin, maxBottom);
		}

		const centerX = rect.left + Math.max(0, rect.right - rect.left) / 2;
		let left = centerX - chipWidth / 2;
		left = Math.max(vpLeft + margin, Math.min(vpLeft + vpWidth - chipWidth - margin, left));

		this.chipEl.style.left = `${Math.round(left)}px`;
		this.chipEl.style.top = `${Math.round(top)}px`;
		this.chipEl.style.visibility = "visible";
	}

	private updateNow(): void {
		if (this.pressingChip) {
			return;
		}
		const settings = this.callbacks.getSettings();
		if (!settings.showSelectionChip) {
			this.hide();
			return;
		}

		// Do not float over open Obsidian modals or popovers
		if (document.querySelector(".modal-container")) {
			this.hide();
			return;
		}

		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view || !view.file || view.file.extension !== "md") {
			this.hide();
			return;
		}

		const notePath = normalizeVaultPath(view.file.path);
		if (this.store.isCommentFile(notePath)) {
			this.hide();
			return;
		}

		const mode = typeof view.getMode === "function" ? view.getMode() : "source";

		// 1. Reading Mode text selection
		if (mode === "preview") {
			const selection = extractPreviewSelectionContext(view);
			if (!selection) {
				this.hide();
				return;
			}
			this.recentSelection = { notePath, selection, capturedAt: Date.now() };
			const previewEl = view.containerEl.querySelector<HTMLElement>(".markdown-preview-view");
			const rect = previewEl ? this.getDomSelectionBottomRect(previewEl) : null;
			if (!rect) {
				this.hide();
				return;
			}
			this.showAt(rect, "message-square-plus", "Comment", () => {
				this.recentSelection = null;
				this.callbacks.onAddComment(notePath, selection);
			});
			return;
		}

		// 2. Edit / Live Preview mode
		if (view.editor) {
			const editorSelection = this.callbacks.extractEditorSelection(view);
			if (editorSelection) {
				this.recentSelection = { notePath, selection: editorSelection, capturedAt: Date.now() };
				const sourceEl =
					view.containerEl.querySelector<HTMLElement>(".markdown-source-view") ??
					view.containerEl;
				const toOffset = view.editor.posToOffset(view.editor.getCursor("to"));
				const rect =
					this.getDomSelectionBottomRect(sourceEl) ?? this.getEditorPosRect(view, toOffset);
				if (!rect) {
					this.hide();
					return;
				}
				this.showAt(rect, "message-square-plus", "Comment", () => {
					this.recentSelection = null;
					this.callbacks.onAddComment(notePath, editorSelection);
				});
				return;
			}

			// 3. Collapsed caret inside a highlighted comment in Live Preview when Sidebar is not visible (e.g. Mobile)
			if (settings.highlightAnchors && !this.callbacks.hasVisibleSidebar()) {
				const cachedThreads = this.store.getCachedThreads(notePath);
				if (cachedThreads && cachedThreads.length > 0 && view.editor.hasFocus()) {
					const offset = view.editor.posToOffset(view.editor.getCursor());
					const thread = findThreadAtMarkdownOffset(
						cachedThreads,
						view.editor.getValue(),
						offset,
						settings.showResolvedByDefault
					);
					if (thread) {
						const rect = this.getEditorPosRect(view, offset);
						if (rect) {
							const count = thread.messages.length;
							const label = count > 1 ? `View comment (${count})` : "View comment";
							this.showAt(rect, "message-square", label, () => {
								this.callbacks.onOpenThread(notePath, thread.id);
							});
							return;
						}
					}
				}
			}
		}

		this.hide();
	}
}
