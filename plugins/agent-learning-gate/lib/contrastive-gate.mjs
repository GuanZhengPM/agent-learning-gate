import { spawnSync } from "node:child_process";
import fs from "node:fs";

const VAGUE_PATTERNS = [
  /^(?:写好一点|更好一点|注意质量|认真一点|优化一下|简洁一点|自然一点)$/u,
  /^(?:be better|write better|do better|be concise|be natural|improve quality)$/i,
];

export function tokenize(text) {
  const tokens = new Set();
  const lower = String(text || "").toLowerCase();

  const words = lower.match(/[a-z0-9_-]{3,}/g) ?? [];
  for (const w of words) tokens.add(w);

  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/gu) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      tokens.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        tokens.add(run.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

export function jaccardSimilarity(a, b) {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let intersect = 0;
  for (const t of ta) {
    if (tb.has(t)) intersect++;
  }
  const union = ta.size + tb.size - intersect;
  return union === 0 ? 0 : intersect / union;
}

export function evaluateMemoryProposal(proposal, existingPrefs = [], existingRuledOut = []) {
  const issues = [];

  if (
    !proposal?.evidence ||
    !proposal.evidence.host ||
    !proposal.evidence.sessionId ||
    !proposal.evidence.excerpt ||
    String(proposal.evidence.excerpt).trim().length < 8
  ) {
    issues.push({
      level: "error",
      code: "MISSING_EVIDENCE",
      message: "Proposal must cite host, sessionId, and a concrete excerpt (>= 8 chars).",
    });
  }

  if (proposal?.kind === "preference") {
    if (!proposal.scope || !String(proposal.scope).trim()) {
      issues.push({
        level: "error",
        code: "MISSING_SCOPE",
        message: "Preference must define a scope (e.g. global, writing, coding, review, repo:<name>).",
      });
    }

    const prefer = String(proposal.prefer ?? "").trim();
    const avoid = String(proposal.avoid ?? "").trim();
    if (prefer.length < 6 || avoid.length < 6) {
      issues.push({
        level: "error",
        code: "MISSING_CONTRASTIVE_PAIR",
        message: "Contrastive preference must specify both concrete `prefer` and `avoid` (>= 6 chars each).",
      });
    }

    if (VAGUE_PATTERNS.some((re) => re.test(prefer)) || VAGUE_PATTERNS.some((re) => re.test(avoid))) {
      issues.push({
        level: "error",
        code: "VAGUE_RULE",
        message: "Rule is too vague. Include concrete behaviors or phrases to prefer/avoid.",
      });
    }

    for (const existing of existingPrefs) {
      if (existing.id === proposal.id) continue;
      const scopeOverlaps =
        existing.scope === proposal.scope || existing.scope === "global" || proposal.scope === "global";
      if (!scopeOverlaps) continue;

      const combinedSim = jaccardSimilarity(`${prefer} ${avoid}`, `${existing.prefer} ${existing.avoid}`);
      if (combinedSim >= 0.65) {
        issues.push({
          level: "warning",
          code: "DUPLICATE",
          relatedId: existing.id,
          message: `High similarity (${(combinedSim * 100).toFixed(0)}%) with existing preference "${existing.title}" (${existing.id}).`,
        });
      }

      const conflictA = jaccardSimilarity(prefer, existing.avoid);
      const conflictB = jaccardSimilarity(avoid, existing.prefer);
      if (conflictA >= 0.4 || conflictB >= 0.4) {
        issues.push({
          level: "error",
          code: "CONFLICT",
          relatedId: existing.id,
          message: `Potential polarity conflict with existing preference "${existing.title}" (${existing.id}).`,
        });
      }
    }
  } else if (proposal?.kind === "ruled_out") {
    if (!proposal.repo || !String(proposal.repo).trim()) {
      issues.push({
        level: "error",
        code: "MISSING_SCOPE",
        message: "Ruled-out path must specify a target `repo`.",
      });
    }
    if (String(proposal.failedApproach ?? "").trim().length < 8 || String(proposal.whyFailed ?? "").trim().length < 8) {
      issues.push({
        level: "error",
        code: "VAGUE_RULE",
        message: "Ruled-out path must concretely describe both `failedApproach` and `whyFailed`.",
      });
    }
    for (const existing of existingRuledOut) {
      if (existing.id === proposal.id || existing.repo !== proposal.repo) continue;
      const sim = jaccardSimilarity(proposal.failedApproach, existing.failedApproach);
      if (sim >= 0.65) {
        issues.push({
          level: "warning",
          code: "DUPLICATE",
          relatedId: existing.id,
          message: `Similar ruled-out path already recorded in "${existing.title}" (${existing.id}).`,
        });
      }
    }
  } else if (proposal?.kind === "workflow") {
    if (!proposal.trigger || String(proposal.trigger).trim().length < 6) {
      issues.push({
        level: "error",
        code: "VAGUE_RULE",
        message: "Workflow must define a concrete `trigger` (>= 6 chars).",
      });
    }
    if (!Array.isArray(proposal.steps) || proposal.steps.length < 2) {
      issues.push({
        level: "error",
        code: "VAGUE_RULE",
        message: "Workflow must include at least 2 concrete `steps`.",
      });
    }
    if (!proposal.verification || String(proposal.verification).trim().length < 6) {
      issues.push({
        level: "error",
        code: "VAGUE_RULE",
        message: "Workflow must specify how completion is verified (`verification`).",
      });
    }
  } else {
    issues.push({
      level: "error",
      code: "INVALID_KIND",
      message: "Proposal `kind` must be 'preference', 'ruled_out', or 'workflow'.",
    });
  }

  return {
    proposalId: proposal?.id ?? "unknown",
    passed: !issues.some((i) => i.level === "error"),
    issues,
  };
}

export function checkRuledOutStaleness(entry) {
  if (!entry?.gitHead || !entry.repo || !fs.existsSync(entry.repo) || !Array.isArray(entry.paths) || entry.paths.length === 0) {
    return { stale: false };
  }
  const res = spawnSync("git", ["log", `${entry.gitHead}..HEAD`, "--oneline", "--", ...entry.paths], {
    cwd: entry.repo,
    encoding: "utf8",
  });
  if (res.status !== 0) return { stale: false };
  const output = String(res.stdout || "").trim();
  if (output.length > 0) {
    const count = output.split("\n").length;
    return {
      stale: true,
      reason: `${count} commit(s) modified watched path(s) since ${entry.gitHead.slice(0, 7)}`,
    };
  }
  return { stale: false };
}
