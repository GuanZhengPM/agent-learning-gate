import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SUPPORTED_TRANSCRIPT_HOSTS = ["claude-code", "codex", "pi", "antigravity"];

const NOISE_PREFIXES = [
  "<system-reminder>",
  "<local-command-",
  "<command-name>",
  "This session is being continued",
  "# AGENT_LEARNING_GATE_EXTRACT_JOB",
];

function extractTextFromContent(content) {
  if (typeof content === "string") {
    return { text: content.trim(), isError: false };
  }
  if (!Array.isArray(content)) {
    return { text: "", isError: false };
  }
  const parts = [];
  let isError = false;
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    if (item.is_error === true) isError = true;
    if (typeof item.text === "string" && item.text.trim()) {
      parts.push(item.text.trim());
    } else if (typeof item.content === "string" && item.content.trim()) {
      parts.push(item.content.trim());
    } else if (item.type === "tool_result" && typeof item.content === "string") {
      parts.push(item.content.trim());
    } else if ((item.type === "input_text" || item.type === "output_text") && typeof item.text === "string") {
      parts.push(item.text.trim());
    }
  }
  return { text: parts.join("\n").trim(), isError };
}

function walkJsonlFiles(dir, predicate) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        if (!predicate || predicate(full)) results.push(full);
      }
    }
  }
  return results;
}

export function discoverSessionFiles(hosts = SUPPORTED_TRANSCRIPT_HOSTS, opts = {}) {
  const home = opts.homeDir || os.homedir();
  const files = [];

  const collect = (host, paths) => {
    for (const filePath of paths) {
      try {
        const st = fs.statSync(filePath);
        if (st.size === 0) continue;
        files.push({ host, path: filePath, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        // Ignore unreadable or transient files
      }
    }
  };

  if (hosts.includes("claude-code")) {
    collect("claude-code", walkJsonlFiles(path.join(home, ".claude", "projects")));
  }
  if (hosts.includes("codex")) {
    collect(
      "codex",
      walkJsonlFiles(path.join(home, ".codex", "sessions"), (p) => path.basename(p).startsWith("rollout-")),
    );
  }
  if (hosts.includes("pi")) {
    collect("pi", walkJsonlFiles(path.join(home, ".pi", "agent", "sessions")));
  }
  if (hosts.includes("antigravity")) {
    collect(
      "antigravity",
      walkJsonlFiles(path.join(home, ".gemini", "antigravity", "brain"), (p) => path.basename(p) === "transcript.jsonl"),
    );
  }

  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

export function parseClaudeTranscript(filePath, raw) {
  const text = raw ?? fs.readFileSync(filePath, "utf8");
  const turns = [];
  let sessionId = path.basename(filePath, ".jsonl");
  let cwd;

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj.sessionId === "string") sessionId = obj.sessionId;
    if (typeof obj.cwd === "string") cwd = obj.cwd;
    if (obj.type !== "user" && obj.type !== "assistant") continue;
    if (obj.isSidechain === true) continue;

    const msg = obj.message;
    if (!msg || typeof msg !== "object") continue;
    const { text: msgText, isError } = extractTextFromContent(msg.content);
    if (!msgText) continue;

    const isToolResult =
      obj.type === "user" &&
      Array.isArray(msg.content) &&
      msg.content.some((c) => c && typeof c === "object" && c.type === "tool_result");

    turns.push({
      host: "claude-code",
      sessionId,
      sessionPath: filePath,
      cwd,
      timestamp: typeof obj.timestamp === "string" ? obj.timestamp : undefined,
      role: isToolResult ? "tool" : obj.type,
      text: msgText,
      isError: isError || (isToolResult && /error|failed|exception|exit code [1-9]/i.test(msgText)),
    });
  }
  return turns;
}

export function parseCodexTranscript(filePath, raw) {
  const text = raw ?? fs.readFileSync(filePath, "utf8");
  const turns = [];
  let sessionId = path.basename(filePath, ".jsonl");
  let cwd;

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = obj.payload;
    if (!payload || typeof payload !== "object") continue;

    if (obj.type === "session_meta") {
      if (typeof payload.session_id === "string") sessionId = payload.session_id;
      else if (typeof payload.id === "string") sessionId = payload.id;
      if (typeof payload.cwd === "string") cwd = payload.cwd;
      continue;
    }

    if (obj.type === "response_item") {
      const ts = typeof obj.timestamp === "string" ? obj.timestamp : undefined;
      if (payload.role === "user" || payload.role === "assistant") {
        const { text: msgText } = extractTextFromContent(payload.content);
        if (!msgText) continue;
        turns.push({
          host: "codex",
          sessionId,
          sessionPath: filePath,
          cwd,
          timestamp: ts,
          role: payload.role,
          text: msgText,
        });
      } else if (payload.type === "custom_tool_call_output" || payload.type === "function_call_output") {
        const out = typeof payload.output === "string" ? payload.output.trim() : "";
        if (!out) continue;
        turns.push({
          host: "codex",
          sessionId,
          sessionPath: filePath,
          cwd,
          timestamp: ts,
          role: "tool",
          text: out,
          isError: /error|failed|exception|exit code [1-9]|command exited with code [1-9]/i.test(out),
        });
      }
    }
  }
  return turns;
}

