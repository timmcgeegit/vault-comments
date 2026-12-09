import { type App, TFile, TFolder, normalizePath } from "obsidian";
import {
	generateThreadId,
	nowIsoTimestamp,
	parseCommentDocument,
	serializeCommentDocument,
} from "./format";
import {
	getCommentFilePath,
	getParentDir,
	getTargetNotePath,
	isCommentFilePath,
	normalizeVaultPath,
} from "./paths";
import {
	SCHEMA_VERSION,
	type CommentDocument,
	type CommentMessage,
	type CommentStatus,
	type CommentThread,
	type NewThreadInput,
	type VaultCommentsSettings,
} from "./types";

export type StoreChangeListener = (notePath: string) => void;

export class CommentStore {
	private app: App;
	private getSettings: () => VaultCommentsSettings;
	private cache = new Map<string, CommentDocument | null>();
	private listeners = new Set<StoreChangeListener>();

	constructor(app: App, getSettings: () => VaultCommentsSettings) {
		this.app = app;
		this.getSettings = getSettings;
	}

	onChange(listener: StoreChangeListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emitChange(notePath: string): void {
		const normalized = normalizeVaultPath(notePath);
		for (const listener of this.listeners) {
			try {
				listener(normalized);
			} catch (err) {
				console.error("[Vault Comments] Error in store listener:", err);
			}
		}
	}

	clearCache(): void {
		this.cache.clear();
	}

	getCommentPathForNote(notePath: string): string {
		return getCommentFilePath(notePath, this.getSettings());
	}

	isCommentFile(path: string): boolean {
		return isCommentFilePath(path, this.getSettings());
	}

	getCachedThreads(notePath: string): CommentThread[] | undefined {
		const normalized = normalizeVaultPath(notePath);
		if (!this.cache.has(normalized)) {
			return undefined;
		}
		return this.cache.get(normalized)?.threads ?? [];
	}

	async getDocumentForNote(notePath: string): Promise<CommentDocument | null> {
		const normalized = normalizeVaultPath(notePath);
		if (!normalized || this.isCommentFile(normalized)) {
			return null;
		}

		if (this.cache.has(normalized)) {
			return this.cache.get(normalized) ?? null;
		}

		const commentPath = normalizePath(this.getCommentPathForNote(normalized));
		const abstractFile = this.app.vault.getAbstractFileByPath(commentPath);
		if (!(abstractFile instanceof TFile)) {
			this.cache.set(normalized, null);
			return null;
		}

		try {
			const raw = await this.app.vault.read(abstractFile);
			const doc = parseCommentDocument(raw, normalized);
			if (!doc.target) {
				doc.target = normalized;
			}
			this.cache.set(normalized, doc);
			return doc;
		} catch (err) {
			console.error(`[Vault Comments] Failed reading ${commentPath}:`, err);
			return null;
		}
	}

	async getThreadsForNote(notePath: string): Promise<CommentThread[]> {
		const doc = await this.getDocumentForNote(notePath);
		return doc ? doc.threads : [];
	}

	private async ensureFolderExists(folderPath: string): Promise<void> {
		const normalized = normalizeVaultPath(folderPath);
		if (!normalized) return;

		const segments = normalized.split("/");
		let current = "";
		for (const segment of segments) {
			current = current ? `${current}/${segment}` : segment;
			const obsidianPath = normalizePath(current);
			const existing = this.app.vault.getAbstractFileByPath(obsidianPath);
			if (existing instanceof TFolder) {
				continue;
			}
			if (!existing) {
				try {
					await this.app.vault.createFolder(obsidianPath);
				} catch {
					// Folder may have been created concurrently by sync or another call
				}
			}
		}
	}

	private async writeDocument(notePath: string, doc: CommentDocument): Promise<void> {
		const normalizedNote = normalizeVaultPath(notePath);
		const commentPath = normalizePath(this.getCommentPathForNote(normalizedNote));
		const existing = this.app.vault.getAbstractFileByPath(commentPath);

		if (doc.threads.length === 0) {
			if (existing instanceof TFile) {
				await this.app.vault.delete(existing);
			}
			this.cache.set(normalizedNote, null);
			this.emitChange(normalizedNote);
			return;
		}

		const content = serializeCommentDocument(doc);
		if (existing instanceof TFile) {
			await this.app.vault.modify(existing, content);
		} else {
			const parentDir = getParentDir(commentPath);
			if (parentDir) {
				await this.ensureFolderExists(parentDir);
			}
			await this.app.vault.create(commentPath, content);
		}

		this.cache.set(normalizedNote, doc);
		this.emitChange(normalizedNote);
	}

	async addThread(notePath: string, input: NewThreadInput): Promise<CommentThread> {
		const normalizedNote = normalizeVaultPath(notePath);
		const existingDoc = await this.getDocumentForNote(normalizedNote);
		const doc: CommentDocument = existingDoc
			? {
					...existingDoc,
					extraFrontmatter: { ...existingDoc.extraFrontmatter },
					threads: existingDoc.threads.map((t) => ({
						...t,
						extraMeta: { ...t.extraMeta },
						messages: [...t.messages],
					})),
				}
			: {
					schema: SCHEMA_VERSION,
					target: normalizedNote,
					extraFrontmatter: {},
					threads: [],
				};

		const existingIds = new Set(doc.threads.map((t) => t.id));
		let id = generateThreadId();
		while (existingIds.has(id)) {
			id = generateThreadId();
		}

		const thread: CommentThread = {
			id,
			status: "open",
			anchor: input.anchor?.trim() || undefined,
			contextBefore: input.contextBefore?.trim() || undefined,
			contextAfter: input.contextAfter?.trim() || undefined,
			heading: input.heading?.trim() || undefined,
			extraMeta: {},
			messages: [
				{
					author: input.author.trim() || "Anonymous",
					timestamp: nowIsoTimestamp(),
					body: input.body.trim(),
				},
			],
		};

		doc.threads.push(thread);
		await this.writeDocument(normalizedNote, doc);
		return thread;
	}

	async addReply(
		notePath: string,
		threadId: string,
		author: string,
		body: string
	): Promise<CommentMessage | null> {
		const normalizedNote = normalizeVaultPath(notePath);
		const doc = await this.getDocumentForNote(normalizedNote);
		if (!doc) return null;

		const thread = doc.threads.find((t) => t.id === threadId);
		if (!thread) return null;

		const message: CommentMessage = {
			author: author.trim() || "Anonymous",
			timestamp: nowIsoTimestamp(),
			body: body.trim(),
		};
		thread.messages.push(message);
		await this.writeDocument(normalizedNote, doc);
		return message;
	}

	async setThreadStatus(
		notePath: string,
		threadId: string,
		status: CommentStatus,
		actor: string
	): Promise<void> {
		const normalizedNote = normalizeVaultPath(notePath);
		const doc = await this.getDocumentForNote(normalizedNote);
		if (!doc) return;

		const thread = doc.threads.find((t) => t.id === threadId);
		if (!thread) return;

		thread.status = status;
		if (status === "resolved") {
			thread.resolvedBy = actor.trim() || "Anonymous";
			thread.resolvedAt = nowIsoTimestamp();
		} else {
			delete thread.resolvedBy;
			delete thread.resolvedAt;
		}
		await this.writeDocument(normalizedNote, doc);
	}

	async deleteMessage(notePath: string, threadId: string, messageIndex: number): Promise<void> {
		const normalizedNote = normalizeVaultPath(notePath);
		const doc = await this.getDocumentForNote(normalizedNote);
		if (!doc) return;

		const threadIdx = doc.threads.findIndex((t) => t.id === threadId);
		if (threadIdx === -1) return;

		const thread = doc.threads[threadIdx];
		if (messageIndex < 0 || messageIndex >= thread.messages.length) return;

		thread.messages.splice(messageIndex, 1);
		if (thread.messages.length === 0) {
			doc.threads.splice(threadIdx, 1);
		}
		await this.writeDocument(normalizedNote, doc);
	}

	async deleteThread(notePath: string, threadId: string): Promise<void> {
		const normalizedNote = normalizeVaultPath(notePath);
		const doc = await this.getDocumentForNote(normalizedNote);
		if (!doc) return;

		const nextThreads = doc.threads.filter((t) => t.id !== threadId);
		if (nextThreads.length === doc.threads.length) return;

		doc.threads = nextThreads;
		await this.writeDocument(normalizedNote, doc);
	}

	/**
	 * Opens the raw `.comments.md` file in Obsidian if it exists. Returns true if opened.
	 */
	async openRawCommentFile(notePath: string): Promise<boolean> {
		const commentPath = normalizePath(this.getCommentPathForNote(notePath));
		const file = this.app.vault.getAbstractFileByPath(commentPath);
		if (!(file instanceof TFile)) {
			return false;
		}
		const leaf = this.app.workspace.getLeaf(false);
		await leaf.openFile(file);
		return true;
	}

	/**
	 * Called by plugin vault event listeners whenever any file is created, modified, or deleted.
	 */
	handleFileMutated(filePath: string): void {
		const settings = this.getSettings();
		const targetNote = getTargetNotePath(filePath, settings);
		if (!targetNote) {
			return;
		}
		this.cache.delete(targetNote);
		this.emitChange(targetNote);
	}

	/**
	 * Called by plugin vault rename listener.
	 * - If a comment file itself was renamed, invalidates both old & new target notes.
	 * - If a markdown note was renamed and syncOnRename is enabled, moves its sidecar file and updates `target:`.
	 */
	async handleVaultRename(newPath: string, oldPath: string): Promise<void> {
		const settings = this.getSettings();

		// Case 1: a comment sidecar file was moved/renamed directly
		const oldTarget = getTargetNotePath(oldPath, settings);
		const newTarget = getTargetNotePath(newPath, settings);
		if (oldTarget || newTarget) {
			if (oldTarget) {
				this.cache.delete(oldTarget);
				this.emitChange(oldTarget);
			}
			if (newTarget && newTarget !== oldTarget) {
				this.cache.delete(newTarget);
				this.emitChange(newTarget);
			}
			return;
		}

		// Case 2: a regular markdown note was moved/renamed
		if (!settings.syncOnRename) {
			return;
		}
		if (!oldPath.toLowerCase().endsWith(".md") || !newPath.toLowerCase().endsWith(".md")) {
			return;
		}

		const oldCommentPath = normalizePath(getCommentFilePath(oldPath, settings));
		const newCommentPath = normalizePath(getCommentFilePath(newPath, settings));
		if (oldCommentPath === newCommentPath) {
			return;
		}

		const sidecar = this.app.vault.getAbstractFileByPath(oldCommentPath);
		if (!(sidecar instanceof TFile)) {
			return;
		}

		try {
			const parentDir = getParentDir(newCommentPath);
			if (parentDir) {
				await this.ensureFolderExists(parentDir);
			}
			await this.app.vault.rename(sidecar, newCommentPath);

			// Update the `target:` frontmatter line in the moved sidecar file
			const raw = await this.app.vault.read(sidecar);
			const doc = parseCommentDocument(raw, normalizeVaultPath(newPath));
			doc.target = normalizeVaultPath(newPath);
			await this.app.vault.modify(sidecar, serializeCommentDocument(doc));

			this.cache.delete(normalizeVaultPath(oldPath));
			this.cache.set(normalizeVaultPath(newPath), doc);
			this.emitChange(normalizeVaultPath(oldPath));
			this.emitChange(normalizeVaultPath(newPath));
		} catch (err) {
			console.error(
				`[Vault Comments] Failed moving sidecar from ${oldCommentPath} to ${newCommentPath}:`,
				err
			);
		}
	}
}
