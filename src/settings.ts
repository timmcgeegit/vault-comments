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

		// Display & interaction section
		containerEl.createEl("h3", { text: "Highlights & navigation" });

		new Setting(containerEl)
			.setName("Highlight anchored text")
			.setDesc("Underline and tint quoted text inline in both Reading Mode and Live Preview.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.highlightAnchors)
					.onChange(async (value) => {
						this.plugin.settings.highlightAnchors = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Show right-margin comment icons (Desktop)")
			.setDesc("Place a minimal monochrome comment icon in the right margin beside commented lines in Reading Mode.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.showMarginIcons)
					.onChange(async (value) => {
						this.plugin.settings.showMarginIcons = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Show selection comment chip")
			.setDesc("Display a compact Comment pill below highlighted text in Reading Mode and Live Preview (recommended for mobile).")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.showSelectionChip)
					.onChange(async (value) => {
						this.plugin.settings.showSelectionChip = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Highlight resolved threads")
			.setDesc("Keep subtle green highlights on resolved threads in the note.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.showResolvedByDefault)
					.onChange(async (value) => {
						this.plugin.settings.showResolvedByDefault = value;
						await this.plugin.saveSettings();
					})
			);
	}
}