export function parsePiTranscript(filePath, raw) {
  const text = raw ?? fs.readFileSync(filePath, "utf8");
  const turns = [];
  let sessionId = path.basename(filePath, ".jsonl");
  let cwd;

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (obj.type === "session") {
      if (typeof obj.id === "string") sessionId = obj.id;
      if (typeof obj.cwd === "string") cwd = obj.cwd;
      continue;
    }
    if (obj.type !== "message" || !obj.message || typeof obj.message !== "object") continue;

    const rawRole = obj.message.role;
    if (rawRole !== "user" && rawRole !== "assistant" && rawRole !== "toolResult") continue;
    const { text: msgText, isError } = extractTextFromContent(obj.message.content);
    if (!msgText) continue;

    const role = rawRole === "toolResult" ? "tool" : rawRole;
    turns.push({
      host: "pi",
      sessionId,
      sessionPath: filePath,
      cwd,
      timestamp: typeof obj.timestamp === "string" ? obj.timestamp : undefined,
      role,
      text: msgText,
      isError: isError || obj.message.isError === true || (role === "tool" && /error|failed|exit code [1-9]/i.test(msgText)),
    });
  }
  return turns;
}

export function parseAntigravityTranscript(filePath, raw) {
  const text = raw ?? fs.readFileSync(filePath, "utf8");
  const turns = [];
  const match = filePath.match(/brain\/([^/]+)\//);
  const sessionId = match?.[1] ?? path.basename(filePath, ".jsonl");

  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const roleRaw = obj.role ?? obj.type;
    const ts = typeof obj.timestamp === "string" ? obj.timestamp : undefined;
    if (roleRaw === "user" || roleRaw === "assistant") {
      const { text: msgText } = extractTextFromContent(obj.content ?? obj.text);
      if (!msgText) continue;
      turns.push({ host: "antigravity", sessionId, sessionPath: filePath, timestamp: ts, role: roleRaw, text: msgText });
    } else if (roleRaw === "tool" || roleRaw === "tool_result") {
      const { text: msgText, isError } = extractTextFromContent(obj.content ?? obj.output ?? obj.text);
      if (!msgText) continue;
      turns.push({
        host: "antigravity",
        sessionId,
        sessionPath: filePath,
        timestamp: ts,
        role: "tool",
        text: msgText,
        isError: isError || /error|failed|exit code [1-9]/i.test(msgText),
      });
    }
  }
  return turns;
}

export function parseTranscript(host, filePath, raw) {
  switch (host) {
    case "claude-code":
      return parseClaudeTranscript(filePath, raw);
    case "codex":
      return parseCodexTranscript(filePath, raw);
    case "pi":
      return parsePiTranscript(filePath, raw);
    case "antigravity":
      return parseAntigravityTranscript(filePath, raw);
    default:
      throw new Error(`Unsupported transcript host '${host}'.`);
  }
}

