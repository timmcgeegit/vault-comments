import type { StorageMode } from "./types";

export const COMMENT_FILE_SUFFIX = ".comments.md";

export interface PathSettings {
	storageMode: StorageMode;
	commentsFolder: string;
}

/**
 * Pure POSIX-style vault path normalization (mobile-safe, zero Node built-ins).
 */
export function normalizeVaultPath(rawPath: string): string {
	const cleaned = rawPath
		.replace(/\\/g, "/")
		.replace(/\/+/g, "/")
		.replace(/^\/+/, "")
		.replace(/\/+$/, "");
	return cleaned;
}

export function normalizeCommentsFolder(folder: string): string {
	const normalized = normalizeVaultPath(folder.trim());
	return normalized || "_comments";
}

export function getParentDir(vaultPath: string): string {
	const normalized = normalizeVaultPath(vaultPath);
	const idx = normalized.lastIndexOf("/");
	return idx === -1 ? "" : normalized.slice(0, idx);
}

export function stripMarkdownExtension(notePath: string): string {
	const normalized = normalizeVaultPath(notePath);
	if (normalized.toLowerCase().endsWith(".md")) {
		return normalized.slice(0, -3);
	}
	return normalized;
}

/**
 * Returns true if the given vault path is a comment sidecar file under the active storage settings.
 */
export function isCommentFilePath(vaultPath: string, settings: PathSettings): boolean {
	const normalized = normalizeVaultPath(vaultPath);
	if (!normalized.toLowerCase().endsWith(COMMENT_FILE_SUFFIX)) {
		return false;
	}
	if (settings.storageMode === "folder") {
		const root = normalizeCommentsFolder(settings.commentsFolder);
		return normalized.startsWith(`${root}/`);
	}
	return true;
}

/**
 * Computes the sidecar comment file path for a given markdown note path.
 *
 * Examples (storageMode = "folder", commentsFolder = "_comments"):
 *   "notes/design.md" -> "_comments/notes/design.comments.md"
 *   "README.md"       -> "_comments/README.comments.md"
 *
 * Examples (storageMode = "sibling"):
 *   "notes/design.md" -> "notes/design.comments.md"
 */
export function getCommentFilePath(notePath: string, settings: PathSettings): string {
	const stem = stripMarkdownExtension(notePath);
	if (settings.storageMode === "sibling") {
		return normalizeVaultPath(`${stem}${COMMENT_FILE_SUFFIX}`);
	}
	const root = normalizeCommentsFolder(settings.commentsFolder);
	return normalizeVaultPath(`${root}/${stem}${COMMENT_FILE_SUFFIX}`);
}

/**
 * Inverse mapping: given a sidecar comment file path, returns the target markdown note path,
 * or null if the path is not a comment sidecar under the current settings.
 */
export function getTargetNotePath(commentPath: string, settings: PathSettings): string | null {
	const normalized = normalizeVaultPath(commentPath);
	if (!isCommentFilePath(normalized, settings)) {
		return null;
	}
	let relative = normalized;
	if (settings.storageMode === "folder") {
		const root = normalizeCommentsFolder(settings.commentsFolder);
		relative = normalized.slice(root.length + 1);
	}
	const stem = relative.slice(0, -COMMENT_FILE_SUFFIX.length);
	if (!stem) {
		return null;
	}
	return normalizeVaultPath(`${stem}.md`);
}
