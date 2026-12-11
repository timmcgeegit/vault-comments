import {
	type Editor,
	MarkdownView,
	Notice,
	Platform,
	Plugin,
	TAbstractFile,
	TFile,
	type WorkspaceLeaf,
} from "obsidian";
import { findAnchorInMarkdownSource, offsetToLineNumber } from "./anchor";
import {
	createEditorHighlightsExtension,
	refreshEditorHighlightsEffect,
} from "./editorHighlights";
import { NewCommentModal, ThreadDetailModal } from "./modals";
import { normalizeVaultPath } from "./paths";
import {
	ReadingViewController,
	extractPreviewSelectionContext,
} from "./readingView";
import {
	SelectionChipController,
	type CapturedSelectionContext,
} from "./selectionChip";
import { VaultCommentsSettingTab } from "./settings";
import { CommentsSidebarView, VIEW_TYPE_COMMENTS } from "./sidebarView";
import { CommentStore } from "./store";
import {
	DEFAULT_SETTINGS,
	type CommentThread,
	type VaultCommentsSettings,
} from "./types";

interface CmDispatchHost {
	cm?: {
		dispatch?: (spec: { effects: unknown }) => void;
	};
}

export default class VaultCommentsPlugin extends Plugin {
	settings: VaultCommentsSettings = { ...DEFAULT_SETTINGS };
	store!: CommentStore;
	readingView!: ReadingViewController;
	selectionChip!: SelectionChipController;

	private headerButtons = new WeakMap<MarkdownView, HTMLElement>();
	private unsubscribeStore: (() => void) | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();

		this.store = new CommentStore(this.app, () => this.settings);

		this.readingView = new ReadingViewController(this.app, this.store, {
			getSettings: () => this.settings,
			onOpenThread: (notePath, threadId) => this.openThread(notePath, threadId),
			onJumpToAnchor: (notePath, thread) => this.jumpToAnchor(notePath, thread),
		});

		this.selectionChip = new SelectionChipController(this.app, this.store, {
			getSettings: () => this.settings,
			extractEditorSelection: (view) =>
				view.editor ? this.extractEditorSelectionContext(view.editor) : null,
			hasVisibleSidebar: () => this.findVisibleSidebarLeaf() !== null,
			onAddComment: (notePath, selection) => this.openNewCommentModal(notePath, selection),
			onOpenThread: (notePath, threadId) => this.openThread(notePath, threadId),
		});
		this.selectionChip.mount();

		// Register Reading Mode post-processor (handles inline anchor highlights & right-margin icons)
		this.registerMarkdownPostProcessor(async (el, ctx) => {
			await this.readingView.postProcessSection(el, ctx);
		});

		// Register CodeMirror 6 extension for Live Preview / Edit Mode inline highlights (Desktop + Mobile)
		this.registerEditorExtension(
			createEditorHighlightsExtension({
				store: this.store,
				getSettings: () => this.settings,
				onPassiveFocusThread: (notePath, threadId) => {
					const visibleSidebar = this.findVisibleSidebarLeaf();
					if (visibleSidebar && visibleSidebar.view instanceof CommentsSidebarView) {
						void visibleSidebar.view.focusThread(notePath, threadId);
					}
				},
			})
		);

		// Register Comments Sidebar view (Desktop right sidedock + Mobile right drawer)
		this.registerView(
			VIEW_TYPE_COMMENTS,
			(leaf: WorkspaceLeaf) =>
				new CommentsSidebarView(leaf, {
					store: this.store,
					getAuthorName: () => this.getAuthorName(),
					onAddComment: (notePath) => this.openNewCommentModal(notePath),
					onOpenThreadModal: (notePath, threadId) =>
						this.openThreadDetailModal(notePath, threadId),
					onJumpToAnchor: (notePath, thread) => this.jumpToAnchor(notePath, thread),
				})
		);

		// Ribbon icon (Desktop + Mobile navigation drawer)
		this.addRibbonIcon("message-square", "Vault Comments", () => {
			void this.activateSidebarView();
		});

		// Settings tab
		this.addSettingTab(new VaultCommentsSettingTab(this.app, this));

