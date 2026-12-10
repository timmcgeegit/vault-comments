export type CommentStatus = "open" | "resolved";

export type StorageMode = "folder" | "sibling";

export interface CommentMessage {
	id?: string;
	author: string;
	timestamp: string;
	body: string;
}

export interface CommentThread {
	id: string;
	status: CommentStatus;
	anchor?: string;
	contextBefore?: string;
	contextAfter?: string;
	heading?: string;
	resolvedBy?: string;
	resolvedAt?: string;
	extraMeta: Record<string, string>;
	messages: CommentMessage[];
}

export interface CommentDocument {
	schema: string;
	target: string;
	extraFrontmatter: Record<string, string>;
	threads: CommentThread[];
}

export interface NewThreadInput {
	author: string;
	body: string;
	anchor?: string;
	contextBefore?: string;
	contextAfter?: string;
	heading?: string;
}

export interface VaultCommentsSettings {
	authorName: string;
	useDeviceLocalAuthor: boolean;
	storageMode: StorageMode;
	commentsFolder: string;
	showInReadingMode: boolean;
	highlightAnchors: boolean;
	showResolvedByDefault: boolean;
	alwaysShowReadingBar: boolean;
	expandReadingPanelByDefault: boolean;
	syncOnRename: boolean;
}

export const SCHEMA_VERSION = "vault-comments/v1";

export const DEFAULT_SETTINGS: VaultCommentsSettings = {
	authorName: "",
	useDeviceLocalAuthor: false,
	storageMode: "folder",
	commentsFolder: "_comments",
	showInReadingMode: true,
	highlightAnchors: true,
	showResolvedByDefault: false,
	alwaysShowReadingBar: false,
	expandReadingPanelByDefault: false,
	syncOnRename: true,
};
