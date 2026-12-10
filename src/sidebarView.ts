import {
	Component,
	ItemView,
	MarkdownRenderer,
	MarkdownView,
	Notice,
	type WorkspaceLeaf,
} from "obsidian";
import { authorColorIndex, authorInitials, formatDisplayTime } from "./format";
import { normalizeVaultPath } from "./paths";
import type { CommentStore } from "./store";
import type { CommentThread } from "./types";

export const VIEW_TYPE_COMMENTS = "vault-comments-sidebar";

type FilterMode = "open" | "resolved" | "all";

export interface SidebarViewCallbacks {
	store: CommentStore;
	getAuthorName: () => string;
	onAddComment: (notePath: string) => void;
	onOpenThreadModal: (notePath: string, threadId: string) => void;
	onJumpToAnchor: (notePath: string, thread: CommentThread) => void;
}

export class CommentsSidebarView extends ItemView {
	private callbacks: SidebarViewCallbacks;
	private currentNotePath: string | null = null;
	private filter: FilterMode = "open";
	private focusedThreadId: string | null = null;
	private renderComponent: Component | null = null;
	private unsubscribeStore: (() => void) | null = null;
	private confirmDeleteId: string | null = null;
	private renderSeq = 0;
	private replyDrafts = new Map<string, string>();

	constructor(leaf: WorkspaceLeaf, callbacks: SidebarViewCallbacks) {
		super(leaf);
		this.callbacks = callbacks;
	}

	getViewType(): string {
		return VIEW_TYPE_COMMENTS;
	}

	getDisplayText(): string {
		return "Comments";
	}

	getIcon(): string {
		return "message-square";
	}

	async onOpen(): Promise<void> {
		this.unsubscribeStore = this.callbacks.store.onChange((changedPath) => {
			if (this.currentNotePath && changedPath === this.currentNotePath) {
				void this.render();
			}
		});

		this.syncActiveNote();
		await this.render();
	}

	async onClose(): Promise<void> {
		this.renderSeq += 1;
		if (this.unsubscribeStore) {
			this.unsubscribeStore();
			this.unsubscribeStore = null;
		}
		this.unloadRenderComponent();
		this.contentEl.empty();
	}

	private unloadRenderComponent(): void {
		if (this.renderComponent) {
			this.renderComponent.unload();
			this.renderComponent = null;
		}
	}

	setActiveNote(notePath: string | null): void {
		if (!notePath) return;
		const normalized = normalizeVaultPath(notePath);
		if (this.callbacks.store.isCommentFile(normalized)) {
			return;
		}
		if (normalized !== this.currentNotePath) {
			this.currentNotePath = normalized;
			this.focusedThreadId = null;
			this.confirmDeleteId = null;
			void this.render();
		}
	}

	syncActiveNote(): void {
		const activeFile = this.app.workspace.getActiveFile();
		if (activeFile && activeFile.extension === "md") {
			const normalized = normalizeVaultPath(activeFile.path);
			if (!this.callbacks.store.isCommentFile(normalized)) {
				this.currentNotePath = normalized;
				return;
			}
		}
		// Fallback: find any open MarkdownView
		let found: string | null = null;
		this.app.workspace.iterateAllLeaves((leaf) => {
			if (!found && leaf.view instanceof MarkdownView && leaf.view.file) {
				const p = normalizeVaultPath(leaf.view.file.path);
				if (!this.callbacks.store.isCommentFile(p)) {
					found = p;
				}
			}
		});
		if (found) {
			this.currentNotePath = found;
		}
	}

	async focusThread(notePath: string, threadId: string): Promise<void> {
		const normalized = normalizeVaultPath(notePath);
		this.currentNotePath = normalized;
		this.focusedThreadId = threadId;

		const threads = await this.callbacks.store.getThreadsForNote(normalized);
		const target = threads.find((t) => t.id === threadId);
		if (target) {
			if (target.status === "resolved" && this.filter === "open") {
				this.filter = "all";
			} else if (target.status === "open" && this.filter === "resolved") {
				this.filter = "open";
			}
		}

		await this.render();

		const escaped = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(threadId) : threadId;
		const card = this.contentEl.querySelector<HTMLElement>(
			`.vc-thread-card[data-vc-thread-id="${escaped}"]`
		);
		if (card) {
			card.scrollIntoView({ behavior: "smooth", block: "nearest" });
			card.classList.add("vc-card-pulse");
			window.setTimeout(() => card.classList.remove("vc-card-pulse"), 1400);
		}
	}

