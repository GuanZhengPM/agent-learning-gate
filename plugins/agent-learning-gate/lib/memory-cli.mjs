import path from "node:path";
import process from "node:process";

import { EXIT_CODES } from "./constants.mjs";
import { checkRuledOutStaleness, evaluateMemoryProposal } from "./contrastive-gate.mjs";
import {
  clearEphemeralJobs,
  gitCommitLocal,
  initMemoryStore,
  loadMemoryProposals,
  loadMemoryState,
  loadPreferences,
  loadRuledOut,
  loadWorkflows,
  promotePendingMemoryState,
  removeMemoryProposal,
  saveMemoryProposal,
  savePendingMemoryState,
  savePreferences,
  saveRuledOut,
  saveWorkflows,
  writeAtomic,
} from "./memory-store.mjs";
import { getDefaultSyncTargets, renderCompiledMemoryBody, syncMemoryTargets } from "./sync-compiler.mjs";
import {
  buildSessionDigest,
  discoverSessionFiles,
  matchesExcludeTerms,
  parseTranscript,
  SUPPORTED_TRANSCRIPT_HOSTS,
} from "./transcripts.mjs";

function option(args, name, fallback = null) {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  if (index + 1 >= args.length) throw new Error(`Option ${name} requires a value.`);
  return args[index + 1];
}

function parseHosts(raw) {
  if (!raw) return [...SUPPORTED_TRANSCRIPT_HOSTS];
  const alias = {
    claude: "claude-code",
    "claude-code": "claude-code",
    codex: "codex",
    pi: "pi",
    antigravity: "antigravity",
    agy: "antigravity",
  };
  const out = [];
  for (const part of raw.split(",").map((s) => s.trim().toLowerCase())) {
    const mapped = alias[part];
    if (!mapped) {
      throw new Error(`Unsupported memory host '${part}'. Supported: ${SUPPORTED_TRANSCRIPT_HOSTS.join(", ")}.`);
    }
    if (!out.includes(mapped)) out.push(mapped);
  }
  return out;
}

