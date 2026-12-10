import assert from "node:assert/strict";
import test from "node:test";
import {
	authorColorIndex,
	authorInitials,
	generateThreadId,
	parseCommentDocument,
	serializeCommentDocument,
} from "../src/format.ts";
import { SCHEMA_VERSION, type CommentDocument } from "../src/types.ts";

test("round-trips a full comment document losslessly and deterministically", () => {
	const doc: CommentDocument = {
		schema: SCHEMA_VERSION,
		target: "notes/architecture.md",
		extraFrontmatter: {
			review_owner: "Tim",
		},
		threads: [
			{
				id: "c-20261208-a1b2",
				status: "open",
				anchor: "syncs cleanly across desktop and mobile",
				heading: "Sync Design",
				contextBefore: "The vault",
				contextAfter: "without plugin JSON.",
				extraMeta: {
					priority: "high",
				},
				messages: [
					{
						author: "Tim",
						timestamp: "2026-12-08T19:45:00Z",
						body: "Can a bot append directly to this file?\n\n- Check git diffs\n- Check [[Vault Rules]]",
					},
					{
						author: "Digi",
						timestamp: "2026-12-08T19:47:30Z",
						body: "Yes — plain Markdown with no JSON escaping required.",
					},
				],
			},
			{
				id: "c-20261208-z9y8",
				status: "resolved",
				resolvedBy: "Tim",
				resolvedAt: "2026-12-08T20:01:00Z",
				extraMeta: {},
				messages: [
					{
						author: "Antigravity",
						timestamp: "2026-12-08T19:50:00Z",
						body: "Note-level feedback without an inline anchor.",
					},
				],
			},
		],
	};

	const serialized1 = serializeCommentDocument(doc);
	const parsed = parseCommentDocument(serialized1);
	const serialized2 = serializeCommentDocument(parsed);

	assert.equal(serialized2, serialized1);
	assert.equal(parsed.target, "notes/architecture.md");
	assert.equal(parsed.extraFrontmatter.review_owner, "Tim");
	assert.equal(parsed.threads.length, 2);
	assert.equal(parsed.threads[0].extraMeta.priority, "high");
	assert.equal(parsed.threads[0].messages.length, 2);
	assert.equal(parsed.threads[1].status, "resolved");
	assert.equal(parsed.threads[1].resolvedBy, "Tim");
});

test("parses minimal hand-written and bot-written comment files tolerantly", () => {
	const raw = `## Thread bot-review-1

- status: open
> Quoted text using blockquote syntax

### **Digi** · \`2026-12-08 20:10\`

Please clarify step 2 before shipping.
`;

	const doc = parseCommentDocument(raw, "notes/release.md");
	assert.equal(doc.target, "notes/release.md");
	assert.equal(doc.threads.length, 1);
	assert.equal(doc.threads[0].id, "bot-review-1");
	assert.equal(doc.threads[0].anchor, "Quoted text using blockquote syntax");
	assert.equal(doc.threads[0].messages.length, 1);
	assert.equal(doc.threads[0].messages[0].author, "Digi");
	assert.equal(doc.threads[0].messages[0].timestamp, "2026-12-08 20:10");
	assert.equal(doc.threads[0].messages[0].body, "Please clarify step 2 before shipping.");
});

test("does not split threads or messages inside fenced code blocks", () => {
	const raw = `---
schema: vault-comments/v1
target: notes/example.md
---

## Thread c-20261208-code

- status: open

### Antigravity | 2026-12-08T20:00:00Z

Here is an example of the format:

\`\`\`markdown
## Thread fake-thread

### FakeBot | 2026-12-08T20:01:00Z

Inside code block!
\`\`\`

That should stay in one message.
`;

	const doc = parseCommentDocument(raw);
	assert.equal(doc.threads.length, 1);
	assert.equal(doc.threads[0].messages.length, 1);
	assert.match(doc.threads[0].messages[0].body, /## Thread fake-thread/);
	assert.match(doc.threads[0].messages[0].body, /That should stay in one message\./);
});

test("helper utilities produce valid IDs, initials, and deterministic color buckets", () => {
	const id = generateThreadId(new Date("2026-12-08T19:45:00Z"));
	assert.match(id, /^c-20261208-[a-z0-9]{4}$/);
	assert.equal(authorInitials("Tim McGee"), "TM");
	assert.equal(authorInitials("Digi"), "DI");
	assert.equal(authorColorIndex("Tim"), authorColorIndex("tim"));
	assert.ok(authorColorIndex("Antigravity") >= 0 && authorColorIndex("Antigravity") < 8);
});

test("round-trips quoted YAML frontmatter values with special characters", () => {
	const doc: CommentDocument = {
		schema: SCHEMA_VERSION,
		target: 'notes/Q1: "Launch" Plan.md',
		extraFrontmatter: {
			note: 'Contains "quotes" and: colons',
		},
		threads: [],
	};
	const serialized = serializeCommentDocument(doc);
	const parsed = parseCommentDocument(serialized);
	assert.equal(parsed.target, doc.target);
	assert.equal(parsed.extraFrontmatter.note, doc.extraFrontmatter.note);
});
