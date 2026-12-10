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

const SELF_EVENT_SUPPRESS_MS = 1000;

function cloneDocument(doc: CommentDocument): CommentDocument {
	return {
		...doc,
		extraFrontmatter: { ...doc.extraFrontmatter },
		threads: doc.threads.map((t) => ({
			...t,
			extraMeta: { ...t.extraMeta },
			messages: t.messages.map((m) => ({ ...m })),
		})),
	};
}

export class CommentStore {
	private app: App;
	private getSettings: () => VaultCommentsSettings;
	private cache = new Map<string, CommentDocument | null>();
	private inFlightReads = new Map<string, Promise<CommentDocument | null>>();
	private versionByNote = new Map<string, number>();
	private writeQueues = new Map<string, Promise<unknown>>();
	private suppressedEvents = new Map<string, { count: number; expiresAt: number }>();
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

	private getVersion(notePath: string): number {
		return this.versionByNote.get(notePath) ?? 0;
	}

	private bumpVersion(notePath: string): number {
		const next = this.getVersion(notePath) + 1;
		this.versionByNote.set(notePath, next);
		this.inFlightReads.delete(notePath);
		return next;
	}

	private suppressNextVaultEvent(filePath: string, count = 1): void {
		const key = normalizeVaultPath(filePath);
		const now = Date.now();
		const existing = this.suppressedEvents.get(key);
		const prevCount = existing && existing.expiresAt > now ? existing.count : 0;
		this.suppressedEvents.set(key, {
			count: prevCount + count,
			expiresAt: now + SELF_EVENT_SUPPRESS_MS,
		});
	}

	private rollbackSuppressedVaultEvent(filePath: string, count = 1): void {
		const key = normalizeVaultPath(filePath);
		const existing = this.suppressedEvents.get(key);
		if (!existing) return;
		existing.count -= count;
		if (existing.count <= 0) {
			this.suppressedEvents.delete(key);
		}
	}

	private consumeSuppressedVaultEvent(filePath: string): boolean {
		const key = normalizeVaultPath(filePath);
		const existing = this.suppressedEvents.get(key);
		if (!existing) return false;
		if (existing.expiresAt <= Date.now()) {
			this.suppressedEvents.delete(key);
			return false;
		}
		existing.count -= 1;
		if (existing.count <= 0) {
			this.suppressedEvents.delete(key);
		}
		return true;
	}

	private enqueueWrite<T>(notePath: string, task: () => Promise<T>): Promise<T> {
		const normalized = normalizeVaultPath(notePath);
		const prev = this.writeQueues.get(normalized) ?? Promise.resolve();
		const run = prev.catch(() => undefined).then(task);
		const tracked = run.finally(() => {
			if (this.writeQueues.get(normalized) === tracked) {
				this.writeQueues.delete(normalized);
			}
		});
		this.writeQueues.set(normalized, tracked);
		return run;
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
		for (const key of this.cache.keys()) {
			this.bumpVersion(key);
		}
		for (const key of this.inFlightReads.keys()) {
			this.bumpVersion(key);
		}
		this.cache.clear();
		this.inFlightReads.clear();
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

		const existingRead = this.inFlightReads.get(normalized);
		if (existingRead) {
			return existingRead;
		}

		const readVersion = this.getVersion(normalized);
		const readPromise = (async (): Promise<CommentDocument | null> => {
			const commentPath = normalizePath(this.getCommentPathForNote(normalized));
			const abstractFile = this.app.vault.getAbstractFileByPath(commentPath);
			if (!(abstractFile instanceof TFile)) {
				if (this.getVersion(normalized) === readVersion) {
					this.cache.set(normalized, null);
				}
				return null;
			}

			try {
				const raw = await this.app.vault.read(abstractFile);
				const doc = parseCommentDocument(raw, normalized);
				if (!doc.target) {
					doc.target = normalized;
				}
				if (this.getVersion(normalized) === readVersion) {
					this.cache.set(normalized, doc);
				}
				return doc;
			} catch (err) {
				console.error(`[Vault Comments] Failed reading ${commentPath}:`, err);
				return null;
			}
		})();

		this.inFlightReads.set(normalized, readPromise);
		try {
			return await readPromise;
		} finally {
			if (this.inFlightReads.get(normalized) === readPromise) {
				this.inFlightReads.delete(normalized);
			}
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
				this.suppressNextVaultEvent(commentPath);
				try {
					await this.app.vault.delete(existing);
				} catch (err) {
					this.rollbackSuppressedVaultEvent(commentPath);
					throw err;
				}
			}
			this.bumpVersion(normalizedNote);
			this.cache.set(normalizedNote, null);
			this.emitChange(normalizedNote);
			return;
		}

