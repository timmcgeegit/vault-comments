import type { CommentThread } from "./types";

export interface MatchRange {
	start: number;
	end: number;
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

function scoreContext(
	fullText: string,
	start: number,
	end: number,
	contextBefore?: string,
	contextAfter?: string
): number {
	let score = 0;
	if (contextBefore) {
		const needle = contextBefore.trim().toLowerCase();
		if (needle) {
			const beforeSlice = fullText
				.slice(Math.max(0, start - needle.length - 20), start)
				.toLowerCase();
			if (beforeSlice.includes(needle)) {
				score += 2;
			} else if (beforeSlice.endsWith(needle.slice(-Math.min(12, needle.length)))) {
				score += 1;
			}
		}
	}
	if (contextAfter) {
		const needle = contextAfter.trim().toLowerCase();
		if (needle) {
			const afterSlice = fullText
				.slice(end, Math.min(fullText.length, end + needle.length + 20))
				.toLowerCase();
			if (afterSlice.includes(needle)) {
				score += 2;
			} else if (afterSlice.startsWith(needle.slice(0, Math.min(12, needle.length)))) {
				score += 1;
			}
		}
	}
	return score;
}

/**
 * Finds the best character offset match for an anchor quote inside rendered text.
 * 1. Exact substring match (disambiguated by contextBefore/contextAfter when multiple matches exist).
 * 2. Whitespace-normalized match (handles soft line wraps and inline markup boundaries).
 */
export function findAnchorMatch(
	fullText: string,
	anchor: string,
	contextBefore?: string,
	contextAfter?: string
): MatchRange | null {
	const trimmedAnchor = anchor.trim();
	if (!trimmedAnchor || !fullText) {
		return null;
	}

	// Pass 1: exact matches
	const exactCandidates: MatchRange[] = [];
	let searchFrom = 0;
	while (searchFrom < fullText.length) {
		const idx = fullText.indexOf(trimmedAnchor, searchFrom);
		if (idx === -1) break;
		exactCandidates.push({ start: idx, end: idx + trimmedAnchor.length });
		searchFrom = idx + 1;
	}

	if (exactCandidates.length === 1) {
		return exactCandidates[0];
	}
	if (exactCandidates.length > 1) {
		let best = exactCandidates[0];
		let bestScore = -1;
		for (const candidate of exactCandidates) {
			const s = scoreContext(fullText, candidate.start, candidate.end, contextBefore, contextAfter);
			if (s > bestScore) {
				bestScore = s;
				best = candidate;
			}
		}
		return best;
	}

	// Pass 2: whitespace-normalized match
	const normText = normalizeWhitespaceWithMap(fullText);
	const normAnchor = normalizeWhitespaceWithMap(trimmedAnchor).normalized;
	if (!normAnchor) {
		return null;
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

	if (normCandidates.length === 0) {
		return null;
	}
	if (normCandidates.length === 1) {
		return normCandidates[0];
	}

	let best = normCandidates[0];
	let bestScore = -1;
	for (const candidate of normCandidates) {
		const s = scoreContext(fullText, candidate.start, candidate.end, contextBefore, contextAfter);
		if (s > bestScore) {
			bestScore = s;
			best = candidate;
		}
	}
	return best;
}

const SKIP_TAGS = new Set(["PRE", "CODE", "SCRIPT", "STYLE", "TEXTAREA", "INPUT", "BUTTON"]);

function shouldSkipElement(el: Element | null): boolean {
	let current: Element | null = el;
	while (current) {
		if (SKIP_TAGS.has(current.tagName)) return true;
		if (
			current.classList.contains("vc-reading-panel") ||
			current.classList.contains("vc-highlight") ||
			current.classList.contains("vc-anchor-badge") ||
			current.classList.contains("metadata-container") ||
			current.classList.contains("frontmatter") ||
			current.classList.contains("inline-title")
		) {
			return true;
		}
		current = current.parentElement;
	}
	return false;
}

/**
 * Unwraps any previously injected `.vc-highlight` marks and removes `.vc-anchor-badge` badges inside `rootEl`.
 */
export function clearHighlightsInElement(rootEl: HTMLElement): void {
	const badges = rootEl.querySelectorAll(".vc-anchor-badge");
	badges.forEach((badge) => badge.remove());

	const marks = rootEl.querySelectorAll("mark.vc-highlight");
	marks.forEach((mark) => {
		const parent = mark.parentNode;
		if (!parent) return;
		while (mark.firstChild) {
			parent.insertBefore(mark.firstChild, mark);
		}
		parent.removeChild(mark);
		parent.normalize();
	});
}

/**
 * Highlights the first matching occurrence of a thread's `anchor` inside `rootEl`
 * by wrapping exact text node slices in `<mark class="vc-highlight">`, even across inline formatting tags.
 */
export function highlightAnchorInElement(
	rootEl: HTMLElement,
	thread: CommentThread,
	onClick: (threadId: string) => void
): boolean {
	if (!thread.anchor || !thread.anchor.trim()) {
		return false;
	}

	// Avoid highlighting the same thread twice inside the same container
	if (rootEl.querySelector(`mark.vc-highlight[data-vc-thread-id="${CSS.escape(thread.id)}"]`)) {
		return true;
	}

	const textNodes: Array<{ node: Text; start: number; end: number }> = [];
	const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
	let offset = 0;
	let currentNode = walker.nextNode();
	while (currentNode) {
		const textNode = currentNode as Text;
		const val = textNode.nodeValue ?? "";
		if (val.length > 0 && !shouldSkipElement(textNode.parentElement)) {
			textNodes.push({
				node: textNode,
				start: offset,
				end: offset + val.length,
			});
			offset += val.length;
		}
		currentNode = walker.nextNode();
	}

	if (textNodes.length === 0) {
		return false;
	}

	const fullText = textNodes.map((entry) => entry.node.nodeValue ?? "").join("");
	const match = findAnchorMatch(fullText, thread.anchor, thread.contextBefore, thread.contextAfter);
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

	if (lastMark && lastMark.parentNode) {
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
		lastMark.parentNode.insertBefore(badge, lastMark.nextSibling);
	}

	return true;
}