		// Commands
		this.addCommand({
			id: "add-comment-selection",
			name: "Add comment on selection (or active note)",
			checkCallback: (checking) => {
				const active = this.getActiveMarkdownContext();
				if (!active) return false;
				if (!checking) {
					const selection =
						this.captureSelectionContext(active.view) ??
						this.selectionChip.getRecentSelection(active.notePath);
					this.selectionChip.clearRecentSelection();
					this.openNewCommentModal(active.notePath, selection ?? undefined);
				}
				return true;
			},
		});

		this.addCommand({
			id: "add-note-comment",
			name: "Add note-level comment",
			checkCallback: (checking) => {
				const active = this.getActiveMarkdownContext();
				if (!active) return false;
				if (!checking) {
					this.openNewCommentModal(active.notePath);
				}
				return true;
			},
		});

		this.addCommand({
			id: "open-comments-sidebar",
			name: "Open comments panel",
			callback: () => {
				void this.activateSidebarView();
			},
		});

		this.addCommand({
			id: "jump-next-comment",
			name: "Jump to next comment",
			checkCallback: (checking) => {
				const active = this.getActiveMarkdownContext();
				if (!active) return false;
				if (!checking) {
					void this.readingView.stepComment(active.view, 1);
				}
				return true;
			},
		});

		this.addCommand({
			id: "jump-prev-comment",
			name: "Jump to previous comment",
			checkCallback: (checking) => {
				const active = this.getActiveMarkdownContext();
				if (!active) return false;
				if (!checking) {
					void this.readingView.stepComment(active.view, -1);
				}
				return true;
			},
		});

		this.addCommand({
			id: "open-raw-comments-file",
			name: "Open raw .comments.md file for active note",
			checkCallback: (checking) => {
				const active = this.getActiveMarkdownContext();
				if (!active) return false;
				if (!checking) {
					void this.store.openRawCommentFile(active.notePath).then((opened) => {
						if (!opened) {
							new Notice("This note does not have a comments file yet.");
						}
					});
				}
				return true;
			},
		});

		// Editor context menu (Desktop right-click / mobile menu)
		this.registerEvent(
			this.app.workspace.on("editor-menu", (menu, editor, info) => {
				const file = info.file;
				if (!file || file.extension !== "md") return;
				const notePath = normalizeVaultPath(file.path);
				if (this.store.isCommentFile(notePath)) return;

				const selected = editor.getSelection().trim();
				menu.addItem((item) => {
					item
						.setTitle(selected ? "Add comment on selection" : "Add comment to note")
						.setIcon("message-square-plus")
						.onClick(() => {
							const selCtx = selected ? this.extractEditorSelectionContext(editor) : undefined;
							this.openNewCommentModal(notePath, selCtx ?? undefined);
						});
				});
			})
		);

		// Watch vault file events so synced or bot-authored edits immediately refresh open views
		this.registerEvent(
			this.app.vault.on("modify", (file: TAbstractFile) => {
				if (file instanceof TFile) {
					this.store.handleFileMutated(file.path);
				}
			})
		);
		this.registerEvent(
			this.app.vault.on("create", (file: TAbstractFile) => {
				if (file instanceof TFile) {
					this.store.handleFileMutated(file.path);
				}
			})
		);
		this.registerEvent(
			this.app.vault.on("delete", (file: TAbstractFile) => {
				if (file instanceof TFile) {
					this.store.handleFileMutated(file.path);
				}
			})
		);
		this.registerEvent(
			this.app.vault.on("rename", (file: TAbstractFile, oldPath: string) => {
				if (file instanceof TFile) {
					void this.store.handleVaultRename(file.path, oldPath);
				}
			})
		);

		// React to store changes by updating Reading Mode highlights, Live Preview highlights, and header badges
		this.unsubscribeStore = this.store.onChange((notePath) => {
			void this.readingView.refreshViewsForNote(notePath, true);
			this.refreshEditorHighlights(notePath);
			void this.updateHeaderBadgesForNote(notePath);
		});

