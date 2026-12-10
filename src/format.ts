import {
	SCHEMA_VERSION,
	type CommentDocument,
	type CommentMessage,
	type CommentStatus,
	type CommentThread,
} from "./types.ts";

const THREAD_HEADING_RE =
	/^##\s+Thread(?:\s+`?([A-Za-z0-9_.-]+)`?)?(?:\s*[·|]\s*(open|resolved))?\s*$/i;

// Supports:
//   ### Tim | 2026-12-08T19:45:00Z
//   ### Tim | 2026-12-08T19:45:00Z | m-1
//   ### **Tim** · `2026-12-08T19:45:00Z`
//   ### Digi | 2026-12-08 19:45
const MESSAGE_HEADING_RE =
	/^###\s+(.+?)\s*[|·]\s*`?(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?)`?(?:\s*[|·]\s*`?([A-Za-z0-9_.-]+)`?)?\s*$/;

const META_LINE_RE = /^-\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$/;

const FENCE_RE = /^(\s*)(`{3,}|~{3,})/;

function sanitizeSingleLine(value: string): string {
	return value.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}

function unquoteYamlScalar(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
		try {
			const parsed = JSON.parse(trimmed);
			if (typeof parsed === "string") {
				return parsed;
			}
		} catch {
			// Fall back to simple quote stripping for non-JSON YAML double-quoted strings
		}
		return trimmed.slice(1, -1);
	}
	if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
		return trimmed.slice(1, -1).replace(/''/g, "'");
	}
	return trimmed;
}

function cleanAuthorLabel(raw: string): string {
	return raw
		.trim()
		.replace(/^\*\*(.+)\*\*$/, "$1")
		.replace(/^__(.+)__$/, "$1")
		.replace(/^`(.+)`$/, "$1")
		.trim();
}

function stripTrailingThreadSeparator(body: string): string {
	// Trim trailing blank lines, then remove a trailing standalone `---` separator if present.
	const lines = body.split("\n");
	while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
		lines.pop();
	}
	if (lines.length > 0 && /^---+\s*$/.test(lines[lines.length - 1])) {
		lines.pop();
		while (lines.length > 0 && lines[lines.length - 1].trim() === "") {
			lines.pop();
		}
	}
	while (lines.length > 0 && lines[0].trim() === "") {
		lines.shift();
	}
	return lines.join("\n");
}

function makeFallbackThreadId(index: number): string {
	return `c-imported-${index + 1}`;
}

/**
 * Generates a compact, human- and git-friendly thread ID like `c-20261208-a3f9`.
 */
export function generateThreadId(now: Date = new Date()): string {
	const y = now.getUTCFullYear();
	const m = String(now.getUTCMonth() + 1).padStart(2, "0");
	const d = String(now.getUTCDate()).padStart(2, "0");
	const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
	let suffix = "";
	for (let i = 0; i < 4; i++) {
		suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
	}
	return `c-${y}${m}${d}-${suffix}`;
}

/**
 * Returns an ISO 8601 UTC timestamp rounded to seconds (`2026-12-08T19:45:00Z`).
 */
export function nowIsoTimestamp(now: Date = new Date()): string {
	return now.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Deterministic 0..7 color bucket for an author name (for subtle avatar badges).
 */
export function authorColorIndex(author: string): number {
	let hash = 0;
	const normalized = author.trim().toLowerCase();
	for (let i = 0; i < normalized.length; i++) {
		hash = (hash * 31 + normalized.charCodeAt(i)) | 0;
	}
	return Math.abs(hash) % 8;
}

/**
 * Extracts 1-2 character initials from an author name.
 */
export function authorInitials(author: string): string {
	const parts = author.trim().split(/[\s_-]+/).filter(Boolean);
	if (parts.length === 0) return "?";
	if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
	return (parts[0][0] + parts[1][0]).toUpperCase();
}

/**
 * Formats an ISO timestamp into a compact human-readable label.
 */
export function formatDisplayTime(iso: string, now: Date = new Date()): string {
	const parsed = Date.parse(iso);
	if (Number.isNaN(parsed)) {
		return iso;
	}
	const diffMs = now.getTime() - parsed;
	const diffSec = Math.floor(diffMs / 1000);
	if (diffSec >= 0 && diffSec < 60) return "just now";
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin >= 1 && diffMin < 60) return `${diffMin}m ago`;
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr >= 1 && diffHr < 24) return `${diffHr}h ago`;
	const diffDay = Math.floor(diffHr / 24);
	if (diffDay >= 1 && diffDay < 7) return `${diffDay}d ago`;

	const date = new Date(parsed);
	const sameYear = date.getUTCFullYear() === now.getUTCFullYear();
	try {
		return new Intl.DateTimeFormat(undefined, {
			month: "short",
			day: "numeric",
			...(sameYear ? {} : { year: "numeric" }),
		}).format(date);
	} catch {
		return iso.slice(0, 10);
	}
}

/**
 * Parses a plain-text `.comments.md` file into a structured CommentDocument.
 * Tolerant of hand-written and bot-written variations, and preserves unknown frontmatter & thread metadata keys.
 */
export function parseCommentDocument(raw: string, fallbackTarget = ""): CommentDocument {
	const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const lines = normalized.split("\n");

	let schema = SCHEMA_VERSION;
	let target = fallbackTarget;
	const extraFrontmatter: Record<string, string> = {};

	let cursor = 0;

	// Optional YAML frontmatter at top of file
	if (lines.length > 0 && lines[0].trim() === "---") {
		let fmEnd = -1;
		for (let i = 1; i < lines.length; i++) {
			if (lines[i].trim() === "---") {
				fmEnd = i;
				break;
			}
		}
		if (fmEnd !== -1) {
			for (let i = 1; i < fmEnd; i++) {
				const line = lines[i].trim();
				if (!line || line.startsWith("#")) continue;
				const colonIdx = line.indexOf(":");
				if (colonIdx === -1) continue;
				const key = line.slice(0, colonIdx).trim();
				const val = unquoteYamlScalar(line.slice(colonIdx + 1));
				if (key === "schema") {
					if (val) schema = val;
				} else if (key === "target") {
					if (val) target = val;
				} else if (key) {
					extraFrontmatter[key] = val;
				}
			}
			cursor = fmEnd + 1;
		}
	}

	const threads: CommentThread[] = [];
	let currentThread: CommentThread | null = null;
	let currentMessage: CommentMessage | null = null;
	let currentMessageLines: string[] = [];
	let inMetadataBlock = false;
	let quoteAnchorLines: string[] = [];

	let activeFenceChar: string | null = null;
	let activeFenceLen = 0;

	const flushMessage = () => {
		if (currentThread && currentMessage) {
			currentMessage.body = stripTrailingThreadSeparator(currentMessageLines.join("\n"));
			currentThread.messages.push(currentMessage);
		}
		currentMessage = null;
		currentMessageLines = [];
	};

	const flushThread = () => {
		flushMessage();
		if (currentThread) {
			if (!currentThread.anchor && quoteAnchorLines.length > 0) {
				currentThread.anchor = sanitizeSingleLine(quoteAnchorLines.join(" "));
			}
			threads.push(currentThread);
		}
		currentThread = null;
		inMetadataBlock = false;
		quoteAnchorLines = [];
	};

	for (let i = cursor; i < lines.length; i++) {
		const line = lines[i];

		// Track fenced code blocks so headings inside code snippets don't split threads/messages
		const fenceMatch = line.match(FENCE_RE);
		if (fenceMatch) {
			const marker = fenceMatch[2];
			const ch = marker[0];
			if (activeFenceChar === null) {
				activeFenceChar = ch;
				activeFenceLen = marker.length;
			} else if (activeFenceChar === ch && marker.length >= activeFenceLen && line.trim().length === marker.length) {
				activeFenceChar = null;
				activeFenceLen = 0;
			}
			if (currentMessage) {
				currentMessageLines.push(line);
			}
			continue;
		}

		if (activeFenceChar !== null) {
			if (currentMessage) {
				currentMessageLines.push(line);
			}
			continue;
		}

		// Check for a new thread heading
		const threadMatch = line.match(THREAD_HEADING_RE);
		if (threadMatch) {
			flushThread();
			const parsedId = threadMatch[1]?.trim() || makeFallbackThreadId(threads.length);
			const headingStatus = threadMatch[2]?.toLowerCase() as CommentStatus | undefined;
			currentThread = {
				id: parsedId,
				status: headingStatus === "resolved" ? "resolved" : "open",
				extraMeta: {},
				messages: [],
			};
			inMetadataBlock = true;
			quoteAnchorLines = [];
			continue;
		}

		if (!currentThread) {
			continue;
		}

		// Check for a message heading inside the current thread
		const msgMatch = line.match(MESSAGE_HEADING_RE);
		if (msgMatch) {
			flushMessage();
			inMetadataBlock = false;
			currentMessage = {
				author: cleanAuthorLabel(msgMatch[1]) || "Anonymous",
				timestamp: msgMatch[2].trim(),
				id: msgMatch[3]?.trim() || undefined,
				body: "",
			};
			currentMessageLines = [];
			continue;
		}

		// While in the thread header (before the first message), parse `- key: value` metadata and optional `> quote`
		if (inMetadataBlock) {
			const trimmed = line.trim();
			if (trimmed === "") {
				continue;
			}
			const metaMatch = line.match(META_LINE_RE);
			if (metaMatch) {
				const key = metaMatch[1].trim().toLowerCase();
				const value = metaMatch[2].trim();
				switch (key) {
					case "id":
						if (value) currentThread.id = value;
						break;
					case "status":
						currentThread.status = value.toLowerCase() === "resolved" ? "resolved" : "open";
						break;
					case "anchor":
						if (value) currentThread.anchor = value;
						break;
					case "context_before":
						if (value) currentThread.contextBefore = value;
						break;
					case "context_after":
						if (value) currentThread.contextAfter = value;
						break;
					case "heading":
						if (value) currentThread.heading = value;
						break;
					case "resolved_by":
						if (value) currentThread.resolvedBy = value;
						break;
					case "resolved_at":
						if (value) currentThread.resolvedAt = value;
						break;
					default:
						currentThread.extraMeta[metaMatch[1].trim()] = value;
						break;
				}
				continue;
			}
			if (trimmed.startsWith(">")) {
				const quoteText = trimmed.replace(/^>\s?/, "");
				if (!/^\[!quote\]$/i.test(quoteText.trim())) {
					quoteAnchorLines.push(quoteText);
				}
				continue;
			}
			// If a human/bot wrote plain text right after thread metadata without a `### Author | Time` heading,
			// preserve it as an anonymous/fallback message so nothing is ever silently dropped.
			if (!/^---+$/.test(trimmed)) {
				inMetadataBlock = false;
				currentMessage = {
					author: "Anonymous",
					timestamp: "",
					body: "",
				};
				currentMessageLines = [line];
			}
			continue;
		}

		if (currentMessage) {
			currentMessageLines.push(line);
		}
	}

	flushThread();

	return {
		schema,
		target,
		extraFrontmatter,
		threads,
	};
}

