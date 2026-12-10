import { type App, PluginSettingTab, Setting } from "obsidian";
import { normalizeCommentsFolder } from "./paths";
import type VaultCommentsPlugin from "./main";
import type { StorageMode } from "./types";

export class VaultCommentsSettingTab extends PluginSettingTab {
	plugin: VaultCommentsPlugin;
	private folderDebounceTimer: number | null = null;
	private pendingFolderValue: string | null = null;

	constructor(app: App, plugin: VaultCommentsPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	hide(): void {
		if (this.folderDebounceTimer !== null) {
			window.clearTimeout(this.folderDebounceTimer);
			this.folderDebounceTimer = null;
		}
		if (this.pendingFolderValue !== null) {
			const next = normalizeCommentsFolder(this.pendingFolderValue);
			this.pendingFolderValue = null;
			if (next !== this.plugin.settings.commentsFolder) {
				this.plugin.settings.commentsFolder = next;
				void this.plugin.saveSettings({ clearCache: true });
			}
		}
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "Vault Comments" });

		// Identity section
		containerEl.createEl("h3", { text: "Identity" });

		new Setting(containerEl)
			.setName("Author name")
			.setDesc(
				"Your display name recorded on comments and replies (e.g. Tim). Stored in plugin settings and synced with your vault."
			)
			.addText((text) =>
				text
					.setPlaceholder("Tim")
					.setValue(this.plugin.settings.authorName)
					.onChange(async (value) => {
						this.plugin.settings.authorName = value.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Use device-local author name")
			.setDesc(
				"Optional: store an author name only on this device (localStorage) instead of synced data.json. Useful when multiple people share the same synced .obsidian folder."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.useDeviceLocalAuthor)
					.onChange(async (value) => {
						this.plugin.settings.useDeviceLocalAuthor = value;
						await this.plugin.saveSettings();
						this.display();
					})
			);

		if (this.plugin.settings.useDeviceLocalAuthor) {
			new Setting(containerEl)
				.setName("This device's author name")
				.setDesc(
					"Overrides the synced author name on this device only. Not written to the synced vault."
				)
				.addText((text) =>
					text
						.setPlaceholder("Shannon")
						.setValue(this.plugin.getDeviceLocalAuthor())
						.onChange((value) => {
							this.plugin.setDeviceLocalAuthor(value.trim());
							this.plugin.refreshAllViews();
						})
				);
		}

		// Storage section
		containerEl.createEl("h3", { text: "File-based storage" });

		new Setting(containerEl)
			.setName("Comment file location")
			.setDesc(
				"Plain-text .comments.md files stored in your vault so git, sync tools, and bots can read and write them cleanly."
			)
			.addDropdown((drop) =>
				drop
					.addOption("folder", "Dedicated folder (recommended, mirrors note paths)")
					.addOption("sibling", "Sibling file next to each note (<note>.comments.md)")
					.setValue(this.plugin.settings.storageMode)
					.onChange(async (value) => {
						this.plugin.settings.storageMode = value as StorageMode;
						await this.plugin.saveSettings({ clearCache: true });
						this.display();
					})
			);

		if (this.plugin.settings.storageMode === "folder") {
			new Setting(containerEl)
				.setName("Comments folder")
				.setDesc(
					"Vault folder for sidecar comment files (avoid leading dots so Obsidian Mobile & sync tools index it). Example: _comments/notes/doc.comments.md"
				)
				.addText((text) =>
					text
						.setPlaceholder("_comments")
						.setValue(this.plugin.settings.commentsFolder)
						.onChange((value) => {
							this.pendingFolderValue = value;
							if (this.folderDebounceTimer !== null) {
								window.clearTimeout(this.folderDebounceTimer);
							}
							this.folderDebounceTimer = window.setTimeout(() => {
								this.folderDebounceTimer = null;
								const pending = this.pendingFolderValue;
								this.pendingFolderValue = null;
								if (pending !== null) {
									const next = normalizeCommentsFolder(pending);
									if (next !== this.plugin.settings.commentsFolder) {
										this.plugin.settings.commentsFolder = next;
										void this.plugin.saveSettings({ clearCache: true });
									}
								}
							}, 300);
						})
				);
		}

		new Setting(containerEl)
			.setName("Move comment file when note is renamed")
			.setDesc(
				"Automatically move the .comments.md sidecar file and update its target path when you rename or move a note."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.syncOnRename)
					.onChange(async (value) => {
						this.plugin.settings.syncOnRename = value;
						await this.plugin.saveSettings();
					})
			);

		// Reading Mode section
		containerEl.createEl("h3", { text: "Reading Mode & display" });

		new Setting(containerEl)
			.setName("Show comments in Reading Mode")
			.setDesc("Render comments directly inside Reading View on desktop and mobile.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.showInReadingMode)
					.onChange(async (value) => {
						this.plugin.settings.showInReadingMode = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Highlight anchored text in Reading Mode")
			.setDesc("Highlight quoted text inline with a clickable comment badge in Reading View.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.highlightAnchors)
					.onChange(async (value) => {
						this.plugin.settings.highlightAnchors = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Show resolved threads by default")
			.setDesc("Include resolved threads in Reading Mode by default (always toggleable per note).")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.showResolvedByDefault)
					.onChange(async (value) => {
						this.plugin.settings.showResolvedByDefault = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Always show Reading Mode bar")
			.setDesc(
				"Show the compact Reading Mode comments header even on notes with 0 comments so you can add a comment in one tap."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.alwaysShowReadingBar)
					.onChange(async (value) => {
						this.plugin.settings.alwaysShowReadingBar = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Expand Reading Mode panel by default")
			.setDesc(
				"Keep the Reading Mode panel expanded when opening notes with comments. Leaving this off keeps a compact sticky navigation bar so adding comments never shifts your reading position."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.expandReadingPanelByDefault)
					.onChange(async (value) => {
						this.plugin.settings.expandReadingPanelByDefault = value;
						await this.plugin.saveSettings();
					})
			);
	}
}