	private captureCurrentDrafts(): void {
		if (!this.currentNotePath) return;
		const cards = this.contentEl.querySelectorAll<HTMLElement>(".vc-thread-card[data-vc-thread-id]");
		cards.forEach((card) => {
			const threadId = card.dataset.vcThreadId;
			const textarea = card.querySelector<HTMLTextAreaElement>(".vc-reply-textarea");
			if (threadId && textarea) {
				const key = `${this.currentNotePath}::${threadId}`;
				if (textarea.value) {
					this.replyDrafts.set(key, textarea.value);
				} else {
					this.replyDrafts.delete(key);
				}
			}
		});
	}

	async render(): Promise<void> {
		const seq = ++this.renderSeq;
		this.captureCurrentDrafts();

		const { contentEl } = this;
		contentEl.addClass("vc-sidebar");

		const notePath = this.currentNotePath;
		const threads = notePath ? await this.callbacks.store.getThreadsForNote(notePath) : [];
		if (this.renderSeq !== seq) {
			return;
		}

		const staging = document.createElement("div");
		staging.dataset.vcCommentRender = "true";
		const comp = new Component();
		comp.load();

		try {
			const header = staging.createDiv({ cls: "vc-sidebar-header" });
			const titleRow = header.createDiv({ cls: "vc-sidebar-title-row" });
			const noteLabel = notePath
				? notePath.split("/").pop()?.replace(/\.md$/i, "") ?? notePath
				: "No note selected";
			titleRow.createDiv({
				text: noteLabel,
				cls: "vc-sidebar-note-title",
				attr: { title: notePath ?? "" },
			});

			if (!notePath) {
				staging.createDiv({
					text: "Open a Markdown note to view or add comments.",
					cls: "vc-empty-state",
				});
			} else {
				const openCount = threads.filter((t) => t.status === "open").length;
				const resolvedCount = threads.filter((t) => t.status === "resolved").length;

				const headerButtons = titleRow.createDiv({ cls: "vc-btn-group" });
				const newBtn = headerButtons.createEl("button", {
					text: "+ Add",
					cls: "vc-btn-xs mod-cta",
					attr: { type: "button" },
				});
				newBtn.addEventListener("click", () => {
					this.callbacks.onAddComment(notePath);
				});

				if (threads.length > 0) {
					const fileBtn = headerButtons.createEl("button", {
						text: "File",
						cls: "vc-btn-xs",
						attr: { type: "button", title: "Open plain-text .comments.md file" },
					});
					fileBtn.addEventListener("click", () => {
						void this.callbacks.store.openRawCommentFile(notePath);
					});
				}

				// Filter tabs
				const filterBar = header.createDiv({ cls: "vc-filter-tabs" });
				const tabs: Array<{ key: FilterMode; label: string }> = [
					{ key: "open", label: `Open (${openCount})` },
					{ key: "resolved", label: `Resolved (${resolvedCount})` },
					{ key: "all", label: `All (${threads.length})` },
				];
				for (const tab of tabs) {
					const btn = filterBar.createEl("button", {
						text: tab.label,
						cls: `vc-filter-tab ${this.filter === tab.key ? "is-active" : ""}`,
						attr: { type: "button" },
					});
					btn.addEventListener("click", () => {
						this.filter = tab.key;
						void this.render();
					});
				}

				// Author footer / hint
				const authorBar = header.createDiv({ cls: "vc-sidebar-author" });
				authorBar.createSpan({ text: `Commenting as ${this.callbacks.getAuthorName()}` });

				const filtered = threads.filter((t) => {
					if (this.filter === "open") return t.status === "open";
					if (this.filter === "resolved") return t.status === "resolved";
					return true;
				});

				const listEl = staging.createDiv({ cls: "vc-sidebar-list" });
				if (filtered.length === 0) {
					listEl.createDiv({
						text:
							threads.length === 0
								? "No comments on this note yet. Click + Add or select text to start a thread."
								: `No ${this.filter} comment threads.`,
						cls: "vc-empty-state",
					});
				} else {
					for (const thread of filtered) {
						await this.renderThreadCard(listEl, notePath, thread, comp);
						if (this.renderSeq !== seq) {
							comp.unload();
							return;
						}
					}
				}
			}

			if (this.renderSeq !== seq) {
				comp.unload();
				return;
			}

			this.unloadRenderComponent();
			this.renderComponent = comp;
			contentEl.empty();
			while (staging.firstChild) {
				contentEl.appendChild(staging.firstChild);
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
		comp: Component
	): Promise<void> {
		const isFocused = this.focusedThreadId === thread.id;
		const card = container.createDiv({
			cls: `vc-thread-card vc-thread-${thread.status} ${isFocused ? "vc-card-focused" : ""}`,
		});
		card.dataset.vcThreadId = thread.id;

		const header = card.createDiv({ cls: "vc-thread-card-header" });
		const left = header.createDiv({ cls: "vc-thread-card-title" });
		left.createSpan({
			text: thread.status === "resolved" ? "Resolved" : "Open",
			cls: `vc-status-pill vc-status-${thread.status}`,
		});
		left.createSpan({ text: thread.id, cls: "vc-thread-id" });

		const actions = header.createDiv({ cls: "vc-btn-group" });
		const statusBtn = actions.createEl("button", {
			text: thread.status === "resolved" ? "Reopen" : "Resolve",
			cls: "vc-btn-xs",
			attr: { type: "button" },
		});
		statusBtn.addEventListener("click", () => {
			const nextStatus = thread.status === "resolved" ? "open" : "resolved";
			void this.callbacks.store.setThreadStatus(
				notePath,
				thread.id,
				nextStatus,
				this.callbacks.getAuthorName()
			);
		});

		const deleteBtn = actions.createEl("button", {
			text: this.confirmDeleteId === thread.id ? "Confirm" : "×",
			cls: `vc-btn-xs ${this.confirmDeleteId === thread.id ? "vc-danger-btn" : "vc-danger-subtle"}`,
			attr: { type: "button", title: "Delete thread" },
		});
		deleteBtn.addEventListener("click", () => {
			if (this.confirmDeleteId !== thread.id) {
				this.confirmDeleteId = thread.id;
				void this.render();
				return;
			}
			this.confirmDeleteId = null;
			void this.callbacks.store.deleteThread(notePath, thread.id);
		});

		if (thread.anchor) {
			const quoteBtn = card.createEl("button", {
				cls: "vc-quote-btn",
				attr: { type: "button", title: "Jump to anchored text" },
			});
			quoteBtn.createEl("blockquote", {
				text: thread.anchor,
				cls: "vc-quote-preview",
			});
			quoteBtn.addEventListener("click", () => {
				this.callbacks.onJumpToAnchor(notePath, thread);
			});
		}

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

		// Inline reply box for open threads
		if (thread.status === "open") {
			const draftKey = `${notePath}::${thread.id}`;
			const replyBox = card.createDiv({ cls: "vc-reply-box" });
			const input = replyBox.createEl("textarea", {
				cls: "vc-textarea vc-reply-textarea",
				attr: {
					rows: "2",
					placeholder: "Write a reply...",
				},
			});
			input.value = this.replyDrafts.get(draftKey) ?? "";
			input.addEventListener("input", () => {
				if (input.value) {
					this.replyDrafts.set(draftKey, input.value);
				} else {
					this.replyDrafts.delete(draftKey);
				}
			});

			const submit = async () => {
				const text = input.value.trim();
				if (!text) return;
				replyBtn.disabled = true;
				this.replyDrafts.delete(draftKey);
				try {
					await this.callbacks.store.addReply(
						notePath,
						thread.id,
						this.callbacks.getAuthorName(),
						text
					);
				} catch (err) {
					console.error("[Vault Comments] Failed saving reply:", err);
					new Notice("Could not save reply. Check console for details.");
					this.replyDrafts.set(draftKey, text);
					replyBtn.disabled = false;
				}
			};

			input.addEventListener("keydown", (evt) => {
				if ((evt.metaKey || evt.ctrlKey) && evt.key === "Enter") {
					evt.preventDefault();
					void submit();
				}
			});

			const replyActions = replyBox.createDiv({ cls: "vc-reply-actions" });
			const replyBtn = replyActions.createEl("button", {
				text: "Reply",
				cls: "vc-btn-xs mod-cta",
				attr: { type: "button" },
			});
			replyBtn.addEventListener("click", () => {
				void submit();
			});
		}
	}
}