function isBoilerplateTurn(text) {
  const trimmed = text.trim();
  if (trimmed.length < 2) return true;
  return NOISE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function clip(text, maxLen = 600) {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length <= maxLen ? normalized : `${normalized.slice(0, maxLen - 3)}...`;
}

export function matchesExcludeTerms(text, excludeTerms = []) {
  if (!excludeTerms || excludeTerms.length === 0 || !text) return false;
  const lower = String(text).toLowerCase();
  return excludeTerms.some((term) => term && lower.includes(term.toLowerCase()));
}

/**
 * Language-agnostic structural dialogue projection:
 * - Drops bulky tool stdout dumps and system boilerplate (typically >90% of JSONL bytes)
 * - Keeps ALL human-authored user turns intact + compact assistant replies + concise tool error streaks
 * - Computes behavioral hints (short_followup, multi_turn_dialogue, tool_error_streak) for priority sorting
 *   without relying on brittle keyword/language regex filters.
 */
export function buildSessionDigest(turns, opts = {}) {
  if (!turns || turns.length === 0) return null;

  // Skip self-mining sessions where agent-learning-gate itself was being executed
  if (turns.some((t) => t.role === "user" && t.text.includes("AGENT_LEARNING_GATE_EXTRACT_JOB"))) {
    return null;
  }

  const excludeTerms = opts.excludeTerms ?? [];
  const first = turns[0];
  const cwd = turns.find((t) => t.cwd)?.cwd;
  if (
    matchesExcludeTerms(first.sessionPath, excludeTerms) ||
    matchesExcludeTerms(cwd, excludeTerms) ||
    turns.some((t) => matchesExcludeTerms(t.text, excludeTerms))
  ) {
    return null;
  }

  const maxTurns = opts.maxTurns ?? 40;
  const dialogue = [];
  const failureStreaks = [];
  let userTurnCount = 0;
  let shortFollowupCount = 0;
  let lastAssistantLen = 0;
  let errorStreak = [];

  const flushErrors = () => {
    if (errorStreak.length >= 2) {
      failureStreaks.push({
        count: errorStreak.length,
        samples: errorStreak.slice(0, 3).map((t) => clip(t.text, 280)),
      });
    }
    errorStreak = [];
  };

  for (const t of turns) {
    if (t.role === "tool") {
      if (t.isError) errorStreak.push(t);
      else flushErrors();
      continue;
    }

    flushErrors();
    if (isBoilerplateTurn(t.text)) continue;

    if (t.role === "user") {
      userTurnCount++;
      if (lastAssistantLen >= 180 && t.text.trim().length <= 180) {
        shortFollowupCount++;
      }
      if (dialogue.length < maxTurns) {
        dialogue.push({ role: "user", text: clip(t.text, 700) });
      }
      lastAssistantLen = 0;
    } else if (t.role === "assistant") {
      lastAssistantLen = t.text.trim().length;
      if (dialogue.length < maxTurns) {
        dialogue.push({ role: "assistant", text: clip(t.text, 320) });
      }
    }
  }
  flushErrors();

  if (userTurnCount === 0 && failureStreaks.length === 0) {
    return null;
  }

  const behavioralHints = [];
  if (shortFollowupCount > 0) behavioralHints.push(`short_followup:${shortFollowupCount}`);
  if (userTurnCount >= 3) behavioralHints.push(`multi_turn:${userTurnCount}`);
  if (failureStreaks.length > 0) behavioralHints.push(`tool_error_streak:${failureStreaks.length}`);

  const priorityScore = shortFollowupCount * 3 + Math.min(userTurnCount, 10) + failureStreaks.length * 4;
  const id = `dig-${createHash("sha1").update(`${first.host}:${first.sessionId}`).digest("hex").slice(0, 10)}`;

  return {
    id,
    host: first.host,
    sessionId: first.sessionId,
    sessionPath: first.sessionPath,
    cwd,
    timestamp: turns.find((t) => t.timestamp)?.timestamp,
    userTurnCount,
    behavioralHints,
    priorityScore,
    dialogue,
    failureStreaks,
  };
}
