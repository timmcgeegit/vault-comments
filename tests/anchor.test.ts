import assert from "node:assert/strict";
import test from "node:test";
import { findAnchorMatch, stripMarkdownForAnchor } from "../src/anchor.ts";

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