		const content = serializeCommentDocument(doc);
		if (existing instanceof TFile) {
			this.suppressNextVaultEvent(commentPath);
			try {
				await this.app.vault.modify(existing, content);
			} catch (err) {
				this.rollbackSuppressedVaultEvent(commentPath);
				throw err;
			}
		} else {
			const parentDir = getParentDir(commentPath);
			if (parentDir) {
				await this.ensureFolderExists(parentDir);
			}
			const rechecked = this.app.vault.getAbstractFileByPath(commentPath);
			this.suppressNextVaultEvent(commentPath);
			try {
				if (rechecked instanceof TFile) {
					await this.app.vault.modify(rechecked, content);
				} else {
					try {
						await this.app.vault.create(commentPath, content);
					} catch (createErr) {
						// Handle unindexed file already present on disk (e.g. just synced)
						const afterRace = this.app.vault.getAbstractFileByPath(commentPath);
						if (afterRace instanceof TFile) {
							await this.app.vault.modify(afterRace, content);
						} else if (await this.app.vault.adapter.exists(commentPath)) {
							await this.app.vault.adapter.write(commentPath, content);
						} else {
							throw createErr;
						}
					}
				}
			} catch (err) {
				this.rollbackSuppressedVaultEvent(commentPath);
				throw err;
			}
		}

		this.bumpVersion(normalizedNote);
		this.cache.set(normalizedNote, doc);
		this.emitChange(normalizedNote);
	}

	async addThread(notePath: string, input: NewThreadInput): Promise<CommentThread> {
		const normalizedNote = normalizeVaultPath(notePath);
		return this.enqueueWrite(normalizedNote, async () => {
			const existingDoc = await this.getDocumentForNote(normalizedNote);
			const doc: CommentDocument = existingDoc
				? cloneDocument(existingDoc)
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
		});
	}

	async addReply(
		notePath: string,
		threadId: string,
		author: string,
		body: string
	): Promise<CommentMessage | null> {
		const normalizedNote = normalizeVaultPath(notePath);
		return this.enqueueWrite(normalizedNote, async () => {
			const existingDoc = await this.getDocumentForNote(normalizedNote);
			if (!existingDoc) return null;

			const doc = cloneDocument(existingDoc);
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
		});
	}

	async setThreadStatus(
		notePath: string,
		threadId: string,
		status: CommentStatus,
		actor: string
	): Promise<void> {
		const normalizedNote = normalizeVaultPath(notePath);
		await this.enqueueWrite(normalizedNote, async () => {
			const existingDoc = await this.getDocumentForNote(normalizedNote);
			if (!existingDoc) return;

			const doc = cloneDocument(existingDoc);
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
		});
	}

	async deleteMessage(notePath: string, threadId: string, messageIndex: number): Promise<void> {
		const normalizedNote = normalizeVaultPath(notePath);
		await this.enqueueWrite(normalizedNote, async () => {
			const existingDoc = await this.getDocumentForNote(normalizedNote);
			if (!existingDoc) return;

			const doc = cloneDocument(existingDoc);
			const threadIdx = doc.threads.findIndex((t) => t.id === threadId);
			if (threadIdx === -1) return;

			const thread = doc.threads[threadIdx];
			if (messageIndex < 0 || messageIndex >= thread.messages.length) return;

			thread.messages.splice(messageIndex, 1);
			if (thread.messages.length === 0) {
				doc.threads.splice(threadIdx, 1);
			}
			await this.writeDocument(normalizedNote, doc);
		});
	}

	async deleteThread(notePath: string, threadId: string): Promise<void> {
		const normalizedNote = normalizeVaultPath(notePath);
		await this.enqueueWrite(normalizedNote, async () => {
			const existingDoc = await this.getDocumentForNote(normalizedNote);
			if (!existingDoc) return;

			const doc = cloneDocument(existingDoc);
			const nextThreads = doc.threads.filter((t) => t.id !== threadId);
			if (nextThreads.length === doc.threads.length) return;

			doc.threads = nextThreads;
			await this.writeDocument(normalizedNote, doc);
		});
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
		if (this.consumeSuppressedVaultEvent(filePath)) {
			return;
		}
		this.bumpVersion(targetNote);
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
			if (this.consumeSuppressedVaultEvent(newPath)) {
				return;
			}
			if (oldTarget) {
				this.bumpVersion(oldTarget);
				this.cache.delete(oldTarget);
				this.emitChange(oldTarget);
			}
			if (newTarget && newTarget !== oldTarget) {
				this.bumpVersion(newTarget);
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
			this.suppressNextVaultEvent(newCommentPath, 2);
			try {
				await this.app.vault.rename(sidecar, newCommentPath);

				// Update the `target:` frontmatter line in the moved sidecar file
				const raw = await this.app.vault.read(sidecar);
				const doc = parseCommentDocument(raw, normalizeVaultPath(newPath));
				doc.target = normalizeVaultPath(newPath);
				await this.app.vault.modify(sidecar, serializeCommentDocument(doc));

				const normOld = normalizeVaultPath(oldPath);
				const normNew = normalizeVaultPath(newPath);
				this.bumpVersion(normOld);
				this.bumpVersion(normNew);
				this.cache.delete(normOld);
				this.cache.set(normNew, doc);
				this.emitChange(normOld);
				this.emitChange(normNew);
			} catch (innerErr) {
				this.rollbackSuppressedVaultEvent(newCommentPath, 2);
				throw innerErr;
			}
		} catch (err) {
			console.error(
				`[Vault Comments] Failed moving sidecar from ${oldCommentPath} to ${newCommentPath}:`,
				err
			);
		}
	}
}
