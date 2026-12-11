import {
	type App,
	Component,
	MarkdownRenderer,
	Modal,
	Notice,
	Platform,
} from "obsidian";
import { authorColorIndex, authorInitials, formatDisplayTime } from "./format";
import type { CommentStore } from "./store";
import type { CommentThread } from "./types";

/**
 * Keeps a modal strictly inside `window.visualViewport` on Obsidian Mobile
 * so its actions and reply buttons stay visible above the iOS/Android virtual keyboard.
 */
function attachMobileKeyboardFit(containerEl: HTMLElement, modalEl: HTMLElement): () => void {
	modalEl.addClass("vc-modal-root");
	if (!Platform.isMobile) {
		return () => {
			modalEl.removeClass("vc-modal-root");
		};
	}

	containerEl.addClass("vc-mobile-modal-container");

	const sync = () => {
		const vv = window.visualViewport;
		const vpHeight = vv ? vv.height : window.innerHeight;
		const vpTop = vv ? vv.offsetTop : 0;
		const topPad = Math.max(12, Math.round(vpTop + 10));
		const maxH = Math.max(180, Math.floor(vpHeight - 24));
		containerEl.style.top = `${Math.max(0, Math.round(vpTop))}px`;
		containerEl.style.height = `${Math.floor(vpHeight)}px`;
		containerEl.style.paddingTop = `${topPad}px`;
		containerEl.style.paddingBottom = "12px";
		modalEl.style.maxHeight = `${maxH}px`;
	};

	sync();
	const t1 = window.setTimeout(sync, 120);
	const t2 = window.setTimeout(sync, 350);

	window.visualViewport?.addEventListener("resize", sync);
	window.visualViewport?.addEventListener("scroll", sync);
	window.addEventListener("resize", sync);

	return () => {
		window.clearTimeout(t1);
		window.clearTimeout(t2);
		window.visualViewport?.removeEventListener("resize", sync);
		window.visualViewport?.removeEventListener("scroll", sync);
		window.removeEventListener("resize", sync);
		containerEl.removeClass("vc-mobile-modal-container");
		containerEl.style.top = "";
		containerEl.style.height = "";
		containerEl.style.paddingTop = "";
		containerEl.style.paddingBottom = "";
		modalEl.style.maxHeight = "";
		modalEl.removeClass("vc-modal-root");
	};
}

export interface NewCommentModalOptions {
	notePath: string;
	authorName: string;
	hasConfiguredAuthor: boolean;
	initialAnchor?: string;
	contextBefore?: string;
	contextAfter?: string;
	heading?: string;
	onOpenSettings: () => void;
	onSubmit: (payload: {
		body: string;
		anchor?: string;
		contextBefore?: string;
		contextAfter?: string;
		heading?: string;
	}) => Promise<void>;
}

export class NewCommentModal extends Modal {
	private options: NewCommentModalOptions;
	private anchorValue: string;
	private bodyValue = "";
	private submitting = false;
	private cleanupMobileFit: (() => void) | null = null;