		// Workspace lifecycle listeners
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				this.selectionChip.hide();
				if (leaf?.view instanceof MarkdownView && leaf.view.file) {
					this.ensureViewHeaderAction(leaf.view);
					const notePath = normalizeVaultPath(leaf.view.file.path);
					this.notifySidebarsActiveNote(notePath);
					void this.updateHeaderBadge(leaf.view);
					this.readingView.scheduleMarginSync(notePath);
				}
			})
		);

		this.registerEvent(
			this.app.workspace.on("file-open", (file) => {
				this.selectionChip.hide();
				if (file && file.extension === "md") {
					const notePath = normalizeVaultPath(file.path);
					this.notifySidebarsActiveNote(notePath);
					void this.updateHeaderBadgesForNote(notePath);
					this.readingView.scheduleMarginSync(notePath);
				}
			})
		);

		this.registerEvent(
			this.app.workspace.on("layout-change", () => {
				this.selectionChip.hide();
				this.decorateAllMarkdownViews();
				void this.readingView.refreshViewsForNote(undefined, false);
			})
		);

		this.app.workspace.onLayoutReady(() => {
			// Clear any negative cache entries recorded before Obsidian finished indexing the vault
			this.store.clearCache();
			this.decorateAllMarkdownViews();
			void this.readingView.refreshViewsForNote(undefined, true);
			this.refreshEditorHighlights();
		});
	}

	onunload(): void {
		if (this.unsubscribeStore) {
			this.unsubscribeStore();
			this.unsubscribeStore = null;
		}
		this.selectionChip?.destroy();
		this.readingView?.cleanup();

		// Remove injected header buttons cleanly
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) {
				const btn = this.headerButtons.get(leaf.view);
				if (btn) {
					btn.remove();
					this.headerButtons.delete(leaf.view);
				}
			}
		});
	}

	async loadSettings(): Promise<void> {
		const loaded = await this.loadData();
		this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded ?? {});
	}

	async saveSettings(options?: { clearCache?: boolean }): Promise<void> {
		await this.saveData(this.settings);
		if (options?.clearCache) {
			this.store.clearCache();
		}
		this.refreshAllViews();
	}

	private getDeviceLocalStorageKey(): string {
		const vaultName = this.app.vault.getName() || "default";
		return `vault-comments:local-author:${vaultName}`;
	}

	getDeviceLocalAuthor(): string {
		try {
			return window.localStorage.getItem(this.getDeviceLocalStorageKey())?.trim() ?? "";
		} catch {
			return "";
		}
	}

	setDeviceLocalAuthor(name: string): void {
		try {
			const key = this.getDeviceLocalStorageKey();
			if (name) {
				window.localStorage.setItem(key, name);
			} else {
				window.localStorage.removeItem(key);
			}
		} catch {
			// Ignore storage quota / privacy mode errors
		}
	}

	hasConfiguredAuthor(): boolean {
		if (this.settings.useDeviceLocalAuthor && this.getDeviceLocalAuthor()) {
			return true;
		}
		return Boolean(this.settings.authorName.trim());
	}

	getAuthorName(): string {
		if (this.settings.useDeviceLocalAuthor) {
			const local = this.getDeviceLocalAuthor();
			if (local) return local;
		}
		const synced = this.settings.authorName.trim();
		return synced || "Anonymous";
	}

	refreshAllViews(): void {
		void this.readingView.refreshViewsForNote(undefined, true);
		this.refreshEditorHighlights();
		void this.updateHeaderBadgesForNote();
		this.app.workspace.getLeavesOfType(VIEW_TYPE_COMMENTS).forEach((leaf) => {
			if (leaf.view instanceof CommentsSidebarView) {
				void leaf.view.render();
			}
		});
	}

	private refreshEditorHighlights(targetNotePath?: string): void {
		const normalizedTarget = targetNotePath ? normalizeVaultPath(targetNotePath) : null;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (!(leaf.view instanceof MarkdownView)) return;
			const file = leaf.view.file;
			if (!file || file.extension !== "md") return;
			if (normalizedTarget && normalizeVaultPath(file.path) !== normalizedTarget) return;

			const cm = (leaf.view.editor as unknown as CmDispatchHost | undefined)?.cm;
			try {
				cm?.dispatch?.({ effects: refreshEditorHighlightsEffect.of(undefined) });
			} catch {
				// Ignore if editor is not mounted
			}
		});
	}

	private decorateAllMarkdownViews(): void {
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) {
				this.ensureViewHeaderAction(leaf.view);
				void this.updateHeaderBadge(leaf.view);
			}
		});
	}

	private ensureViewHeaderAction(view: MarkdownView): void {
		if (this.headerButtons.has(view)) return;
		if (typeof view.addAction !== "function") return;

		const btn = view.addAction("message-square", "Vault Comments", () => {
			void this.toggleSidebarView(view.file ? normalizeVaultPath(view.file.path) : undefined);
		});
		btn.classList.add("vc-header-comments-btn");
		const badge = btn.createSpan({ cls: "vc-header-badge" });
		badge.style.display = "none";

		this.headerButtons.set(view, btn);
	}

	private async updateHeaderBadge(view: MarkdownView): Promise<void> {
		const btn = this.headerButtons.get(view);
		if (!btn) return;
		const badge = btn.querySelector<HTMLElement>(".vc-header-badge");
		if (!badge) return;

		const file = view.file;
		if (!file || file.extension !== "md") {
			badge.style.display = "none";
			btn.setAttribute("aria-label", "Vault Comments");
			return;
		}
		const notePath = normalizeVaultPath(file.path);
		if (this.store.isCommentFile(notePath)) {
			badge.style.display = "none";
			return;
		}

		const threads = await this.store.getThreadsForNote(notePath);
		if (!view.file || normalizeVaultPath(view.file.path) !== notePath) return;

		const openCount = threads.filter((t) => t.status === "open").length;
		if (openCount > 0) {
			badge.textContent = openCount > 99 ? "99+" : String(openCount);
			badge.style.display = "inline-flex";
			btn.setAttribute(
				"aria-label",
				`Vault Comments (${openCount} open)`
			);
		} else {
			badge.style.display = "none";
			btn.setAttribute("aria-label", "Vault Comments");
		}
	}

	private async updateHeaderBadgesForNote(targetNotePath?: string): Promise<void> {
		const normalizedTarget = targetNotePath ? normalizeVaultPath(targetNotePath) : null;
		const tasks: Promise<void>[] = [];
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (!(leaf.view instanceof MarkdownView)) return;
			const file = leaf.view.file;
			if (!file) return;
			if (!normalizedTarget || normalizeVaultPath(file.path) === normalizedTarget) {
				tasks.push(this.updateHeaderBadge(leaf.view));
			}
		});
		await Promise.all(tasks);
	}

	private getActiveMarkdownContext(): { view: MarkdownView; notePath: string } | null {
		const view = this.app.workspace.getActiveViewOfType(MarkdownView);
		if (!view || !view.file || view.file.extension !== "md") {
			return null;
		}
		const notePath = normalizeVaultPath(view.file.path);
		if (this.store.isCommentFile(notePath)) {
			return null;
		}
		return { view, notePath };
	}

	private captureSelectionContext(view: MarkdownView): CapturedSelectionContext | null {
		const mode = typeof view.getMode === "function" ? view.getMode() : "source";
		if (mode === "source") {
			return view.editor ? this.extractEditorSelectionContext(view.editor) : null;
		}

		// Reading Mode selection strictly scoped to this note's preview content
		return extractPreviewSelectionContext(view);
	}

	private extractEditorSelectionContext(editor: Editor): CapturedSelectionContext | null {
		const selected = editor.getSelection();
		const trimmed = selected.trim();
		if (!trimmed) return null;

		const from = editor.getCursor("from");
		const to = editor.getCursor("to");
		const fromLineText = editor.getLine(from.line) ?? "";
		const toLineText = editor.getLine(to.line) ?? "";

		const contextBefore = fromLineText
			.slice(Math.max(0, from.ch - 32), from.ch)
			.trim();
		const contextAfter = toLineText
			.slice(to.ch, Math.min(toLineText.length, to.ch + 32))
			.trim();

		// Find nearest preceding Markdown heading for human/bot context
		let heading: string | undefined;
		for (let line = from.line; line >= 0; line--) {
			const text = editor.getLine(line) ?? "";
			const m = text.match(/^#{1,6}\s+(.+?)\s*$/);
			if (m) {
				heading = m[1].trim();
				break;
			}
		}

		return {
			anchor: trimmed.replace(/\r?\n/g, " ").replace(/\s+/g, " "),
			contextBefore: contextBefore || undefined,
			contextAfter: contextAfter || undefined,
			heading,
		};
	}

	openNewCommentModal(notePath: string, selection?: CapturedSelectionContext): void {
		const normalized = normalizeVaultPath(notePath);
		if (this.store.isCommentFile(normalized)) {
			new Notice("Cannot comment on a .comments.md file.");
			return;
		}
		this.selectionChip.hide();

		const modal = new NewCommentModal(this.app, {
			notePath: normalized,
			authorName: this.getAuthorName(),
			hasConfiguredAuthor: this.hasConfiguredAuthor(),
			initialAnchor: selection?.anchor,
			contextBefore: selection?.contextBefore,
			contextAfter: selection?.contextAfter,
			heading: selection?.heading,
			onOpenSettings: () => this.openPluginSettings(),
			onSubmit: async (payload) => {
				await this.store.addThread(normalized, {
					author: this.getAuthorName(),
					body: payload.body,
					anchor: payload.anchor,
					contextBefore: payload.contextBefore,
					contextAfter: payload.contextAfter,
					heading: payload.heading,
				});
				new Notice("Comment added.");
			},
		});
		modal.open();
	}

	openThreadDetailModal(notePath: string, threadId: string): void {
		this.selectionChip.hide();
		const modal = new ThreadDetailModal(this.app, {
			notePath: normalizeVaultPath(notePath),
			threadId,
			store: this.store,
			getAuthorName: () => this.getAuthorName(),
			onOpenSidebar: () => {
				void this.activateSidebarView(notePath);
			},
		});
		modal.open();
	}

	/**
	 * Returns the Comments Sidebar leaf ONLY if it is genuinely open and visible on screen
	 * (accounts for Obsidian Mobile's off-screen right drawer and collapsed sidedocks).
	 */
	private findVisibleSidebarLeaf(): WorkspaceLeaf | null {
		const sidebarLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_COMMENTS);
		return (
			sidebarLeaves.find((leaf) => {
				const root = leaf.getRoot();
				if (root === this.app.workspace.rightSplit && this.app.workspace.rightSplit?.collapsed) {
					return false;
				}
				if (root === this.app.workspace.leftSplit && this.app.workspace.leftSplit?.collapsed) {
					return false;
				}
				const el = leaf.view.containerEl;
				if (!el || el.offsetParent === null) return false;
				const rect = el.getBoundingClientRect();
				return (
					rect.width > 120 &&
					rect.height > 120 &&
					rect.right > 20 &&
					rect.left < window.innerWidth - 20
				);
			}) ?? null
		);
	}

	/**
	 * Opens a thread when clicked from an inline highlight or right-margin icon:
	 * - On Mobile: opens the touch-friendly ThreadDetailModal directly (avoiding off-screen drawer traps).
	 * - On Desktop: focuses the thread in the Comments Sidebar (opening the sidebar if closed).
	 */
	openThread(notePath: string, threadId: string): void {
		const normalized = normalizeVaultPath(notePath);

		if (Platform.isMobile) {
			this.openThreadDetailModal(normalized, threadId);
			return;
		}

		const visibleSidebar = this.findVisibleSidebarLeaf();
		if (visibleSidebar && visibleSidebar.view instanceof CommentsSidebarView) {
			void visibleSidebar.view.focusThread(normalized, threadId);
			return;
		}

		// Desktop: open the Comments Sidebar beside the note and focus this thread
		void this.activateSidebarView(normalized).then(() => {
			const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_COMMENTS)[0];
			if (leaf && leaf.view instanceof CommentsSidebarView) {
				void leaf.view.focusThread(normalized, threadId);
			}
		});
	}

	jumpToAnchor(notePath: string, thread: CommentThread): void {
		const normalized = normalizeVaultPath(notePath);
		let targetView: MarkdownView | null = null;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (
				!targetView &&
				leaf.view instanceof MarkdownView &&
				leaf.view.file &&
				normalizeVaultPath(leaf.view.file.path) === normalized
			) {
				targetView = leaf.view;
			}
		});

		if (!targetView) return;
		const view: MarkdownView = targetView;
		const mode = typeof view.getMode === "function" ? view.getMode() : "source";
		this.readingView.setActiveNavThread(normalized, thread.id);

		// On Mobile, collapse the right drawer after jumping so the user immediately sees the note
		if (Platform.isMobile && this.app.workspace.rightSplit && !this.app.workspace.rightSplit.collapsed) {
			this.app.workspace.rightSplit.collapse();
		}

		// In Reading Mode, jump directly to mounted highlight or scroll Obsidian's virtualized preview to the line first
		if (mode === "preview") {
			const sizer = view.containerEl.querySelector<HTMLElement>(
				".markdown-preview-view .markdown-preview-sizer"
			);
			if (sizer && this.readingView.scrollToHighlight(sizer, thread.id)) {
				return;
			}

			if (thread.anchor && view.data && typeof view.previewMode?.applyScroll === "function") {
				const match = findAnchorInMarkdownSource(
					view.data,
					thread.anchor,
					thread.contextBefore,
					thread.contextAfter
				);
				if (match) {
					const line = offsetToLineNumber(view.data, match.start);
					view.previewMode.applyScroll(Math.max(0, line - 3));
					const tryHighlight = (retriesLeft: number) => {
						const liveSizer = view.containerEl.querySelector<HTMLElement>(
							".markdown-preview-view .markdown-preview-sizer"
						);
						if (!liveSizer) return;
						if (this.readingView.scrollToHighlight(liveSizer, thread.id)) {
							return;
						}
						if (retriesLeft > 0) {
							window.setTimeout(() => tryHighlight(retriesLeft - 1), 160);
						}
					};
					window.setTimeout(() => tryHighlight(2), 140);
					return;
				}
			}

			new Notice("Could not locate that quoted text in the note.");
			return;
		}

		// In Edit / Live Preview mode, locate the anchor using Markdown-aware + context-aware matching
		if (thread.anchor && view.editor) {
			const content = view.editor.getValue();
			const match = findAnchorInMarkdownSource(
				content,
				thread.anchor,
				thread.contextBefore,
				thread.contextAfter
			);
			if (match) {
				const from = view.editor.offsetToPos(match.start);
				const to = view.editor.offsetToPos(match.end);
				view.editor.setSelection(from, to);
				view.editor.scrollIntoView({ from, to }, true);
			} else {
				new Notice("Could not locate that quoted text in the note.");
			}
		}
	}

	async toggleSidebarView(notePath?: string): Promise<void> {
		const visible = this.findVisibleSidebarLeaf();
		if (visible) {
			const root = visible.getRoot();
			if (root === this.app.workspace.rightSplit && !this.app.workspace.rightSplit.collapsed) {
				this.app.workspace.rightSplit.collapse();
				return;
			}
		}
		await this.activateSidebarView(notePath);
	}

	async activateSidebarView(notePath?: string): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE_COMMENTS)[0] ?? null;
		let created = false;
		if (!leaf) {
			leaf = workspace.getRightLeaf(false);
			if (leaf) {
				created = true;
				await leaf.setViewState({ type: VIEW_TYPE_COMMENTS, active: true });
			}
		}
		if (leaf) {
			await workspace.revealLeaf(leaf);
			if (leaf.view instanceof CommentsSidebarView) {
				if (notePath) {
					leaf.view.setActiveNote(notePath);
				} else if (!created) {
					leaf.view.syncActiveNote();
					await leaf.view.render();
				}
			}
		}
	}

	private notifySidebarsActiveNote(notePath: string): void {
		this.app.workspace.getLeavesOfType(VIEW_TYPE_COMMENTS).forEach((leaf) => {
			if (leaf.view instanceof CommentsSidebarView) {
				leaf.view.setActiveNote(notePath);
			}
		});
	}

	private openPluginSettings(): void {
		const settingApi = (
			this.app as unknown as {
				setting?: { open: () => void; openTabById: (id: string) => void };
			}
		).setting;
		if (settingApi) {
			settingApi.open();
			settingApi.openTabById(this.manifest.id);
		}
	}
}