function parseExcludeTerms(raw) {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildExtractJobPrompt({ layout, digestPath, digestCount, existingPrefCount, existingRuledCount, existingWorkflowCount }) {
  return `# AGENT_LEARNING_GATE_EXTRACT_JOB

You are extracting **governed cross-agent memory proposals** from compacted, language-agnostic session digests.

## Inputs
- Compacted session digests (${digestCount} sessions, sorted by behavioral priority): \`${digestPath}\`
- Existing approved preferences (${existingPrefCount} items): \`${layout.preferencesMd}\`
- Existing ruled-out paths (${existingRuledCount} items): \`${layout.ruledOutMd}\`
- Existing reusable workflows (${existingWorkflowCount} items): \`${layout.workflowsMd}\`

## Output Directory
Write **one JSON file per candidate proposal** into:
\`${layout.proposalsDir}/<id>.json\`

Do **NOT** edit \`preferences.md\`, \`ruled-out.md\`, \`workflows.md\`, or \`CLAUDE.md\`/\`AGENTS.md\` directly. All proposals must pass \`agent-learning-gate memory check\` and human approval first.

## Extraction Rules
1. **No-op is a valid outcome**: if a session followed existing rules or is purely one-off/transient, emit **nothing** — never invent rules just to justify the run.
2. **Patch in place over spawning duplicates**: if a session refines or adds an edge-case to an existing entry, reuse that exact \`id\` so \`commit\` updates it cleanly instead of creating near-duplicates.
3. Read each session's full \`dialogue\` and \`failureStreaks\` semantically — users often express preferences indirectly (soft critiques, deletions, rewrites, or concise follow-ups) in any language.
4. **Three strict tracks**:
   - **Contrastive Preference (\`kind: "preference"\`)**: Extract **BOTH** \`prefer\` **AND** \`avoid\`, plus \`beforeAfter\` whenever visible.
   - **Ruled-Out Path (\`kind: "ruled_out"\`)**: From \`failureStreaks\` or explicit engineering rejections, record \`repo\`, \`paths\`, \`failedApproach\`, \`whyFailed\`, and concrete error \`evidence\`.
   - **Reusable Workflow (\`kind: "workflow"\`)**: When a session discovers a repeatable multi-step procedure (e.g., side-by-side HTML visual QA), record \`trigger\`, \`steps\` (>= 2), \`verification\`, and \`evidence\`.
5. If a session contradicts an existing entry, still propose it so the gate flags the polarity conflict for human review.

## Next Step After Writing Proposals
\`\`\`bash
agent-learning-gate memory check
agent-learning-gate memory review
\`\`\`
`;
}

export function runMemoryPrepare(layout, { hosts, limit = 30, homeDir, forceAll = false, excludeTerms = [] }) {
  const state = loadMemoryState(layout);
  const nextState = {
    version: 1,
    processedSessions: { ...state.processedSessions },
    lastPreparedAt: new Date().toISOString(),
    lastCommittedAt: state.lastCommittedAt,
  };

  const discovered = discoverSessionFiles(hosts, { homeDir });
  const byHost = { "claude-code": 0, codex: 0, pi: 0, antigravity: 0 };
  let scannedSessions = 0;
  let skippedUnchanged = 0;
  let excludedSessions = 0;
  const digests = [];

  for (const file of discovered) {
    if (scannedSessions >= limit) break;
    if (matchesExcludeTerms(file.path, excludeTerms)) {
      excludedSessions++;
      continue;
    }

    const prev = state.processedSessions[file.path];
    if (!forceAll && prev && prev.mtimeMs === file.mtimeMs && prev.size === file.size) {
      skippedUnchanged++;
      continue;
    }

    const turns = parseTranscript(file.host, file.path);
    const digest = buildSessionDigest(turns, { excludeTerms });
    if (digest === null) {
      if (excludeTerms.length > 0 && turns.length > 0) excludedSessions++;
      continue;
    }

    digests.push(digest);
    scannedSessions++;
    byHost[file.host]++;

    nextState.processedSessions[file.path] = {
      host: file.host,
      mtimeMs: file.mtimeMs,
      size: file.size,
      processedAt: new Date().toISOString(),
    };
  }

  // Sort by language-agnostic behavioral priority (short followups, multi-turn revisions, tool error streaks)
  digests.sort((a, b) => b.priorityScore - a.priorityScore);

  const digestPath = path.join(layout.jobsDir, "sessions_digest.jsonl");
  writeAtomic(digestPath, digests.map((d) => JSON.stringify(d)).join("\n") + (digests.length ? "\n" : ""));

  const jobPromptPath = path.join(layout.jobsDir, "EXTRACT_JOB.md");
  writeAtomic(
    jobPromptPath,
    buildExtractJobPrompt({
      layout,
      digestPath,
      digestCount: digests.length,
      existingPrefCount: loadPreferences(layout).length,
      existingRuledCount: loadRuledOut(layout).length,
      existingWorkflowCount: loadWorkflows(layout).length,
    }),
  );

  savePendingMemoryState(layout, nextState);

  return {
    scannedSessions,
    skippedUnchanged,
    excludedSessions,
    projectedDigests: digests.length,
    digestPath,
    jobPromptPath,
    byHost,
  };
}

export function runMemory(argv, format) {
  const action = argv[1];
  const storeDir = option(argv, "--store-dir", null);
  const homeDir = option(argv, "--home-dir", null);

  if (!action || action.startsWith("--")) {
    throw new Error("memory requires an action: init, prepare, check, review, approve, reject, commit, sync, or status.");
  }

  const layout = initMemoryStore(storeDir);

  if (action === "init") {
    process.stdout.write(
      format === "json"
        ? `${JSON.stringify({ root: layout.root, preferencesMd: layout.preferencesMd, ruledOutMd: layout.ruledOutMd }, null, 2)}\n`
        : `Initialized local memory store at ${layout.root}\n`,
    );
    return EXIT_CODES.PASS;
  }

  if (action === "prepare") {
    const hosts = parseHosts(option(argv, "--hosts", null));
    const limit = Number(option(argv, "--limit", "30"));
    const forceAll = argv.includes("--all");
    const excludeTerms = parseExcludeTerms(option(argv, "--exclude", null));
    const summary = runMemoryPrepare(layout, {
      hosts,
      limit,
      homeDir: homeDir || undefined,
      forceAll,
      excludeTerms,
    });
    process.stdout.write(
      format === "json"
        ? `${JSON.stringify(summary, null, 2)}\n`
        : `Prepared language-agnostic extraction job in ${layout.jobsDir}\n` +
          `  Scanned sessions : ${summary.scannedSessions} (skipped unchanged: ${summary.skippedUnchanged}, excluded: ${summary.excludedSessions})\n` +
          `  By host          : claude-code=${summary.byHost["claude-code"]}, codex=${summary.byHost.codex}, pi=${summary.byHost.pi}, antigravity=${summary.byHost.antigravity}\n` +
          `  Session digests  : ${summary.projectedDigests} (${summary.digestPath})\n` +
          `  Agent job prompt : ${summary.jobPromptPath}\n`,
    );
    return EXIT_CODES.PASS;
  }

  if (action === "check") {
    const proposals = loadMemoryProposals(layout);
    const prefs = loadPreferences(layout);
    const ruled = loadRuledOut(layout);
    const reports = proposals.map((p) => ({ proposal: p, report: evaluateMemoryProposal(p, prefs, ruled) }));
    const stale = ruled
      .filter((r) => r.status === "approved")
      .map((r) => ({ id: r.id, repo: r.repo, ...checkRuledOutStaleness(r) }))
      .filter((x) => x.stale);

    const failed = reports.filter((r) => !r.report.passed).length;
    if (format === "json") {
      process.stdout.write(
        `${JSON.stringify({ total: reports.length, failed, reports: reports.map((r) => r.report), stale }, null, 2)}\n`,
      );
      return failed > 0 ? EXIT_CODES.BLOCK : EXIT_CODES.PASS;
    }

    if (reports.length === 0) {
      process.stdout.write(`No proposals in ${layout.proposalsDir}\n`);
    } else {
      for (const { proposal, report } of reports) {
        process.stdout.write(`[${report.passed ? "PASS" : "FAIL"}] ${proposal.id} (${proposal.kind}, ${proposal.status}) — ${proposal.title}\n`);
        for (const issue of report.issues) {
          process.stdout.write(`  - ${issue.level.toUpperCase()} [${issue.code}]: ${issue.message}\n`);
        }
      }
    }
    for (const s of stale) {
      process.stdout.write(`[STALE] ${s.id} (${s.repo}): ${s.reason}\n`);
    }
    return failed > 0 ? EXIT_CODES.BLOCK : EXIT_CODES.PASS;
  }

  if (action === "review") {
    const proposals = loadMemoryProposals(layout);
    const prefs = loadPreferences(layout);
    const ruled = loadRuledOut(layout);
    if (format === "json") {
      process.stdout.write(
        `${JSON.stringify(proposals.map((p) => ({ ...p, gate: evaluateMemoryProposal(p, prefs, ruled) })), null, 2)}\n`,
      );
      return EXIT_CODES.PASS;
    }
    if (proposals.length === 0) {
      process.stdout.write("No proposals to review.\n");
      return EXIT_CODES.PASS;
    }
    for (const p of proposals) {
      const report = evaluateMemoryProposal(p, prefs, ruled);
      process.stdout.write(`\n=== ${p.id} [${p.status}] (gate: ${report.passed ? "PASS" : "FAIL"}) ===\n`);
      process.stdout.write(`Title : ${p.title}\n`);
      if (p.kind === "preference") {
        process.stdout.write(`Scope : ${p.scope}\nPrefer: ${p.prefer}\nAvoid : ${p.avoid}\n`);
        if (p.beforeAfter) {
          process.stdout.write(`Before: ${p.beforeAfter.before}\nAfter : ${p.beforeAfter.after}\n`);
        }
      } else if (p.kind === "workflow") {
        process.stdout.write(`When  : ${p.trigger}\nSteps : ${(p.steps || []).join(" -> ")}\nVerify: ${p.verification}\n`);
      } else {
        process.stdout.write(`Repo  : ${p.repo}\nFailed: ${p.failedApproach}\nWhy   : ${p.whyFailed}\n`);
      }
      process.stdout.write(`Proof : [${p.evidence?.host}] ${p.evidence?.sessionId} — "${p.evidence?.excerpt}"\n`);
    }
    return EXIT_CODES.PASS;
  }

  if (action === "approve") {
    const id = argv[2];
    if (!id || id.startsWith("--")) throw new Error("memory approve requires <proposal-id>.");
    const proposals = loadMemoryProposals(layout);
    const target = proposals.find((p) => p.id === id);
    if (!target) throw new Error(`Proposal '${id}' not found.`);

    const report = evaluateMemoryProposal(target, loadPreferences(layout), loadRuledOut(layout));
    if (!report.passed && !argv.includes("--force")) {
      throw new Error(`Proposal '${id}' failed governance gate (${report.issues.map((i) => i.code).join(", ")}). Pass --force to override.`);
    }
    target.status = "approved";
    target.approvedAt = new Date().toISOString();
    saveMemoryProposal(layout, target);
    process.stdout.write(`Approved proposal '${id}'. Run 'agent-learning-gate memory commit' to persist.\n`);
    return EXIT_CODES.PASS;
  }

  if (action === "reject") {
    const id = argv[2];
    if (!id || id.startsWith("--")) throw new Error("memory reject requires <proposal-id>.");
    const proposals = loadMemoryProposals(layout);
    const target = proposals.find((p) => p.id === id);
    if (!target) throw new Error(`Proposal '${id}' not found.`);
    target.status = "rejected";
    target.rejectedReason = option(argv, "--reason", "Rejected by user");
    saveMemoryProposal(layout, target);
    process.stdout.write(`Marked proposal '${id}' as rejected.\n`);
    return EXIT_CODES.PASS;
  }

  if (action === "commit") {
    const proposals = loadMemoryProposals(layout);
    const prefs = loadPreferences(layout);
    const ruled = loadRuledOut(layout);
    const workflows = loadWorkflows(layout);
    let committedPrefs = 0;
    let committedRuled = 0;
    let committedWorkflows = 0;
    let prunedRejected = 0;

    for (const p of proposals) {
      if (p.status === "approved") {
        if (p.kind === "preference") {
          const idx = prefs.findIndex((x) => x.id === p.id);
          if (idx >= 0) prefs[idx] = p;
          else prefs.push(p);
          committedPrefs++;
        } else if (p.kind === "ruled_out") {
          const idx = ruled.findIndex((x) => x.id === p.id);
          if (idx >= 0) ruled[idx] = p;
          else ruled.push(p);
          committedRuled++;
        } else if (p.kind === "workflow") {
          const idx = workflows.findIndex((x) => x.id === p.id);
          if (idx >= 0) workflows[idx] = p;
          else workflows.push(p);
          committedWorkflows++;
        }
        removeMemoryProposal(layout, p.id);
      } else if (p.status === "rejected") {
        removeMemoryProposal(layout, p.id);
        prunedRejected++;
      }
    }

    savePreferences(layout, prefs);
    saveRuledOut(layout, ruled);
    saveWorkflows(layout, workflows);
    const cursorAdvanced = promotePendingMemoryState(layout);
    const cleanedJobs = clearEphemeralJobs(layout);
    const gitCommitted = gitCommitLocal(
      layout.root,
      `memory: commit +${committedPrefs} pref(s), +${committedRuled} ruled-out, +${committedWorkflows} workflow(s)`,
    );

    const payload = {
      root: layout.root,
      committedPrefs,
      committedRuled,
      committedWorkflows,
      prunedRejected,
      totalPrefs: prefs.length,
      totalRuled: ruled.length,
      totalWorkflows: workflows.length,
      cursorAdvanced,
      cleanedJobs,
      gitCommitted,
    };

    if (argv.includes("--sync")) {
      const hosts = parseHosts(option(argv, "--hosts", null));
      const write = argv.includes("--write");
      payload.sync = syncMemoryTargets(prefs, ruled, getDefaultSyncTargets(hosts, homeDir || undefined), write, workflows);
    }

    process.stdout.write(
      format === "json"
        ? `${JSON.stringify(payload, null, 2)}\n`
        : `Committed local memory truth store at ${layout.root}\n` +
          `  Preferences : +${committedPrefs} (total ${prefs.length})\n` +
          `  Ruled-out   : +${committedRuled} (total ${ruled.length})\n` +
          `  Workflows   : +${committedWorkflows} (total ${workflows.length})\n` +
          `  Cursor      : ${cursorAdvanced ? "advanced" : "unchanged"}\n` +
          `  Local git   : ${gitCommitted ? "committed" : "no changes"}\n`,
    );
    return EXIT_CODES.PASS;
  }

  if (action === "sync") {
    const hosts = parseHosts(option(argv, "--hosts", null));
    const write = argv.includes("--write");
    const prefs = loadPreferences(layout);
    const ruled = loadRuledOut(layout);
    const workflows = loadWorkflows(layout);
    const results = syncMemoryTargets(prefs, ruled, getDefaultSyncTargets(hosts, homeDir || undefined), write, workflows);
    if (format === "json") {
      process.stdout.write(`${JSON.stringify({ write, results }, null, 2)}\n`);
      return EXIT_CODES.PASS;
    }
    process.stdout.write(`Cross-agent sync (${write ? "WRITE" : "DRY-RUN — pass --write to apply"}):\n`);
    for (const r of results) {
      process.stdout.write(`  [${r.action}] ${r.host} -> ${r.path} (${r.bytes} bytes)\n`);
    }
    if (!write) {
      process.stdout.write(`\n--- Compiled Preview ---\n\n${renderCompiledMemoryBody(prefs, ruled, workflows)}\n`);
    }
    return EXIT_CODES.PASS;
  }

  if (action === "status") {
    const state = loadMemoryState(layout);
    const prefs = loadPreferences(layout);
    const ruled = loadRuledOut(layout);
    const workflows = loadWorkflows(layout);
    const proposals = loadMemoryProposals(layout);
    const status = {
      root: layout.root,
      trackedSessions: Object.keys(state.processedSessions).length,
      approvedPreferences: prefs.length,
      approvedRuledOut: ruled.length,
      approvedWorkflows: workflows.length,
      proposals: proposals.length,
      lastPreparedAt: state.lastPreparedAt ?? null,
      lastCommittedAt: state.lastCommittedAt ?? null,
    };
    process.stdout.write(
      format === "json"
        ? `${JSON.stringify(status, null, 2)}\n`
        : `Local memory store: ${status.root}\n` +
          `  Tracked sessions     : ${status.trackedSessions}\n` +
          `  Approved preferences : ${status.approvedPreferences}\n` +
          `  Approved ruled-out   : ${status.approvedRuledOut}\n` +
          `  Approved workflows   : ${status.approvedWorkflows}\n` +
          `  Proposals            : ${status.proposals}\n`,
    );
    return EXIT_CODES.PASS;
  }

  throw new Error(`Unknown memory action '${action}'.`);
}
