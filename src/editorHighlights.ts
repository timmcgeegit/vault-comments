import { type Extension, type Range, StateEffect } from "@codemirror/state";
import {
	Decoration,
	type DecorationSet,
	EditorView,
	ViewPlugin,
	type ViewUpdate,
} from "@codemirror/view";
import { editorInfoField } from "obsidian";
import { findAnchorInMarkdownSource } from "./anchor";
import { normalizeVaultPath } from "./paths";
import type { CommentStore } from "./store";
import type { CommentThread, VaultCommentsSettings } from "./types";

export const refreshEditorHighlightsEffect = StateEffect.define<void>();

export interface EditorHighlightsDeps {
	store: CommentStore;
	getSettings: () => VaultCommentsSettings;
	onPassiveFocusThread: (notePath: string, threadId: string) => void;
}

/**
 * Finds the first visible anchored thread covering the given character offset in raw Markdown source.
 */
export function findThreadAtMarkdownOffset(
	threads: CommentThread[],
	markdown: string,
	offset: number,
	includeResolved: boolean
): CommentThread | null {
	for (const thread of threads) {
		if (!thread.anchor?.trim()) continue;
		if (thread.status === "resolved" && !includeResolved) continue;
		const match = findAnchorInMarkdownSource(
			markdown,
			thread.anchor,
			thread.contextBefore,
			thread.contextAfter
		);
		if (match && offset >= match.start && offset <= match.end) {
			return thread;
		}
	}
	return null;
}

/**
 * CodeMirror 6 extension that renders lightweight inline highlights for anchored comments
 * in Live Preview / Edit Mode on both Desktop and Mobile — with zero widget DOM injection.
 */
export function createEditorHighlightsExtension(deps: EditorHighlightsDeps): Extension {
	const plugin = ViewPlugin.fromClass(
		class {
			decorations: DecorationSet;
			private lastNotePath: string | null = null;
			private loadingPaths = new Set<string>();
			private destroyed = false;

			constructor(view: EditorView) {
				this.decorations = this.buildDecorations(view);
			}

			destroy(): void {
				this.destroyed = true;
			}

			update(update: ViewUpdate): void {
				const notePath = this.getNotePath(update.view);
				const hasRefreshEffect = update.transactions.some((tr) =>
					tr.effects.some((ef) => ef.is(refreshEditorHighlightsEffect))
				);

				if (update.docChanged || hasRefreshEffect || notePath !== this.lastNotePath) {
					this.decorations = this.buildDecorations(update.view);
				}
			}

			private getNotePath(view: EditorView): string | null {
				const info = view.state.field(editorInfoField, false);
				const file = info?.file;
				if (!file || file.extension !== "md") return null;
				return normalizeVaultPath(file.path);
			}

			private buildDecorations(view: EditorView): DecorationSet {
				const notePath = this.getNotePath(view);
				this.lastNotePath = notePath;

				const settings = deps.getSettings();
				if (!settings.highlightAnchors || !notePath || deps.store.isCommentFile(notePath)) {
					return Decoration.none;
				}

				const cached = deps.store.getCachedThreads(notePath);
				if (cached === undefined) {
					if (!this.loadingPaths.has(notePath)) {
						this.loadingPaths.add(notePath);
						void deps.store.getThreadsForNote(notePath).then(() => {
							this.loadingPaths.delete(notePath);
							if (!this.destroyed && this.getNotePath(view) === notePath) {
								try {
									view.dispatch({ effects: refreshEditorHighlightsEffect.of(undefined) });
								} catch {
									// View may have been detached during async load
								}
							}
						});
					}
					return Decoration.none;
				}

				if (cached.length === 0) {
					return Decoration.none;
				}

				const docText = view.state.doc.toString();
				const docLen = docText.length;
				const ranges: Array<Range<Decoration>> = [];

				for (const thread of cached) {
					if (!thread.anchor?.trim()) continue;
					if (thread.status === "resolved" && !settings.showResolvedByDefault) continue;

					const match = findAnchorInMarkdownSource(
						docText,
						thread.anchor,
						thread.contextBefore,
						thread.contextAfter
					);
					if (!match) continue;

					const from = Math.max(0, Math.min(docLen, match.start));
					const to = Math.max(from, Math.min(docLen, match.end));
					if (to <= from) continue;

					const statusClass =
						thread.status === "resolved" ? "vc-highlight-resolved" : "vc-highlight-open";
					ranges.push(
						Decoration.mark({
							class: `vc-cm-highlight ${statusClass}`,
							attributes: {
								"data-vc-thread-id": thread.id,
							},
						}).range(from, to)
					);
				}

				return ranges.length > 0 ? Decoration.set(ranges, true) : Decoration.none;
			}
		},
		{
			decorations: (v) => v.decorations,
		}
	);

	const clickHandler = EditorView.domEventHandlers({
		click(evt, view) {
			const target = evt.target as HTMLElement | null;
			const markEl = target?.closest<HTMLElement>(".vc-cm-highlight[data-vc-thread-id]");
			if (!markEl) return false;
			const threadId = markEl.dataset.vcThreadId;
			if (!threadId) return false;

			// Only passively focus on simple clicks (not drag selections)
			const mainSel = view.state.selection.main;
			if (!mainSel.empty) return false;

			const info = view.state.field(editorInfoField, false);
			const file = info?.file;
			if (!file || file.extension !== "md") return false;
			deps.onPassiveFocusThread(normalizeVaultPath(file.path), threadId);
			return false;
		},
	});

	return [plugin, clickHandler];
}
