import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { evaluateMemoryProposal } from "../lib/contrastive-gate.mjs";
import { runMemory } from "../lib/memory-cli.mjs";
import {
  initMemoryStore,
  loadMemoryState,
  loadPreferences,
  saveMemoryProposal,
} from "../lib/memory-store.mjs";
import { mergeManagedBlock, syncMemoryTargets } from "../lib/sync-compiler.mjs";
import {
  buildSessionDigest,
  parseClaudeTranscript,
  parseCodexTranscript,
  parsePiTranscript,
} from "../lib/transcripts.mjs";

test("language-agnostic session projection preserves indirect ZH/EN feedback without regex and tracks behavioral hints", () => {
  const longAssistantReply = "A".repeat(220) + " — added disclaimer banner and extra decorative widget.";
  const claudeRaw = [
    JSON.stringify({
      type: "assistant",
      sessionId: "sess-c1",
      cwd: "/tmp/demo",
      message: { role: "assistant", content: [{ type: "text", text: longAssistantReply }] },
    }),
    // Soft indirect critique with zero negation keywords
    JSON.stringify({
      type: "user",
      sessionId: "sess-c1",
      cwd: "/tmp/demo",
      message: { role: "user", content: "这个声明有必要吗hhh" },
    }),
  ].join("\n");

  const claudeDigest = buildSessionDigest(parseClaudeTranscript("/tmp/sess-c1.jsonl", claudeRaw));
  assert.ok(claudeDigest);
  assert.equal(claudeDigest.userTurnCount, 1);
  assert.ok(claudeDigest.behavioralHints.some((h) => h.startsWith("short_followup:")));
  assert.ok(claudeDigest.dialogue.some((t) => t.role === "user" && t.text.includes("这个声明有必要吗")));

  const piRaw = [
    JSON.stringify({ type: "session", id: "sess-p1", cwd: "/tmp/pi" }),
    JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: longAssistantReply }] } }),
    // Soft English critique with zero negation keywords
    JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "feels a bit noisy, maybe cleaner?" }] } }),
  ].join("\n");

  const piDigest = buildSessionDigest(parsePiTranscript("/tmp/pi.jsonl", piRaw));
  assert.ok(piDigest);
  assert.equal(piDigest.host, "pi");
  assert.ok(piDigest.dialogue.some((t) => t.text.includes("feels a bit noisy")));

  const codexRaw = [
    JSON.stringify({ type: "session_meta", payload: { session_id: "sess-x1", cwd: "/tmp/app" } }),
    JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call_output", output: "Error: SQLITE_BUSY" } }),
    JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call_output", output: "Command exited with code 1: SQLITE_BUSY" } }),
    JSON.stringify({ type: "response_item", payload: { role: "assistant", content: [{ type: "output_text", text: "Enabled WAL mode." }] } }),
  ].join("\n");

  const codexDigest = buildSessionDigest(parseCodexTranscript("/tmp/rollout-1.jsonl", codexRaw));
  assert.ok(codexDigest);
  assert.equal(codexDigest.failureStreaks.length, 1);
  assert.ok(codexDigest.behavioralHints.some((h) => h.startsWith("tool_error_streak:")));

  // Exclude terms filter out matching sessions cleanly
  const excluded = buildSessionDigest(parsePiTranscript("/tmp/pi.jsonl", piRaw), { excludeTerms: ["noisy"] });
  assert.equal(excluded, null);
});

test("contrastive gate enforces prefer+avoid pairs and detects polarity conflicts", () => {
  const validPref = {
    id: "pref-natural-prose",
    kind: "preference",
    title: "自然表达，拒绝 AI 腔",
    scope: "writing",
    prefer: "直接给结论和具体数字，像同事口头同步一样自然克制",
    avoid: "禁止使用总而言之、值得注意的是等套话和三段式排比",
    evidence: { host: "claude-code", sessionId: "sess-1", excerpt: "不要写得AI味这么浓，别用总而言之" },
    status: "pending",
    createdAt: "2026-12-08T10:00:00Z",
  };

  assert.equal(evaluateMemoryProposal(validPref, [], []).passed, true);

  const vague = { ...validPref, id: "pref-vague", prefer: "写好一点", avoid: "" };
  const vagueReport = evaluateMemoryProposal(vague, [], []);
  assert.equal(vagueReport.passed, false);
  assert.ok(vagueReport.issues.some((i) => i.code === "MISSING_CONTRASTIVE_PAIR"));
  assert.ok(vagueReport.issues.some((i) => i.code === "VAGUE_RULE"));

  const conflict = {
    ...validPref,
    id: "pref-conflict",
    prefer: "使用总而言之、值得注意的是等套话和三段式排比增强正式感",
    avoid: "避免过于口语化的短句",
  };
  const conflictReport = evaluateMemoryProposal(conflict, [{ ...validPref, status: "approved" }], []);
  assert.equal(conflictReport.passed, false);
  assert.ok(conflictReport.issues.some((i) => i.code === "CONFLICT"));
});

