import {
	type Editor,
	MarkdownView,
	Notice,
	Plugin,
	TAbstractFile,
	TFile,
	type WorkspaceLeaf,
} from "obsidian";
import { findAnchorInMarkdownSource, offsetToLineNumber } from "./anchor";
import { NewCommentModal, ThreadDetailModal } from "./modals";
import { normalizeVaultPath } from "./paths";
import {
	ReadingViewController,
	extractPreviewSelectionContext,
} from "./readingView";
import { VaultCommentsSettingTab } from "./settings";
import { CommentsSidebarView, VIEW_TYPE_COMMENTS } from "./sidebarView";
import { CommentStore } from "./store";
import {
	DEFAULT_SETTINGS,
	type CommentThread,
	type VaultCommentsSettings,
} from "./types";

interface SelectionContext {
	anchor: string;
	contextBefore?: string;
	contextAfter?: string;
	heading?: string;
}

export default class VaultCommentsPlugin extends Plugin {
	settings: VaultCommentsSettings = { ...DEFAULT_SETTINGS };
	store!: CommentStore;
	readingView!: ReadingViewController;

	private headerButtons = new WeakMap<MarkdownView, HTMLElement>();
	private unsubscribeStore: (() => void) | null = null;

	async onload(): Promise<void> {
		await this.loadSettings();

		this.store = new CommentStore(this.app, () => this.settings);

		this.readingView = new ReadingViewController(this.app, this.store, {
			getSettings: () => this.settings,
			getAuthorName: () => this.getAuthorName(),
			onOpenThread: (notePath, threadId) => this.openThread(notePath, threadId),
			onAddCommentFromReading: (notePath, selection) =>
				this.openNewCommentModal(notePath, selection),
			onOpenSidebar: () => {
				void this.activateSidebarView();
			},
			onJumpToAnchor: (notePath, thread) => this.jumpToAnchor(notePath, thread),
		});

		// Register Reading Mode post-processor (handles inline anchor highlights across scrolled sections)
		this.registerMarkdownPostProcessor(async (el, ctx) => {
			await this.readingView.postProcessSection(el, ctx);
		});

		// Register Comments Sidebar view (Desktop + Mobile right drawer)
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
					const selection = this.captureSelectionContext(active.view);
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

		// Editor context menu (Right-click / Mobile selection menu)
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

		// React to store changes by updating open Reading Mode views
		this.unsubscribeStore = this.store.onChange((notePath) => {
			void this.readingView.refreshViewsForNote(notePath, true);
		});

		// Workspace lifecycle listeners for Reading Mode banner, sidebar sync, and view header action
		this.registerEvent(
			this.app.workspace.on("active-leaf-change", (leaf) => {
				if (leaf?.view instanceof MarkdownView && leaf.view.file) {
					this.ensureViewHeaderAction(leaf.view);
					const notePath = normalizeVaultPath(leaf.view.file.path);
					this.notifySidebarsActiveNote(notePath);
					this.readingView.schedulePanelRefresh(notePath);
				}
			})
		);

		this.registerEvent(
			this.app.workspace.on("file-open", (file) => {
				if (file && file.extension === "md") {
					const notePath = normalizeVaultPath(file.path);
					this.notifySidebarsActiveNote(notePath);
					this.readingView.schedulePanelRefresh(notePath);
				}
			})
		);

		this.registerEvent(
			this.app.workspace.on("layout-change", () => {
				this.decorateAllMarkdownViews();
				void this.readingView.refreshViewsForNote(undefined, false);
			})
		);

		this.app.workspace.onLayoutReady(() => {
			// Clear any negative cache entries recorded before Obsidian finished indexing the vault
			this.store.clearCache();
			this.decorateAllMarkdownViews();
			void this.readingView.refreshViewsForNote(undefined, true, true);
		});
	}

	onunload(): void {
		if (this.unsubscribeStore) {
			this.unsubscribeStore();
			this.unsubscribeStore = null;
		}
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
		void this.readingView.refreshViewsForNote(undefined, true, true);
		this.app.workspace.getLeavesOfType(VIEW_TYPE_COMMENTS).forEach((leaf) => {
			if (leaf.view instanceof CommentsSidebarView) {
				void leaf.view.render();
			}
		});
	}

	private decorateAllMarkdownViews(): void {
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (leaf.view instanceof MarkdownView) {
				this.ensureViewHeaderAction(leaf.view);
			}
		});
	}

	private ensureViewHeaderAction(view: MarkdownView): void {
		if (this.headerButtons.has(view)) return;
		if (typeof view.addAction !== "function") return;

		let pendingSelection: SelectionContext | null = null;
		const btn = view.addAction("message-square-plus", "Add comment", () => {
			const file = view.file;
			if (!file || file.extension !== "md") return;
			const notePath = normalizeVaultPath(file.path);
			if (this.store.isCommentFile(notePath)) {
				new Notice("Cannot add comments to a .comments.md file.");
				return;
			}
			const selection = pendingSelection ?? this.captureSelectionContext(view);
			pendingSelection = null;
			this.openNewCommentModal(notePath, selection ?? undefined);
		});

		// Capture selection before clicking the header button clears Reading Mode DOM selection
		const captureBeforeClick = () => {
			const sel = this.captureSelectionContext(view);
			if (sel) {
				pendingSelection = sel;
			}
		};
		btn.addEventListener("pointerdown", captureBeforeClick);
		btn.addEventListener("mousedown", captureBeforeClick);
		btn.addEventListener("touchstart", captureBeforeClick, { passive: true });

		this.headerButtons.set(view, btn);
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

	private captureSelectionContext(view: MarkdownView): SelectionContext | null {
		const mode = typeof view.getMode === "function" ? view.getMode() : "source";
		if (mode === "source") {
			return view.editor ? this.extractEditorSelectionContext(view.editor) : null;
		}

		// Reading Mode selection strictly scoped to this note's preview content
		return extractPreviewSelectionContext(view);
	}

	private extractEditorSelectionContext(editor: Editor): SelectionContext | null {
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

	openNewCommentModal(notePath: string, selection?: SelectionContext): void {
		const normalized = normalizeVaultPath(notePath);
		if (this.store.isCommentFile(normalized)) {
			new Notice("Cannot comment on a .comments.md file.");
			return;
		}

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
		const modal = new ThreadDetailModal(this.app, {
			notePath: normalizeVaultPath(notePath),
			threadId,
			store: this.store,
			getAuthorName: () => this.getAuthorName(),
		});
		modal.open();
	}

	/**
	 * Opens a thread when clicked from an inline highlight or Reading Mode card:
	 * - If the Comments Sidebar is already open and visible on desktop, focuses the thread there.
	 * - Otherwise opens the mobile-friendly ThreadDetailModal directly.
	 */
	openThread(notePath: string, threadId: string): void {
		const normalized = normalizeVaultPath(notePath);
		const sidebarLeaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_COMMENTS);
		const visibleSidebar = sidebarLeaves.find((leaf) => {
			const el = leaf.view.containerEl;
			return el && el.offsetParent !== null && el.getBoundingClientRect().width > 120;
		});

		if (visibleSidebar && visibleSidebar.view instanceof CommentsSidebarView) {
			void visibleSidebar.view.focusThread(normalized, threadId);
			return;
		}

		this.openThreadDetailModal(normalized, threadId);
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
					// Once Obsidian mounts & highlights the scrolled-in section, center and pulse it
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

	async activateSidebarView(): Promise<void> {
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
			if (!created && leaf.view instanceof CommentsSidebarView) {
				leaf.view.syncActiveNote();
				await leaf.view.render();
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