function escapeYamlIfNeeded(value: string): string {
	if (/[:#[\]{}&*!|>'"%@`]/.test(value) || value.startsWith(" ") || value.endsWith(" ")) {
		return JSON.stringify(value);
	}
	return value;
}

/**
 * Serializes a CommentDocument into canonical, human-readable, git-friendly Markdown.
 */
export function serializeCommentDocument(doc: CommentDocument): string {
	const out: string[] = [];

	out.push("---");
	out.push(`schema: ${doc.schema || SCHEMA_VERSION}`);
	out.push(`target: ${escapeYamlIfNeeded(doc.target)}`);
	for (const [key, val] of Object.entries(doc.extraFrontmatter)) {
		if (key === "schema" || key === "target") continue;
		out.push(`${key}: ${escapeYamlIfNeeded(val)}`);
	}
	out.push("---");

	for (let tIdx = 0; tIdx < doc.threads.length; tIdx++) {
		const thread = doc.threads[tIdx];
		out.push("");
		out.push(`## Thread ${thread.id}`);
		out.push("");
		out.push(`- status: ${thread.status}`);
		if (thread.anchor) {
			out.push(`- anchor: ${sanitizeSingleLine(thread.anchor)}`);
		}
		if (thread.heading) {
			out.push(`- heading: ${sanitizeSingleLine(thread.heading)}`);
		}
		if (thread.contextBefore) {
			out.push(`- context_before: ${sanitizeSingleLine(thread.contextBefore)}`);
		}
		if (thread.contextAfter) {
			out.push(`- context_after: ${sanitizeSingleLine(thread.contextAfter)}`);
		}
		if (thread.status === "resolved") {
			if (thread.resolvedBy) {
				out.push(`- resolved_by: ${sanitizeSingleLine(thread.resolvedBy)}`);
			}
			if (thread.resolvedAt) {
				out.push(`- resolved_at: ${sanitizeSingleLine(thread.resolvedAt)}`);
			}
		}
		for (const [key, val] of Object.entries(thread.extraMeta)) {
			out.push(`- ${key}: ${sanitizeSingleLine(val)}`);
		}

		for (const msg of thread.messages) {
			out.push("");
			const author = sanitizeSingleLine(msg.author) || "Anonymous";
			const timestamp = msg.timestamp || nowIsoTimestamp();
			const idPart = msg.id ? ` | ${sanitizeSingleLine(msg.id)}` : "";
			out.push(`### ${author} | ${timestamp}${idPart}`);
			out.push("");
			const cleanBody = msg.body.replace(/\r\n/g, "\n").trim();
			if (cleanBody) {
				out.push(cleanBody);
			}
		}

		if (tIdx < doc.threads.length - 1) {
			out.push("");
			out.push("---");
		}
	}

	out.push("");
	return out.join("\n");
}
