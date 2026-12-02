import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeMyersHunks,
  hasExcalidrawFrontmatter,
  isAutoMergeEligiblePath,
  normalizeLineEndings,
  threeWayMergeMarkdown,
  validateYamlFrontmatter
} from "../src/merge-3way.ts";

void describe("merge-3way — zero-dependency Myers 3-way Markdown merger", () => {
  void it("merges non-overlapping edits at top and bottom of a note", () => {
    const base = ["# Title", "", "Intro paragraph", "", "Middle section", "", "Footer"].join("\n");
    const local = ["# Title (Updated)", "", "Intro paragraph", "", "Middle section", "", "Footer"].join("\n");
    const remote = ["# Title", "", "Intro paragraph", "", "Middle section", "", "Footer — edited on phone"].join("\n");

    const res = threeWayMergeMarkdown({ path: "notes/daily.md", baseText: base, localText: local, remoteText: remote });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.identicalAfterNormalize, false);
      assert.equal(
        res.mergedText,
        ["# Title (Updated)", "", "Intro paragraph", "", "Middle section", "", "Footer — edited on phone"].join("\n")
      );
    }
  });

  void it("merges independent insertions at different anchors cleanly", () => {
    const base = ["Line 1", "Line 2", "Line 3", "Line 4"].join("\n");
    const local = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4"].join("\n");
    const remote = ["Line 1", "Line 2", "Line 3", "Line 4", "Line 5"].join("\n");

    const res = threeWayMergeMarkdown({ path: "a.md", baseText: base, localText: local, remoteText: remote });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.mergedText, ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4", "Line 5"].join("\n"));
    }
  });

  void it("deduplicates identical edits made on both devices at the same line", () => {
    const base = ["A", "B", "C"].join("\n");
    const local = ["A", "B-fixed", "C", "Local tail"].join("\n");
    const remote = ["A", "B-fixed", "C"].join("\n");

    const res = threeWayMergeMarkdown({ path: "a.md", baseText: base, localText: local, remoteText: remote });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.mergedText, ["A", "B-fixed", "C", "Local tail"].join("\n"));
    }
  });

  void it("treats CRLF vs LF-only differences as identical after normalization", () => {
    const base = "One\nTwo\nThree\n";
    const local = "One\r\nTwo\r\nThree\r\n";
    const remote = "One\nTwo\nThree\n";

    const res = threeWayMergeMarkdown({ path: "win.md", baseText: base, localText: local, remoteText: remote });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.identicalAfterNormalize, true);
    }
  });

  void it("normalizes CRLF/LF during 3-way merge and preserves local line endings", () => {
    const base = "Line 1\nLine 2\nLine 3\n";
    const local = "Line 1 (Windows)\r\nLine 2\r\nLine 3\r\n";
    const remote = "Line 1\nLine 2\nLine 3 (Android)\n";

    const res = threeWayMergeMarkdown({ path: "cross-os.md", baseText: base, localText: local, remoteText: remote });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.mergedText, "Line 1 (Windows)\r\nLine 2\r\nLine 3 (Android)\r\n");
    }
  });

  void it("reports overlapping-edit when both devices edit the same line differently", () => {
    const base = ["Header", "Shared line", "Footer"].join("\n");
    const local = ["Header", "Laptop edit", "Footer"].join("\n");
    const remote = ["Header", "Phone edit", "Footer"].join("\n");

    const res = threeWayMergeMarkdown({ path: "conflict.md", baseText: base, localText: local, remoteText: remote });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, "overlapping-edit");
    }
  });

  void it("rejects merged output with duplicate top-level YAML frontmatter keys", () => {
    const base = ["---", "title: Draft", "status: open", "---", "", "Body"].join("\n");
    const local = ["---", "title: Draft", "tags: [work]", "status: open", "---", "", "Body"].join("\n");
    const remote = ["---", "title: Draft", "status: open", "tags: [home]", "---", "", "Body"].join("\n");

    const res = threeWayMergeMarkdown({ path: "yaml-dup.md", baseText: base, localText: local, remoteText: remote });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.reason, "yaml-invalid");
    }
  });

  void it("rejects merged output with unclosed YAML frontmatter", () => {
    assert.equal(validateYamlFrontmatter("---\ntitle: Broken\nbody without closing"), false);
    assert.equal(validateYamlFrontmatter("---\ntitle: Good\ntags:\n  - a\n  - b\n---\nBody"), true);
  });

  void it("excludes .excalidraw.md, .canvas, .json, and binary files from auto-merge", () => {
    assert.equal(isAutoMergeEligiblePath("notes/ok.md"), true);
    assert.equal(isAutoMergeEligiblePath("drawings/arch.excalidraw.md"), false);
    assert.equal(isAutoMergeEligiblePath("boards/mindmap.canvas"), false);
    assert.equal(isAutoMergeEligiblePath("data/config.json"), false);
    assert.equal(isAutoMergeEligiblePath("images/photo.png"), false);

    const canvasRes = threeWayMergeMarkdown({
      path: "boards/mindmap.canvas",
      baseText: "{}",
      localText: "{\"a\":1}",
      remoteText: "{\"b\":2}"
    });
    assert.equal(canvasRes.ok, false);
    if (!canvasRes.ok) assert.equal(canvasRes.reason, "non-markdown");
  });

  void it("excludes Markdown notes containing excalidraw-plugin frontmatter", () => {
    const base = "---\nexcalidraw-plugin: parsed\n---\nDrawing";
    const local = "---\nexcalidraw-plugin: parsed\n---\nDrawing 1";
    const remote = "---\nexcalidraw-plugin: parsed\n---\nDrawing 2";
    assert.equal(hasExcalidrawFrontmatter(base), true);

    const res = threeWayMergeMarkdown({ path: "sketch.md", baseText: base, localText: local, remoteText: remote });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "non-markdown");
  });

  void it("enforces mobile safety size cap (> 512 KB falls back cleanly)", () => {
    const huge = "x".repeat(520 * 1024);
    const res = threeWayMergeMarkdown({
      path: "huge.md",
      baseText: huge,
      localText: `${huge}\nlocal`,
      remoteText: `${huge}\nremote`
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.reason, "overlapping-edit");
  });

  void it("computes Myers hunks and normalizes mixed line endings deterministically", () => {
    const norm = normalizeLineEndings("a\r\nb\nc\r\n");
    assert.equal(norm.eol, "\r\n");
    assert.equal(norm.normalized, "a\nb\nc\n");

    const hunks = computeMyersHunks(["a", "b", "c"], ["a", "x", "c", "d"]);
    assert.ok(hunks);
    assert.equal(hunks.length, 2);
  });
});
