import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeAtomic } from "./memory-store.mjs";

const START_MARKER = "<!-- agent-learning-gate:start -->";
const END_MARKER = "<!-- agent-learning-gate:end -->";

export function getDefaultSyncTargets(hosts, homeDir = os.homedir()) {
  const map = {
    "claude-code": {
      host: "claude-code",
      path: path.join(homeDir, ".claude", "CLAUDE.md"),
      format: "markdown_block",
    },
    codex: {
      host: "codex",
      path: path.join(homeDir, ".codex", "AGENTS.md"),
      format: "markdown_block",
    },
    pi: {
      host: "pi",
      path: path.join(homeDir, ".pi", "agent", "skills", "agent-learning-gate-memory", "SKILL.md"),
      format: "skill_file",
    },
    antigravity: {
      host: "antigravity",
      path: path.join(homeDir, ".agents", "skills", "agent-learning-gate-memory", "SKILL.md"),
      format: "skill_file",
    },
  };
  return hosts.map((h) => map[h]).filter(Boolean);
}

export function renderCompiledMemoryBody(prefs = [], ruledOut = [], workflows = []) {
  const activePrefs = prefs.filter((p) => p.status === "approved");
  const activeRuled = ruledOut.filter((r) => r.status === "approved");
  const activeWorkflows = workflows.filter((w) => w.status === "approved");

  const lines = [
    "## Governed Contrastive Preferences & Ruled-Out Paths (`agent-learning-gate`)",
    "",
    "_Auto-compiled from local memory truth store. Manage via `agent-learning-gate memory`._",
    "",
  ];

  if (activePrefs.length > 0) {
    lines.push("### Contrastive Preferences (Prefer vs. Avoid)");
    for (const p of activePrefs) {
      lines.push(`- **[${p.scope}] ${p.title}**`);
      lines.push(`  - Prefer: ${p.prefer}`);
      lines.push(`  - Avoid: ${p.avoid}`);
      if (p.beforeAfter) {
        lines.push(`  - Contrast: ❌ "${p.beforeAfter.before}" → ✅ "${p.beforeAfter.after}"`);
      }
    }
    lines.push("");
  }

  if (activeRuled.length > 0) {
    lines.push("### Ruled-Out Engineering Paths (Do Not Retry)");
    for (const r of activeRuled) {
      lines.push(`- **[${r.repo}] ${r.title}**: Do not retry "${r.failedApproach}" — failed because: ${r.whyFailed}`);
    }
    lines.push("");
  }

  if (activeWorkflows.length > 0) {
    lines.push("### Reusable Workflows");
    for (const w of activeWorkflows) {
      lines.push(`- **${w.title}** (when: ${w.trigger})`);
      lines.push(`  - Steps: ${(w.steps || []).join(" -> ")}`);
      lines.push(`  - Verify: ${w.verification}`);
    }
    lines.push("");
  }

  if (activePrefs.length === 0 && activeRuled.length === 0 && activeWorkflows.length === 0) {
    lines.push("_No approved rules compiled yet._", "");
  }

  return lines.join("\n").trim();
}

export function mergeManagedBlock(existingContent, compiledBody) {
  const block = `${START_MARKER}\n${compiledBody}\n${END_MARKER}`;
  const startIdx = existingContent.indexOf(START_MARKER);
  const endIdx = existingContent.indexOf(END_MARKER);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existingContent.slice(0, startIdx).trimEnd();
    const after = existingContent.slice(endIdx + END_MARKER.length).trimStart();
    return `${[before, block, after].filter((x) => x.length > 0).join("\n\n")}\n`;
  }

  const trimmed = existingContent.trimEnd();
  if (!trimmed) return `${block}\n`;
  return `${trimmed}\n\n${block}\n`;
}

export function renderSkillFile(compiledBody) {
  const frontmatter = [
    "---",
    "name: agent-learning-gate-memory",
    "description: Governed contrastive preferences (prefer vs avoid) and ruled-out engineering paths synced across local coding agents.",
    "---",
    "",
  ].join("\n");
  return `${frontmatter}${START_MARKER}\n${compiledBody}\n${END_MARKER}\n`;
}

export function syncMemoryTargets(prefs, ruledOut, targets, write = false, workflows = []) {
  const compiled = renderCompiledMemoryBody(prefs, ruledOut, workflows);
  const results = [];

  for (const target of targets) {
    const existing = fs.existsSync(target.path) ? fs.readFileSync(target.path, "utf8") : "";
    const nextContent =
      target.format === "skill_file" ? renderSkillFile(compiled) : mergeManagedBlock(existing, compiled);

    if (nextContent === existing) {
      results.push({ host: target.host, path: target.path, action: "unchanged", bytes: nextContent.length });
      continue;
    }

    if (write) {
      writeAtomic(target.path, nextContent);
      results.push({ host: target.host, path: target.path, action: "written", bytes: nextContent.length });
    } else {
      results.push({ host: target.host, path: target.path, action: "would_write", bytes: nextContent.length });
    }
  }

  return results;
}