	constructor(app: App, options: NewCommentModalOptions) {
		super(app);
		this.options = options;
		this.anchorValue = options.initialAnchor?.trim() ?? "";
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("vc-modal");
		this.cleanupMobileFit = attachMobileKeyboardFit(this.containerEl, this.modalEl);

		let submitBtn!: HTMLButtonElement;
		let textarea!: HTMLTextAreaElement;

		const doSubmit = async () => {
			if (this.submitting) return;
			const trimmed = this.bodyValue.trim();
			if (!trimmed) {
				new Notice("Please enter a comment before saving.");
				textarea?.focus();
				return;
			}
			this.submitting = true;
			submitBtn.disabled = true;
			submitBtn.textContent = "Saving...";
			try {
				await this.options.onSubmit({
					body: trimmed,
					anchor: this.anchorValue || undefined,
					contextBefore: this.anchorValue ? this.options.contextBefore : undefined,
					contextAfter: this.anchorValue ? this.options.contextAfter : undefined,
					heading: this.options.heading,
				});
				this.close();
			} catch (err) {
				console.error("[Vault Comments] Failed saving comment:", err);
				new Notice("Could not save comment. Check console for details.");
				this.submitting = false;
				submitBtn.disabled = false;
				submitBtn.textContent = Platform.isMobile ? "Save" : "Add comment";
			}
		};

		if (Platform.isMobile) {
			this.modalEl.addClass("vc-hide-close-btn");
			// Native iOS/Android sheet header: Cancel + Save stay pinned at the top, never behind the keyboard
			const mobileHeader = contentEl.createDiv({ cls: "vc-modal-mobile-header" });
			const cancelBtn = mobileHeader.createEl("button", {
				text: "Cancel",
				cls: "vc-btn-sm",
				attr: { type: "button" },
			});
			cancelBtn.addEventListener("click", () => this.close());

			mobileHeader.createEl("h3", {
				text: this.anchorValue ? "Add comment" : "Note comment",
				cls: "vc-modal-title",
			});

			submitBtn = mobileHeader.createEl("button", {
				text: "Save",
				cls: "mod-cta vc-btn-sm",
				attr: { type: "button" },
			});
			submitBtn.addEventListener("click", () => {
				void doSubmit();
			});
		} else {
			contentEl.createEl("h3", {
				text: this.anchorValue ? "Add comment on selection" : "Add comment",
				cls: "vc-modal-title",
			});
		}

		const metaRow = contentEl.createDiv({ cls: "vc-modal-meta" });
		const authorPill = metaRow.createSpan({ cls: "vc-author-inline" });
		const avatar = authorPill.createSpan({
			cls: `vc-avatar vc-avatar-c${authorColorIndex(this.options.authorName)}`,
			text: authorInitials(this.options.authorName),
		});
		avatar.setAttribute("aria-hidden", "true");
		authorPill.createSpan({ text: `Commenting as ${this.options.authorName}` });

		if (!this.options.hasConfiguredAuthor) {
			const setBtn = metaRow.createEl("button", {
				text: "Set your name",
				cls: "vc-link-btn",
				attr: { type: "button" },
			});
			setBtn.addEventListener("click", () => {
				this.close();
				this.options.onOpenSettings();
			});
		}

		// Anchor quote preview (if selected text was captured)
		if (this.anchorValue) {
			const quoteWrap = contentEl.createDiv({ cls: "vc-modal-anchor" });
			const quoteHeader = quoteWrap.createDiv({ cls: "vc-modal-anchor-header" });
			quoteHeader.createSpan({ text: "Quoted text", cls: "vc-modal-anchor-label" });
			const clearBtn = quoteHeader.createEl("button", {
				text: "Make note-level",
				cls: "vc-link-btn",
				attr: { type: "button" },
			});
			const quoteBlock = quoteWrap.createEl("blockquote", {
				text: this.anchorValue,
				cls: "vc-quote-preview",
			});
			clearBtn.addEventListener("click", () => {
				this.anchorValue = "";
				quoteWrap.remove();
			});
			void quoteBlock;
		}

		textarea = contentEl.createEl("textarea", {
			cls: "vc-textarea",
			attr: {
				rows: Platform.isMobile ? "3" : "4",
				placeholder: "Write a comment (Markdown and [[wikilinks]] supported)...",
			},
		});

		textarea.addEventListener("input", () => {
			this.bodyValue = textarea.value;
		});

		textarea.addEventListener("keydown", (evt) => {
			if ((evt.metaKey || evt.ctrlKey) && evt.key === "Enter") {
				evt.preventDefault();
				void doSubmit();
			}
		});

		if (!Platform.isMobile) {
			const actions = contentEl.createDiv({ cls: "vc-modal-actions" });
			actions.createSpan({
				text: "Tip: Ctrl/Cmd + Enter to post",
				cls: "vc-hint-text",
			});

			const btnGroup = actions.createDiv({ cls: "vc-btn-group" });
			const cancelBtn = btnGroup.createEl("button", {
				text: "Cancel",
				attr: { type: "button" },
			});
			cancelBtn.addEventListener("click", () => this.close());

			submitBtn = btnGroup.createEl("button", {
				text: "Add comment",
				cls: "mod-cta",
				attr: { type: "button" },
			});
			submitBtn.addEventListener("click", () => {
				void doSubmit();
			});
		}

		window.setTimeout(() => textarea.focus(), 20);
	}

