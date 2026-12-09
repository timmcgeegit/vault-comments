import assert from "node:assert/strict";
import test from "node:test";
import {
	getCommentFilePath,
	getParentDir,
	getTargetNotePath,
	isCommentFilePath,
	normalizeVaultPath,
} from "../src/paths.ts";

test("folder mode maps notes to mirrored _comments paths and back", () => {
	const settings = { storageMode: "folder" as const, commentsFolder: "_comments" };

	assert.equal(
		getCommentFilePath("notes/20261208_plan.md", settings),
		"_comments/notes/20261208_plan.comments.md"
	);
	assert.equal(getCommentFilePath("README.md", settings), "_comments/README.comments.md");
	assert.equal(
		getTargetNotePath("_comments/notes/20261208_plan.comments.md", settings),
		"notes/20261208_plan.md"
	);
	assert.equal(getTargetNotePath("_comments/README.comments.md", settings), "README.md");
	assert.equal(getTargetNotePath("notes/20261208_plan.md", settings), null);
	assert.equal(isCommentFilePath("_comments/notes/a.comments.md", settings), true);
	assert.equal(isCommentFilePath("notes/a.comments.md", settings), false);
});

test("sibling mode maps notes to adjacent .comments.md files and back", () => {
	const settings = { storageMode: "sibling" as const, commentsFolder: "_comments" };

	assert.equal(
		getCommentFilePath("projects/alpha/spec.md", settings),
		"projects/alpha/spec.comments.md"
	);
	assert.equal(
		getTargetNotePath("projects/alpha/spec.comments.md", settings),
		"projects/alpha/spec.md"
	);
	assert.equal(isCommentFilePath("projects/alpha/spec.comments.md", settings), true);
	assert.equal(isCommentFilePath("projects/alpha/spec.md", settings), false);
});

test("normalizes Windows separators and redundant slashes cleanly", () => {
	assert.equal(normalizeVaultPath("\\notes//sub\\doc.md/"), "notes/sub/doc.md");
	assert.equal(getParentDir("notes/sub/doc.md"), "notes/sub");
	assert.equal(getParentDir("root.md"), "");
});
