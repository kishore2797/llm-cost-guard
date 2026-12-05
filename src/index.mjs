import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const DEFAULT_PRICING_USD_PER_1M = {
  "gemini-2.0-flash-lite": { input: 0.10, output: 0.40 },
  "gemini-2.5-flash": { input: 0.15, output: 0.60 },
  "gemini-2.5-pro": { input: 1.25, output: 5.00 },
  "gpt-4o-mini": { input: 0.15, output: 0.60 },
  "gpt-4o": { input: 2.50, output: 10.00 },
  "claude-3-5-haiku": { input: 0.80, output: 4.00 },
  "claude-3-5-sonnet": { input: 3.00, output: 15.00 },
  "local-ollama": { input: 0, output: 0 }
};

const SECRET_PATTERNS = [
  { name: "openai_key", regex: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { name: "github_pat", regex: /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g, replacement: "[REDACTED_GH_TOKEN]" },
  { name: "aws_key", regex: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_AWS_KEY]" },
  { name: "bearer_token", regex: /Bearer\s+[A-Za-z0-9._-]{16,}/gi, replacement: "Bearer [REDACTED_TOKEN]" }
];

export function routeTier({ complexity = "medium", deterministicHandled = false, allowLocal = true } = {}) {
  if (deterministicHandled) {
    return { tier: "tier0", model: "deterministic-rules", estimatedUsdPerCall: 0 };
  }
  const c = String(complexity).toLowerCase();
  if (c === "low" || c === "classify" || c === "summarize") {
    return allowLocal
      ? { tier: "tier1", model: "local-ollama", estimatedUsdPerCall: 0 }
      : { tier: "tier1", model: "gemini-2.0-flash-lite", estimatedUsdPerCall: 0.0005 };
  }
  if (c === "high" || c === "synthesis" || c === "architecture") {
    return { tier: "tier2", model: "gemini-2.5-pro", estimatedUsdPerCall: 0.012 };
  }
  return { tier: "tier1", model: "gpt-4o-mini", estimatedUsdPerCall: 0.002 };
}

export function estimateCostUsd(model, inputTokens = 0, outputTokens = 0, pricingTable = DEFAULT_PRICING_USD_PER_1M) {
  const rates = pricingTable[model] || { input: 0.50, output: 1.50 };
  const total = (inputTokens * rates.input + outputTokens * rates.output) / 1_000_000;
  return Number(total.toFixed(6));
}

export function scanConfidentiality(text, { blockedTerms = [], redactSecrets = true } = {}) {
  const src = String(text || "");
  const lower = src.toLowerCase();
  const findings = [];

  for (const term of blockedTerms) {
    const clean = String(term || "").trim();
    if (!clean) continue;
    if (lower.includes(clean.toLowerCase())) {
      findings.push({ kind: "blocked_term", match: clean });
    }
  }

  if (redactSecrets) {
    for (const pat of SECRET_PATTERNS) {
      pat.regex.lastIndex = 0;
      if (pat.regex.test(src)) {
        findings.push({ kind: pat.name, match: pat.name });
      }
    }
  }

  return { safe: findings.length === 0, findings };
}

export function redactConfidentiality(text, { blockedTerms = [], redactSecrets = true } = {}) {
  let out = String(text || "");
  for (const term of blockedTerms) {
    const clean = String(term || "").trim();
    if (!clean) continue;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escaped, "gi"), "[REDACTED]");
  }
  if (redactSecrets) {
    for (const pat of SECRET_PATTERNS) {
      pat.regex.lastIndex = 0;
      out = out.replace(pat.regex, pat.replacement);
    }
  }
  return out;
}

export function createCostGuard({
  dbPath = ":memory:",
  monthlyCapUsd = 10,
  blockedTerms = [],
  pricingTable = DEFAULT_PRICING_USD_PER_1M
} = {}) {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS llm_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      model TEXT NOT NULL,
      purpose TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
  `);

  function getMonthlySpend(date = new Date()) {
    const monthPrefix = date.toISOString().slice(0, 7);
    const row = db
      .prepare("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM llm_usage WHERE created_at LIKE ?")
      .get(`${monthPrefix}%`);
    return Number((row?.total || 0).toFixed(6));
  }

  function canSpend(estimatedUsd = 0, date = new Date()) {
    const spent = getMonthlySpend(date);
    return {
      allowed: spent + estimatedUsd <= monthlyCapUsd,
      spent,
      cap: monthlyCapUsd,
      remaining: Number(Math.max(0, monthlyCapUsd - spent).toFixed(6))
    };
  }

  function recordUsage({ model, purpose = "general", inputTokens = 0, outputTokens = 0, costUsd = null, createdAt = new Date().toISOString() }) {
    const computedCost = costUsd !== null ? Number(costUsd) : estimateCostUsd(model, inputTokens, outputTokens, pricingTable);
    db.prepare(
      "INSERT INTO llm_usage (model, purpose, input_tokens, output_tokens, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(model, purpose, inputTokens, outputTokens, computedCost, createdAt);
    return computedCost;
  }

  function getBreakdownByPurpose(date = new Date()) {
    const monthPrefix = date.toISOString().slice(0, 7);
    return db
      .prepare(
        `SELECT purpose, COUNT(*) AS calls, COALESCE(SUM(cost_usd), 0) AS total_usd
         FROM llm_usage
         WHERE created_at LIKE ?
         GROUP BY purpose
         ORDER BY total_usd DESC`
      )
      .all(`${monthPrefix}%`);
  }

  async function guardedCall({
    purpose = "general",
    model = "gpt-4o-mini",
    estimatedUsd = 0.002,
    prompt = "",
    callFn,
    fallbackFn
  }) {
    const inputCheck = scanConfidentiality(prompt, { blockedTerms, redactSecrets: true });
    const sanitizedPrompt = inputCheck.safe
      ? prompt
      : redactConfidentiality(prompt, { blockedTerms, redactSecrets: true });

    const budget = canSpend(estimatedUsd);
    if (!budget.allowed) {
      const fallbackText = fallbackFn ? await fallbackFn({ reason: "budget_cap_reached", prompt: sanitizedPrompt }) : null;
      return { mode: "fallback", reason: "budget_cap_reached", text: fallbackText, budget };
    }

    const res = await callFn(sanitizedPrompt);
    const rawOutput = typeof res === "string" ? res : res?.text || "";
    const inTokens = typeof res === "object" && res?.inputTokens ? res.inputTokens : Math.ceil(sanitizedPrompt.length / 4);
    const outTokens = typeof res === "object" && res?.outputTokens ? res.outputTokens : Math.ceil(rawOutput.length / 4);

    const cleanOutput = redactConfidentiality(rawOutput, { blockedTerms, redactSecrets: true });
    const cost = recordUsage({ model, purpose, inputTokens: inTokens, outputTokens: outTokens });

    return {
      mode: "llm",
      text: cleanOutput,
      costUsd: cost,
      inputSanitized: !inputCheck.safe,
      budget: canSpend(0)
    };
  }

  function close() {
    db.close();
  }

  return {
    routeTier,
    estimateCostUsd,
    getMonthlySpend,
    canSpend,
    recordUsage,
    getBreakdownByPurpose,
    scanConfidentiality: (text) => scanConfidentiality(text, { blockedTerms }),
    redactConfidentiality: (text) => redactConfidentiality(text, { blockedTerms }),
    guardedCall,
    close
  };
}