	onClose(): void {
		this.modalEl.removeClass("vc-hide-close-btn");
		if (this.cleanupMobileFit) {
			this.cleanupMobileFit();
			this.cleanupMobileFit = null;
		}
		this.contentEl.empty();
	}
}

export interface ThreadDetailModalOptions {
	notePath: string;
	threadId: string;
	store: CommentStore;
	getAuthorName: () => string;
	onOpenSidebar?: () => void;
}

export class ThreadDetailModal extends Modal {
	private options: ThreadDetailModalOptions;
	private renderComponent: Component | null = null;
	private unsubscribeStore: (() => void) | null = null;
	private confirmDeleteThread = false;
	private renderSeq = 0;
	private replyDraft = "";
	private cleanupMobileFit: (() => void) | null = null;

	constructor(app: App, options: ThreadDetailModalOptions) {
		super(app);
		this.options = options;
	}

	onOpen(): void {
		this.contentEl.addClass("vc-modal", "vc-thread-modal");
		this.cleanupMobileFit = attachMobileKeyboardFit(this.containerEl, this.modalEl);
		this.unsubscribeStore = this.options.store.onChange((changedPath) => {
			if (changedPath === this.options.notePath) {
				void this.renderThread();
			}
		});
		void this.renderThread();
	}

	onClose(): void {
		this.renderSeq += 1;
		if (this.cleanupMobileFit) {
			this.cleanupMobileFit();
			this.cleanupMobileFit = null;
		}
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

	private async renderThread(): Promise<void> {
		const seq = ++this.renderSeq;
		const existingInput = this.contentEl.querySelector<HTMLTextAreaElement>(".vc-reply-textarea");
		if (existingInput) {
			this.replyDraft = existingInput.value;
		}

		const threads = await this.options.store.getThreadsForNote(this.options.notePath);
		if (this.renderSeq !== seq) {
			return;
		}

		const thread: CommentThread | undefined = threads.find((t) => t.id === this.options.threadId);
		const staging = document.createElement("div");
		staging.dataset.vcCommentRender = "true";
		const comp = new Component();
		comp.load();

		try {
			if (!thread) {
				staging.createEl("p", {
					text: "This comment thread no longer exists.",
					cls: "vc-empty-state",
				});
			} else {
				// Header
				const header = staging.createDiv({ cls: "vc-thread-modal-header" });
				const titleWrap = header.createDiv({ cls: "vc-thread-modal-title-wrap" });
				titleWrap.createSpan({
					text: thread.status === "resolved" ? "Resolved" : "Open",
					cls: `vc-status-pill vc-status-${thread.status}`,
				});
				titleWrap.createSpan({
					text: thread.id,
					cls: "vc-thread-id",
				});

				const headerActions = header.createDiv({ cls: "vc-btn-group" });
				const toggleStatusBtn = headerActions.createEl("button", {
					text: thread.status === "resolved" ? "Reopen" : "Resolve",
					cls: "vc-btn-sm",
					attr: { type: "button" },
				});
				toggleStatusBtn.addEventListener("click", () => {
					const nextStatus = thread.status === "resolved" ? "open" : "resolved";
					void this.options.store.setThreadStatus(
						this.options.notePath,
						thread.id,
						nextStatus,
						this.options.getAuthorName()
					);
				});

				if (this.options.onOpenSidebar) {
					const allBtn = headerActions.createEl("button", {
						text: "All comments",
						cls: "vc-btn-sm",
						attr: { type: "button", title: "Open all comments in sidebar" },
					});
					allBtn.addEventListener("click", () => {
						this.close();
						this.options.onOpenSidebar?.();
					});
				}

				const openFileBtn = headerActions.createEl("button", {
					text: "Raw file",
					cls: "vc-btn-sm",
					attr: { type: "button", title: "Open the plain-text .comments.md file" },
				});
				openFileBtn.addEventListener("click", async () => {
					this.close();
					await this.options.store.openRawCommentFile(this.options.notePath);
				});

				if (thread.anchor) {
					staging.createEl("blockquote", {
						text: thread.anchor,
						cls: "vc-quote-preview",
					});
				}

				if (thread.heading) {
					staging.createDiv({
						text: `Section: ${thread.heading}`,
						cls: "vc-thread-heading-ref",
					});
				}

				// Messages list
				const messagesEl = staging.createDiv({ cls: "vc-messages-list" });
				for (let i = 0; i < thread.messages.length; i++) {
					const msg = thread.messages[i];
					const msgEl = messagesEl.createDiv({ cls: "vc-message" });
					const msgHeader = msgEl.createDiv({ cls: "vc-message-header" });

					const authorGroup = msgHeader.createDiv({ cls: "vc-author-inline" });
					authorGroup.createSpan({
						cls: `vc-avatar vc-avatar-c${authorColorIndex(msg.author)}`,
						text: authorInitials(msg.author),
					});
					authorGroup.createSpan({ text: msg.author, cls: "vc-author-name" });

					const rightMeta = msgHeader.createDiv({ cls: "vc-message-meta" });
					rightMeta.createSpan({
						text: msg.timestamp ? formatDisplayTime(msg.timestamp) : "",
						cls: "vc-timestamp",
						attr: { title: msg.timestamp || "" },
					});

					const delMsgBtn = rightMeta.createEl("button", {
						text: "×",
						cls: "vc-icon-btn vc-danger-subtle",
						attr: { type: "button", title: "Delete this message", "aria-label": "Delete message" },
					});
					delMsgBtn.addEventListener("click", () => {
						void this.options.store.deleteMessage(this.options.notePath, thread.id, i);
					});

					const bodyEl = msgEl.createDiv({ cls: "vc-message-body markdown-rendered" });
					bodyEl.dataset.vcCommentRender = "true";
					await MarkdownRenderer.render(
						this.app,
						msg.body || "_(empty comment)_",
						bodyEl,
						this.options.notePath,
						comp
					);
					if (this.renderSeq !== seq) {
						comp.unload();
						return;
					}
				}

				// Reply composer
				const composer = staging.createDiv({ cls: "vc-reply-box" });
				const replyInput = composer.createEl("textarea", {
					cls: "vc-textarea vc-reply-textarea",
					attr: {
						rows: "2",
						placeholder: `Reply as ${this.options.getAuthorName()}...`,
					},
				});
				replyInput.value = this.replyDraft;
				replyInput.addEventListener("input", () => {
					this.replyDraft = replyInput.value;
				});

				const submitReply = async () => {
					const text = replyInput.value.trim();
					if (!text) return;
					replyBtn.disabled = true;
					this.replyDraft = "";
					try {
						await this.options.store.addReply(
							this.options.notePath,
							thread.id,
							this.options.getAuthorName(),
							text
						);
					} catch (err) {
						console.error("[Vault Comments] Failed saving reply:", err);
						new Notice("Could not save reply. Check console for details.");
						this.replyDraft = text;
						replyBtn.disabled = false;
					}
				};

				replyInput.addEventListener("keydown", (evt) => {
					if ((evt.metaKey || evt.ctrlKey) && evt.key === "Enter") {
						evt.preventDefault();
						void submitReply();
					}
				});

				const footer = composer.createDiv({ cls: "vc-modal-actions" });
				const deleteBtn = footer.createEl("button", {
					text: this.confirmDeleteThread ? "Confirm delete thread" : "Delete thread",
					cls: "vc-btn-sm vc-danger-btn",
					attr: { type: "button" },
				});
				deleteBtn.addEventListener("click", async () => {
					if (!this.confirmDeleteThread) {
						this.confirmDeleteThread = true;
						deleteBtn.textContent = "Confirm delete thread";
						return;
					}
					await this.options.store.deleteThread(this.options.notePath, thread.id);
					this.close();
				});

				const replyBtn = footer.createEl("button", {
					text: "Reply",
					cls: "mod-cta vc-btn-sm",
					attr: { type: "button" },
				});
				replyBtn.addEventListener("click", () => {
					void submitReply();
				});
			}

			if (this.renderSeq !== seq) {
				comp.unload();
				return;
			}

			this.unloadRenderComponent();
			this.renderComponent = comp;
			this.contentEl.empty();
			while (staging.firstChild) {
				this.contentEl.appendChild(staging.firstChild);
			}
		} catch (err) {
			comp.unload();
			throw err;
		}
	}
}