test("memory CLI prepare (--exclude) -> approve -> commit -> sync works end-to-end locally", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "alg-memory-v2-"));
  try {
    const fakeHome = path.join(tmp, "home");
    const storeDir = path.join(tmp, "store");
    const piDir = path.join(fakeHome, ".pi", "agent", "sessions", "proj");
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(
      path.join(piDir, "s1.jsonl"),
      [
        JSON.stringify({ type: "session", id: "pi-s1", cwd: "/tmp/proj" }),
        JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "总而言之，值得注意的是..." }] } }),
        JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "这个声明有必要吗hhh" }] } }),
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(piDir, "s2-skip.jsonl"),
      [
        JSON.stringify({ type: "session", id: "pi-s2", cwd: "/tmp/secret-proj" }),
        JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "internal-only session" }] } }),
      ].join("\n"),
      "utf8",
    );

    const layout = initMemoryStore(storeDir, true);
    assert.equal(fs.existsSync(path.join(storeDir, ".git")), true);

    assert.equal(
      runMemory(
        ["memory", "prepare", "--store-dir", storeDir, "--home-dir", fakeHome, "--hosts", "pi", "--exclude", "secret-proj"],
        "json",
      ),
      0,
    );
    assert.equal(fs.existsSync(path.join(layout.jobsDir, "EXTRACT_JOB.md")), true);
    const digestLines = fs.readFileSync(path.join(layout.jobsDir, "sessions_digest.jsonl"), "utf8").trim().split("\n");
    assert.equal(digestLines.length, 1);
    assert.equal(Object.keys(loadMemoryState(layout).processedSessions).length, 0);

    saveMemoryProposal(layout, {
      id: "pref-natural",
      kind: "preference",
      title: "自然表达，拒绝 AI 腔",
      scope: "writing",
      prefer: "直接给结论和具体例子，像同事口头同步一样自然",
      avoid: "避免总而言之、值得注意的是等 AI 套话",
      beforeAfter: { before: "总而言之，值得注意的是...", after: "构建时间从 40s 降到了 12s。" },
      evidence: { host: "pi", sessionId: "pi-s1", excerpt: "这个声明有必要吗hhh" },
      status: "pending",
      createdAt: "2026-12-08T10:00:00Z",
    });

    saveMemoryProposal(layout, {
      id: "wf-ui-replica-qa",
      kind: "workflow",
      title: "UI 设计稿 1:1 复刻并排自检流",
      trigger: "按设计稿图片还原 HTML/CSS 页面时",
      steps: [
        "确认原图物理与逻辑画布尺寸并完成初版实现",
        "将原图与生成页拼到同一 HTML 左右并排对照，逐项校准字体、字号、图标与线条",
      ],
      verification: "并排对照页目视无字体偏差、遮挡或多余分割线",
      evidence: { host: "pi", sessionId: "pi-s1", excerpt: "你把原来的图片，和你生成的页面，拼到同一个html左右两侧" },
      status: "pending",
      createdAt: "2026-12-08T10:00:00Z",
    });

    assert.equal(runMemory(["memory", "check", "--store-dir", storeDir], "json"), 0);
    assert.equal(runMemory(["memory", "approve", "pref-natural", "--store-dir", storeDir], "text"), 0);
    assert.equal(runMemory(["memory", "approve", "wf-ui-replica-qa", "--store-dir", storeDir], "text"), 0);
    assert.equal(runMemory(["memory", "commit", "--store-dir", storeDir], "json"), 0);

    assert.equal(loadPreferences(layout).length, 1);
    assert.equal(Object.keys(loadMemoryState(layout).processedSessions).length, 1);
    assert.ok(fs.readFileSync(layout.preferencesMd, "utf8").includes("自然表达"));

    const claudeMd = path.join(fakeHome, ".claude", "CLAUDE.md");
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });
    fs.writeFileSync(claudeMd, "# Hand-written manual rule\n", "utf8");

    const merged = mergeManagedBlock("# Keep me", "body");
    assert.ok(merged.includes("# Keep me"));

    const syncRes = syncMemoryTargets(
      loadPreferences(layout),
      [],
      [
        { host: "claude-code", path: claudeMd, format: "markdown_block" },
        { host: "pi", path: path.join(fakeHome, ".pi", "agent", "skills", "agent-learning-gate-memory", "SKILL.md"), format: "skill_file" },
      ],
      true,
    );
    assert.equal(syncRes.every((r) => r.action === "written"), true);
    const updatedClaude = fs.readFileSync(claudeMd, "utf8");
    assert.ok(updatedClaude.includes("# Hand-written manual rule"));
    assert.ok(updatedClaude.includes("自然表达，拒绝 AI 腔"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
