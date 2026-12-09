import assert from "node:assert/strict";
import test from "node:test";
import { findAnchorMatch } from "../src/anchor.ts";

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

test("returns null when anchor is not present", () => {
	assert.equal(findAnchorMatch("Hello world", "missing text"), null);
	assert.equal(findAnchorMatch("Hello world", "   "), null);
});
