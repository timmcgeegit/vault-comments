import assert from "node:assert/strict";
import test from "node:test";
import {
	STRUCTURAL_PARENT_TAGS,
	findAnchorInMarkdownSource,
	findAnchorMatch,
	offsetToLineNumber,
	sortThreadsByDocumentOrder,
	stripMarkdownForAnchor,
} from "../src/anchor.ts";
import type { CommentThread } from "../src/types.ts";

test("finds exact single anchor match", () => {
	const text = "Vault Comments stores plain markdown sidecars so bots can collaborate.";
	const match = findAnchorMatch(text, "plain markdown sidecars");
	assert.ok(match);
	assert.equal(text.slice(match.start, match.end), "plain markdown sidecars");
});

test("disambiguates repeated anchors using contextBefore and contextAfter", () => {
	const text =
		"First sync uses local disk. Second sync uses Tailscale relay. Third sync uses git.";
	const match = findAnchorMatch(text, "sync uses", "Second", "Tailscale");
	assert.ok(match);
	assert.equal(text.slice(match.start, match.end), "sync uses");
	assert.equal(match.start, text.indexOf("Second sync uses") + "Second ".length);
});

test("matches anchors across wrapped lines and extra whitespace", () => {
	const text = "Comments must\n   render cleanly   in reading mode.";
	const match = findAnchorMatch(text, "must render cleanly in reading");
	assert.ok(match);
	assert.equal(text.slice(match.start, match.end), "must\n   render cleanly   in reading");
});

test("matches anchors captured from raw Edit Mode markdown against rendered text", () => {
	const rendered = "Use bold text, inline code, and custom alias with snake_case_name cleanly.";
	const rawAnchor = "Use **bold text**, `inline code`, and [[Target Page|custom alias]] with snake_case_name";
	const match = findAnchorMatch(rendered, rawAnchor);
	assert.ok(match);
	assert.equal(
		rendered.slice(match.start, match.end),
		"Use bold text, inline code, and custom alias with snake_case_name"
	);
});

test("stripMarkdownForAnchor preserves snake_case identifiers while stripping formatting", () => {
	assert.equal(
		stripMarkdownForAnchor("**bold** and _italic_ and my_var_name and [link](https://example.com)"),
		"bold and italic and my_var_name and link"
	);
});

test("requireContextMatch prevents false-positive per-section matches on wrong section", () => {
	const wrongSection = "The initial plan is simple and fast.";
	const rightSection = "Our backup plan is complex and resilient.";

	assert.equal(
		findAnchorMatch(wrongSection, "plan", "Our backup", "is complex", {
			requireContextMatch: true,
		}),
		null
	);

	const match = findAnchorMatch(rightSection, "plan", "Our backup", "is complex", {
		requireContextMatch: true,
	});
	assert.ok(match);
	assert.equal(rightSection.slice(match.start, match.end), "plan");
});

test("returns null when anchor is not present", () => {
	assert.equal(findAnchorMatch("Hello world", "missing text"), null);
	assert.equal(findAnchorMatch("Hello world", "   "), null);
});

test("findAnchorInMarkdownSource locates rendered Reading Mode quotes inside formatted Markdown and tables", () => {
	const md = [
		"# Title",
		"",
		"Intro with **bold phrase** and [[Design Doc|the spec]].",
		"",
		"| Service | Owner | Status |",
		"| --- | --- | --- |",
		"| Relay | Tim | Active |",
	].join("\n");

	const formattedMatch = findAnchorInMarkdownSource(md, "bold phrase and the spec");
	assert.ok(formattedMatch);
	assert.equal(offsetToLineNumber(md, formattedMatch.start), 2);

	const tableMatch = findAnchorInMarkdownSource(md, "Relay Tim");
	assert.ok(tableMatch);
	assert.equal(offsetToLineNumber(md, tableMatch.start), 6);
});

test("sortThreadsByDocumentOrder orders note-level first, then anchored top-to-bottom, then unmatched", () => {
	const md = "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.";
	const makeThread = (id: string, anchor?: string): CommentThread => ({
		id,
		status: "open",
		anchor,
		extraMeta: {},
		messages: [{ author: "Tim", timestamp: "2026-12-10T00:00:00Z", body: "x" }],
	});

	const ordered = sortThreadsByDocumentOrder(
		[
			makeThread("t-third", "Third paragraph."),
			makeThread("t-orphan", "Does not exist"),
			makeThread("t-note"),
			makeThread("t-first", "First paragraph."),
			makeThread("t-second", "Second paragraph."),
		],
		md
	);

	assert.deepEqual(
		ordered.map((t) => t.id),
		["t-note", "t-first", "t-second", "t-third", "t-orphan"]
	);
});

test("STRUCTURAL_PARENT_TAGS protects table rows and lists from inline DOM injection", () => {
	for (const tag of ["TABLE", "THEAD", "TBODY", "TFOOT", "TR", "COLGROUP", "UL", "OL", "DL"]) {
		assert.equal(STRUCTURAL_PARENT_TAGS.has(tag), true);
	}
	assert.equal(STRUCTURAL_PARENT_TAGS.has("TD"), false);
	assert.equal(STRUCTURAL_PARENT_TAGS.has("TH"), false);
	assert.equal(STRUCTURAL_PARENT_TAGS.has("LI"), false);
});
