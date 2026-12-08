import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveMemoryStoreRoot(explicitRoot) {
  return explicitRoot || process.env.AGENT_LEARNING_GATE_MEMORY_DIR || path.join(os.homedir(), ".agent-learning-gate", "memory");
}

export function getMemoryLayout(explicitRoot) {
  const root = resolveMemoryStoreRoot(explicitRoot);
  const dataDir = path.join(root, "data");
  return {
    root,
    dataDir,
    proposalsDir: path.join(root, "proposals"),
    jobsDir: path.join(root, "jobs"),
    preferencesJson: path.join(dataDir, "preferences.json"),
    preferencesMd: path.join(root, "preferences.md"),
    ruledOutJson: path.join(dataDir, "ruled-out.json"),
    ruledOutMd: path.join(root, "ruled-out.md"),
    workflowsJson: path.join(dataDir, "workflows.json"),
    workflowsMd: path.join(root, "workflows.md"),
    stateJson: path.join(dataDir, "state.json"),
    pendingStateJson: path.join(dataDir, "pending_state.json"),
  };
}

export function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

export function gitCommitLocal(repoDir, message) {
  if (!fs.existsSync(path.join(repoDir, ".git"))) return false;
  const add = spawnSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore" });
  if (add.status !== 0) return false;
  const diff = spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: repoDir });
  if (diff.status === 0) return false;
  const commit = spawnSync(
    "git",
    ["-c", "user.name=Agent Learning Gate", "-c", "user.email=agent-learning-gate@example.com", "commit", "-m", message],
    { cwd: repoDir, stdio: "ignore" },
  );
  return commit.status === 0;
}

export function initMemoryStore(explicitRoot, enableGit = true) {
  const layout = getMemoryLayout(explicitRoot);
  fs.mkdirSync(layout.root, { recursive: true });
  fs.mkdirSync(layout.dataDir, { recursive: true });
  fs.mkdirSync(layout.proposalsDir, { recursive: true });
  fs.mkdirSync(layout.jobsDir, { recursive: true });

  if (!fs.existsSync(layout.preferencesJson)) writeAtomic(layout.preferencesJson, "[]\n");
  if (!fs.existsSync(layout.ruledOutJson)) writeAtomic(layout.ruledOutJson, "[]\n");
  if (!fs.existsSync(layout.workflowsJson)) writeAtomic(layout.workflowsJson, "[]\n");
  if (!fs.existsSync(layout.stateJson)) {
    writeAtomic(layout.stateJson, `${JSON.stringify({ version: 1, processedSessions: {} }, null, 2)}\n`);
  }

  renderMemoryMarkdownViews(layout);

  if (enableGit && !fs.existsSync(path.join(layout.root, ".git"))) {
    spawnSync("git", ["init"], { cwd: layout.root, stdio: "ignore" });
    writeAtomic(path.join(layout.root, ".gitignore"), "jobs/\ndata/pending_state.json\n*.tmp-*\n");
    gitCommitLocal(layout.root, "chore(memory): initialize local memory truth store");
  }

  return layout;
}

export function loadPreferences(layout) {
  if (!fs.existsSync(layout.preferencesJson)) return [];
  return JSON.parse(fs.readFileSync(layout.preferencesJson, "utf8"));
}

export function savePreferences(layout, items) {
  writeAtomic(layout.preferencesJson, `${JSON.stringify(items, null, 2)}\n`);
  renderMemoryMarkdownViews(layout);
}

export function loadRuledOut(layout) {
  if (!fs.existsSync(layout.ruledOutJson)) return [];
  return JSON.parse(fs.readFileSync(layout.ruledOutJson, "utf8"));
}

export function saveRuledOut(layout, items) {
  writeAtomic(layout.ruledOutJson, `${JSON.stringify(items, null, 2)}\n`);
  renderMemoryMarkdownViews(layout);
}

export function loadWorkflows(layout) {
  if (!fs.existsSync(layout.workflowsJson)) return [];
  return JSON.parse(fs.readFileSync(layout.workflowsJson, "utf8"));
}

export function saveWorkflows(layout, items) {
  writeAtomic(layout.workflowsJson, `${JSON.stringify(items, null, 2)}\n`);
  renderMemoryMarkdownViews(layout);
}

export function loadMemoryState(layout) {
  if (!fs.existsSync(layout.stateJson)) {
    return { version: 1, processedSessions: {} };
  }
  return JSON.parse(fs.readFileSync(layout.stateJson, "utf8"));
}

export function savePendingMemoryState(layout, state) {
  writeAtomic(layout.pendingStateJson, `${JSON.stringify(state, null, 2)}\n`);
}

export function promotePendingMemoryState(layout) {
  if (!fs.existsSync(layout.pendingStateJson)) return false;
  const pending = JSON.parse(fs.readFileSync(layout.pendingStateJson, "utf8"));
  pending.lastCommittedAt = new Date().toISOString();
  writeAtomic(layout.stateJson, `${JSON.stringify(pending, null, 2)}\n`);
  fs.unlinkSync(layout.pendingStateJson);
  return true;
}

