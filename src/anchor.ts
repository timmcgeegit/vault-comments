import type { CommentThread } from "./types";

export interface MatchRange {
	start: number;
	end: number;
}

export interface FindAnchorOptions {
	/**
	 * When true (e.g., matching inside a single Reading Mode section),
	 * if contextBefore or contextAfter is provided and surrounding text exists in `fullText`,
	 * require a positive context score so repeated phrases aren't highlighted in the wrong section.
	 */
	requireContextMatch?: boolean;
}

/**
 * Strips common inline/prefix Markdown syntax so anchors captured from raw Edit Mode
 * (e.g. `**bold**`, `[[Page|alias]]`, `[label](url)`, `` `code` ``) still match rendered Reading Mode text.
 */
export function stripMarkdownForAnchor(text: string): string {
	let out = text;
	// Escaped punctuation (e.g. \* \_ \[ \])
	out = out.replace(/\\([\\`*_{}[\]()#+\-.!|>~])/g, "$1");
	// Images: ![alt](url) -> alt
	out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
	// Links: [text](url) -> text
	out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
	// Embedded wikilinks: ![[Target|Alias]] or ![[Target]]
	out = out.replace(/!\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2");
	out = out.replace(/!\[\[([^\]]+)\]\]/g, "$1");
	// Wikilinks: [[Target|Alias]] -> Alias, [[Target]] -> Target
	out = out.replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2");
	out = out.replace(/\[\[([^\]]+)\]\]/g, "$1");
	// Inline code: `code` -> code
	out = out.replace(/`+([^`]+)`+/g, "$1");
	// Bold / italic / strikethrough / Obsidian highlight
	out = out.replace(/\*\*\*([\s\S]+?)\*\*\*/g, "$1");
	out = out.replace(/\*\*([\s\S]+?)\*\*/g, "$1");
	out = out.replace(/~~([\s\S]+?)~~/g, "$1");
	out = out.replace(/==([\s\S]+?)==/g, "$1");
	out = out.replace(/\*([^*\n]+?)\*/g, "$1");
	// Underscore emphasis only at word boundaries so snake_case identifiers stay intact
	out = out.replace(/(^|[^\w])__([\s\S]+?)__(?=$|[^\w])/g, "$1$2");
	out = out.replace(/(^|[^\w])_([^_\n]+?)_(?=$|[^\w])/g, "$1$2");
	// Leading heading / blockquote / list markers at line starts
	out = out.replace(/^(?:\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+))/gm, "");
	return out.trim();
}

/**
 * Collapses runs of whitespace into single spaces while keeping a character-index map
 * back to the original string so highlights align cleanly even across wrapped Markdown lines.
 */
export function normalizeWhitespaceWithMap(text: string): {
	normalized: string;
	indexMap: number[];
} {
	const chars: string[] = [];
	const indexMap: number[] = [];
	let prevSpace = false;

	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (/\s/.test(ch)) {
			if (!prevSpace && chars.length > 0) {
				chars.push(" ");
				indexMap.push(i);
				prevSpace = true;
			}
		} else {
			chars.push(ch);
			indexMap.push(i);
			prevSpace = false;
		}
	}

	// Trim trailing single space if present
	if (chars.length > 0 && chars[chars.length - 1] === " ") {
		chars.pop();
		indexMap.pop();
	}

	return {
		normalized: chars.join(""),
		indexMap,
	};
}

function scoreSingleContextSide(slice: string, rawNeedle: string, side: "before" | "after"): number {
	const candidates = [rawNeedle.trim()];
	const stripped = stripMarkdownForAnchor(rawNeedle);
	if (stripped && stripped !== candidates[0]) {
		candidates.push(stripped);
	}

	const normSlice = normalizeWhitespaceWithMap(slice).normalized.toLowerCase();
	let best = 0;
	for (const candidate of candidates) {
		const needle = normalizeWhitespaceWithMap(candidate).normalized.toLowerCase();
		if (!needle) continue;
		if (normSlice.includes(needle)) {
			best = Math.max(best, 2);
		} else if (side === "before") {
			const tail = needle.slice(-Math.min(12, needle.length));
			if (tail.length >= 3 && normSlice.endsWith(tail)) {
				best = Math.max(best, 1);
			}
		} else {
			const head = needle.slice(0, Math.min(12, needle.length));
			if (head.length >= 3 && normSlice.startsWith(head)) {
				best = Math.max(best, 1);
			}
		}
	}
	return best;
}

function scoreContext(
	fullText: string,
	start: number,
	end: number,
	contextBefore?: string,
	contextAfter?: string
): number {
	let score = 0;
	if (contextBefore?.trim()) {
		const windowLen = Math.max(contextBefore.length + 24, 48);
		const beforeSlice = fullText.slice(Math.max(0, start - windowLen), start);
		score += scoreSingleContextSide(beforeSlice, contextBefore, "before");
	}
	if (contextAfter?.trim()) {
		const windowLen = Math.max(contextAfter.length + 24, 48);
		const afterSlice = fullText.slice(end, Math.min(fullText.length, end + windowLen));
		score += scoreSingleContextSide(afterSlice, contextAfter, "after");
	}
	return score;
}

function collectCandidates(fullText: string, needle: string): MatchRange[] {
	const trimmed = needle.trim();
	if (!trimmed) return [];

	// Exact matches
	const exactCandidates: MatchRange[] = [];
	let searchFrom = 0;
	while (searchFrom < fullText.length) {
		const idx = fullText.indexOf(trimmed, searchFrom);
		if (idx === -1) break;
		exactCandidates.push({ start: idx, end: idx + trimmed.length });
		searchFrom = idx + 1;
	}
	if (exactCandidates.length > 0) {
		return exactCandidates;
	}

	// Whitespace-normalized matches
	const normText = normalizeWhitespaceWithMap(fullText);
	const normAnchor = normalizeWhitespaceWithMap(trimmed).normalized;
	if (!normAnchor) {
		return [];
	}

	const normCandidates: MatchRange[] = [];
	let normFrom = 0;
	while (normFrom < normText.normalized.length) {
		const idx = normText.normalized.indexOf(normAnchor, normFrom);
		if (idx === -1) break;
		const origStart = normText.indexMap[idx];
		const origEnd = normText.indexMap[idx + normAnchor.length - 1] + 1;
		normCandidates.push({ start: origStart, end: origEnd });
		normFrom = idx + 1;
	}
	return normCandidates;
}

/**
 * Finds the best character offset match for an anchor quote inside rendered text.
 * 1. Exact substring match (disambiguated by contextBefore/contextAfter when multiple matches exist).
 * 2. Whitespace-normalized match (handles soft line wraps and inline markup boundaries).
 * 3. Markdown-stripped fallback (handles anchors captured from raw Edit Mode syntax like `**bold**` or `[[Page|alias]]`).
 */
export function findAnchorMatch(
	fullText: string,
	anchor: string,
	contextBefore?: string,
	contextAfter?: string,
	options?: FindAnchorOptions
): MatchRange | null {
	const trimmedAnchor = anchor.trim();
	if (!trimmedAnchor || !fullText) {
		return null;
	}

	let candidates = collectCandidates(fullText, trimmedAnchor);
	if (candidates.length === 0) {
		const stripped = stripMarkdownForAnchor(trimmedAnchor);
		if (stripped && stripped !== trimmedAnchor) {
			candidates = collectCandidates(fullText, stripped);
		}
	}

	if (candidates.length === 0) {
		return null;
	}

	const hasBefore = Boolean(contextBefore?.trim());
	const hasAfter = Boolean(contextAfter?.trim());

	if (candidates.length === 1) {
		const only = candidates[0];
		if (options?.requireContextMatch && (hasBefore || hasAfter)) {
			const hasSurroundingBefore = hasBefore && fullText.slice(0, only.start).trim().length > 0;
			const hasSurroundingAfter = hasAfter && fullText.slice(only.end).trim().length > 0;
			if (hasSurroundingBefore || hasSurroundingAfter) {
				const s = scoreContext(fullText, only.start, only.end, contextBefore, contextAfter);
				if (s <= 0) {
					return null;
				}
			}
		}
		return only;
	}

	let best = candidates[0];
	let bestScore = -1;
	for (const candidate of candidates) {
		const s = scoreContext(fullText, candidate.start, candidate.end, contextBefore, contextAfter);
		if (s > bestScore) {
			bestScore = s;
			best = candidate;
		}
	}

	if (options?.requireContextMatch && (hasBefore || hasAfter) && bestScore <= 0) {
		return null;
	}

	return best;
}

const SKIP_TAGS = new Set(["PRE", "SCRIPT", "STYLE", "TEXTAREA", "INPUT", "BUTTON", "SVG", "MATH"]);

const BLOCK_TAGS = new Set([
	"ADDRESS",
	"ARTICLE",
	"ASIDE",
	"BLOCKQUOTE",
	"DD",
	"DIV",
	"DL",
	"DT",
	"FIGCAPTION",
	"FIGURE",
	"FOOTER",
	"H1",
	"H2",
	"H3",
	"H4",
	"H5",
	"H6",
	"HEADER",
	"HR",
	"LI",
	"MAIN",
	"NAV",
	"OL",
	"P",
	"PRE",
	"SECTION",
	"TABLE",
	"TBODY",
	"TD",
	"TFOOT",
	"TH",
	"THEAD",
	"TR",
	"UL",
]);

function getNearestBlockAncestor(el: Element | null, stopAt: HTMLElement): Element | null {
	let current: Element | null = el;
	while (current && current !== stopAt) {
		if (BLOCK_TAGS.has(current.tagName)) {
			return current;
		}
		current = current.parentElement;
	}
	return stopAt;
}

function shouldSkipElement(el: Element | null): boolean {
	let current: Element | null = el;
	while (current) {
		if (SKIP_TAGS.has(current.tagName)) return true;
		if (
			current.hasAttribute("data-vc-comment-render") ||
			current.classList.contains("vc-reading-panel") ||
			current.classList.contains("vc-sidebar") ||
			current.classList.contains("vc-modal") ||
			current.classList.contains("vc-anchor-badge") ||
			current.classList.contains("metadata-container") ||
			current.classList.contains("frontmatter") ||
			current.classList.contains("frontmatter-container") ||
			current.classList.contains("inline-title") ||
			current.classList.contains("mod-header") ||
			current.classList.contains("mod-footer") ||
			current.classList.contains("embedded-backlinks") ||
			current.classList.contains("markdown-embed") ||
			current.classList.contains("collapse-indicator") ||
			current.classList.contains("heading-collapse-indicator") ||
			current.classList.contains("copy-code-button") ||
			current.classList.contains("cm-editor")
		) {
			return true;
		}
		current = current.parentElement;
	}
	return false;
}

/**
 * Unwraps any previously injected `.vc-highlight` marks (including nested marks)
 * and removes `.vc-anchor-badge` badges inside `rootEl`.
 */
export function clearHighlightsInElement(rootEl: HTMLElement): void {
	const badges = rootEl.querySelectorAll(".vc-anchor-badge");
	badges.forEach((badge) => badge.remove());

	const normalizedParents = new Set<Node>();
	let mark = rootEl.querySelector("mark.vc-highlight");
	while (mark) {
		const parent = mark.parentNode;
		if (!parent) {
			mark.remove();
		} else {
			while (mark.firstChild) {
				parent.insertBefore(mark.firstChild, mark);
			}
			parent.removeChild(mark);
			normalizedParents.add(parent);
		}
		mark = rootEl.querySelector("mark.vc-highlight");
	}
	for (const parent of normalizedParents) {
		parent.normalize();
	}
}

export interface HighlightOptions {
	requireContextMatch?: boolean;
}

/**
 * Highlights the best matching occurrence of a thread's `anchor` inside `rootEl`
 * by wrapping exact text node slices in `<mark class="vc-highlight">`, even across inline formatting tags.
 */
export function highlightAnchorInElement(
	rootEl: HTMLElement,
	thread: CommentThread,
	onClick: (threadId: string) => void,
	options?: HighlightOptions
): boolean {
	if (!thread.anchor || !thread.anchor.trim()) {
		return false;
	}

	const escapedId = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(thread.id) : thread.id;
	const scope = rootEl.closest(".markdown-preview-sizer") ?? rootEl;

	// Avoid highlighting the same thread twice inside the same document/container
	if (scope.querySelector(`mark.vc-highlight[data-vc-thread-id="${escapedId}"]`)) {
		return true;
	}

	const textNodes: Array<{ node: Text; start: number; end: number }> = [];
	const parts: string[] = [];
	const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
	let offset = 0;
	let lastBlock: Element | null = null;
	let currentNode = walker.nextNode();
	while (currentNode) {
		const textNode = currentNode as Text;
		const val = textNode.nodeValue ?? "";
		if (val.length > 0 && !shouldSkipElement(textNode.parentElement)) {
			const block = getNearestBlockAncestor(textNode.parentElement, rootEl);
			if (lastBlock !== null && block !== lastBlock) {
				parts.push("\n");
				offset += 1;
			}
			lastBlock = block;
			textNodes.push({
				node: textNode,
				start: offset,
				end: offset + val.length,
			});
			parts.push(val);
			offset += val.length;
		}
		currentNode = walker.nextNode();
	}

	if (textNodes.length === 0) {
		return false;
	}

	const fullText = parts.join("");
	const match = findAnchorMatch(
		fullText,
		thread.anchor,
		thread.contextBefore,
		thread.contextAfter,
		{ requireContextMatch: options?.requireContextMatch }
	);
	if (!match) {
		return false;
	}

	const affected = textNodes.filter((entry) => entry.end > match.start && entry.start < match.end);
	if (affected.length === 0) {
		return false;
	}

	const statusClass = thread.status === "resolved" ? "vc-highlight-resolved" : "vc-highlight-open";
	const firstAuthor = thread.messages[0]?.author ?? "Comment";
	const count = thread.messages.length;
	const tooltip = `${firstAuthor} (${count} ${count === 1 ? "comment" : "comments"}) — click to open`;

	let lastMark: HTMLElement | null = null;

	// Iterate in reverse so splitting text nodes doesn't invalidate earlier entries
	for (let i = affected.length - 1; i >= 0; i--) {
		const entry = affected[i];
		const localStart = Math.max(0, match.start - entry.start);
		const localEnd = Math.min(entry.node.length, match.end - entry.start);
		if (localStart >= localEnd) continue;

		let targetNode = entry.node;
		if (localEnd < targetNode.length) {
			targetNode.splitText(localEnd);
		}
		if (localStart > 0) {
			targetNode = targetNode.splitText(localStart);
		}

		const mark = document.createElement("mark");
		mark.className = `vc-highlight ${statusClass}`;
		mark.dataset.vcThreadId = thread.id;
		mark.setAttribute("role", "button");
		mark.setAttribute("tabindex", "0");
		mark.setAttribute("aria-label", tooltip);
		mark.title = tooltip;

		const parent = targetNode.parentNode;
		if (!parent) continue;
		parent.insertBefore(mark, targetNode);
		mark.appendChild(targetNode);

		mark.addEventListener("click", (evt) => {
			// Do not hijack drag-to-select across highlighted text
			if (window.getSelection()?.toString().trim()) {
				return;
			}
			evt.preventDefault();
			evt.stopPropagation();
			onClick(thread.id);
		});
		mark.addEventListener("keydown", (evt) => {
			if (evt.key === "Enter" || evt.key === " ") {
				evt.preventDefault();
				evt.stopPropagation();
				onClick(thread.id);
			}
		});

		if (lastMark === null) {
			lastMark = mark;
		}
	}

	if (lastMark) {
		// Never nest an interactive <button> inside an <a> link; place the badge after the link instead
		const anchorTarget: Element = lastMark.closest("a") ?? lastMark;
		if (anchorTarget.parentNode) {
			const badge = document.createElement("button");
			badge.type = "button";
			badge.className = `vc-anchor-badge ${statusClass}`;
			badge.dataset.vcThreadId = thread.id;
			badge.textContent = count > 1 ? `💬 ${count}` : "💬";
			badge.title = tooltip;
			badge.setAttribute("aria-label", tooltip);
			badge.addEventListener("click", (evt) => {
				evt.preventDefault();
				evt.stopPropagation();
				onClick(thread.id);
			});
			anchorTarget.parentNode.insertBefore(badge, anchorTarget.nextSibling);
		}
	}

	return true;
}