export function loadMemoryProposals(layout) {
  if (!fs.existsSync(layout.proposalsDir)) return [];
  const files = fs.readdirSync(layout.proposalsDir).filter((f) => f.endsWith(".json")).sort();
  const list = [];
  for (const file of files) {
    try {
      list.push(JSON.parse(fs.readFileSync(path.join(layout.proposalsDir, file), "utf8")));
    } catch {
      // Skip malformed files
    }
  }
  return list;
}

export function saveMemoryProposal(layout, proposal) {
  fs.mkdirSync(layout.proposalsDir, { recursive: true });
  const filePath = path.join(layout.proposalsDir, `${proposal.id}.json`);
  writeAtomic(filePath, `${JSON.stringify(proposal, null, 2)}\n`);
  return filePath;
}

export function removeMemoryProposal(layout, id) {
  const filePath = path.join(layout.proposalsDir, `${id}.json`);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
}

export function clearEphemeralJobs(layout) {
  if (!fs.existsSync(layout.jobsDir)) return 0;
  let removed = 0;
  for (const name of fs.readdirSync(layout.jobsDir)) {
    if (name.endsWith(".md") || name.endsWith(".jsonl") || name.endsWith(".txt")) {
      fs.unlinkSync(path.join(layout.jobsDir, name));
      removed++;
    }
  }
  return removed;
}

export function renderMemoryMarkdownViews(layout) {
  const prefs = loadPreferences(layout);
  const prefLines = [
    "# Approved Contrastive Preferences",
    "",
    "> Managed by `agent-learning-gate memory` (local-first). Each preference pairs what to prefer with what to avoid.",
    "",
  ];
  if (prefs.length === 0) {
    prefLines.push("_No approved preferences yet._", "");
  } else {
    for (const p of prefs) {
      prefLines.push(`## ${p.title} (\`${p.id}\`)`);
      prefLines.push(`- **Scope**: \`${p.scope}\``);
      prefLines.push(`- **Prefer**: ${p.prefer}`);
      prefLines.push(`- **Avoid**: ${p.avoid}`);
      if (p.beforeAfter) {
        prefLines.push(`- **Before (avoid)**: ${p.beforeAfter.before}`);
        prefLines.push(`- **After (prefer)**: ${p.beforeAfter.after}`);
      }
      prefLines.push(`- **Evidence**: \`${p.evidence.host}\` / \`${p.evidence.sessionId}\` — "${p.evidence.excerpt}"`);
      prefLines.push("");
    }
  }
  writeAtomic(layout.preferencesMd, prefLines.join("\n"));

  const ruled = loadRuledOut(layout);
  const ruledLines = [
    "# Approved Ruled-Out Engineering Paths",
    "",
    "> Managed by `agent-learning-gate memory` (local-first). Prevents agents from retrying disproven approaches.",
    "",
  ];
  if (ruled.length === 0) {
    ruledLines.push("_No ruled-out paths yet._", "");
  } else {
    for (const r of ruled) {
      ruledLines.push(`## ${r.title} (\`${r.id}\`) [${r.status}]`);
      ruledLines.push(`- **Repo**: \`${r.repo}\``);
      if (Array.isArray(r.paths) && r.paths.length > 0) {
        ruledLines.push(`- **Watched Paths**: ${r.paths.map((x) => `\`${x}\``).join(", ")}`);
      }
      ruledLines.push(`- **Failed Approach**: ${r.failedApproach}`);
      ruledLines.push(`- **Why It Failed**: ${r.whyFailed}`);
      ruledLines.push(`- **Evidence**: \`${r.evidence.host}\` / \`${r.evidence.sessionId}\` — "${r.evidence.excerpt}"`);
      if (r.gitHead) {
        ruledLines.push(`- **Recorded At Commit**: \`${r.gitHead}\``);
      }
      ruledLines.push("");
    }
  }
  writeAtomic(layout.ruledOutMd, ruledLines.join("\n"));

  const workflows = loadWorkflows(layout);
  const wfLines = [
    "# Approved Reusable Workflows",
    "",
    "> Managed by `agent-learning-gate memory` (local-first). Captures repeatable multi-step procedures with explicit verification.",
    "",
  ];
  if (workflows.length === 0) {
    wfLines.push("_No approved workflows yet._", "");
  } else {
    for (const w of workflows) {
      wfLines.push(`## ${w.title} (\`${w.id}\`)`);
      wfLines.push(`- **Trigger**: ${w.trigger}`);
      wfLines.push("- **Steps**:");
      for (let i = 0; i < (w.steps || []).length; i++) {
        wfLines.push(`  ${i + 1}. ${w.steps[i]}`);
      }
      wfLines.push(`- **Verification**: ${w.verification}`);
      wfLines.push(`- **Evidence**: \`${w.evidence.host}\` / \`${w.evidence.sessionId}\` — "${w.evidence.excerpt}"`);
      wfLines.push("");
    }
  }
  writeAtomic(layout.workflowsMd, wfLines.join("\n"));
}
