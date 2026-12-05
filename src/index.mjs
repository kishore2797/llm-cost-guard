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

function extractChunkText(chunk) {
  if (chunk === null || chunk === undefined) return "";
  if (typeof chunk === "string") return chunk;
  if (typeof chunk === "object") {
    if (typeof chunk.delta === "string") return chunk.delta;
    if (typeof chunk.text === "string") return chunk.text;
    if (typeof chunk.content === "string") return chunk.content;
  }
  return "";
}

function validateCharsPerToken(charsPerToken) {
  if (typeof charsPerToken !== "number" || !Number.isFinite(charsPerToken) || charsPerToken <= 0) {
    throw new RangeError("charsPerToken must be a positive finite number");
  }
}

export function estimateStreamTokens(chunks, { charsPerToken = 4 } = {}) {
  validateCharsPerToken(charsPerToken);
  if (chunks === null || chunks === undefined) return 0;

  let totalChars = 0;
  if (typeof chunks === "string") {
    totalChars = chunks.length;
  } else if (typeof chunks[Symbol.iterator] === "function") {
    for (const chunk of chunks) {
      totalChars += extractChunkText(chunk).length;
    }
  } else {
    throw new TypeError("chunks must be a string or an iterable of chunks");
  }

  return totalChars === 0 ? 0 : Math.ceil(totalChars / charsPerToken);
}

export function createStreamMeter({
  model = "gpt-4o-mini",
  purpose = "general",
  prompt = "",
  inputTokens = null,
  charsPerToken = 4,
  pricingTable = DEFAULT_PRICING_USD_PER_1M,
  blockedTerms = [],
  redactSecrets = true,
  recordUsage = null,
  createdAt = null
} = {}) {
  validateCharsPerToken(charsPerToken);

  const resolvedInputTokens =
    inputTokens !== null && inputTokens !== undefined
      ? Math.max(0, Math.trunc(Number(inputTokens)))
      : estimateStreamTokens(prompt, { charsPerToken });

  if (!Number.isFinite(resolvedInputTokens)) {
    throw new RangeError("inputTokens must be a finite non-negative number");
  }

  let chunkCount = 0;
  let outputChars = 0;
  const outputParts = [];
  let finalized = false;
  let finalizedResult = null;

  function currentOutputTokens() {
    return outputChars === 0 ? 0 : Math.ceil(outputChars / charsPerToken);
  }

  function snapshot() {
    const outTokens = finalized ? finalizedResult.outputTokens : currentOutputTokens();
    const inTokens = finalized ? finalizedResult.inputTokens : resolvedInputTokens;
    return {
      model,
      purpose,
      chunkCount,
      outputChars,
      inputTokens: inTokens,
      outputTokens: outTokens,
      estimatedCostUsd: estimateCostUsd(model, inTokens, outTokens, pricingTable),
      finalized
    };
  }

  function push(chunk) {
    if (finalized) {
      throw new Error("Cannot push chunks after stream meter is finalized");
    }
    const text = extractChunkText(chunk);
    chunkCount += 1;
    outputChars += text.length;
    if (text.length > 0) {
      outputParts.push(text);
    }
    return snapshot();
  }

  function finalize(overrides = {}) {
    if (finalized) {
      return finalizedResult;
    }

    const finalInputTokens =
      overrides.inputTokens !== undefined && overrides.inputTokens !== null
        ? Math.max(0, Math.trunc(Number(overrides.inputTokens)))
        : resolvedInputTokens;
    const finalOutputTokens =
      overrides.outputTokens !== undefined && overrides.outputTokens !== null
        ? Math.max(0, Math.trunc(Number(overrides.outputTokens)))
        : currentOutputTokens();

    if (!Number.isFinite(finalInputTokens) || !Number.isFinite(finalOutputTokens)) {
      throw new RangeError("Override token counts must be finite non-negative numbers");
    }

    const rawText = outputParts.join("");
    const scan = scanConfidentiality(rawText, { blockedTerms, redactSecrets });
    const cleanText = scan.safe ? rawText : redactConfidentiality(rawText, { blockedTerms, redactSecrets });
    const timestamp = overrides.createdAt ?? createdAt ?? new Date().toISOString();

    const costUsd =
      typeof recordUsage === "function"
        ? recordUsage({
            model,
            purpose,
            inputTokens: finalInputTokens,
            outputTokens: finalOutputTokens,
            createdAt: timestamp
          })
        : estimateCostUsd(model, finalInputTokens, finalOutputTokens, pricingTable);

    finalized = true;
    finalizedResult = {
      model,
      purpose,
      chunkCount,
      outputChars,
      inputTokens: finalInputTokens,
      outputTokens: finalOutputTokens,
      costUsd,
      text: cleanText,
      outputSanitized: !scan.safe,
      finalized: true
    };
    return finalizedResult;
  }

  return {
    push,
    snapshot,
    finalize
  };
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

function resolveMonthPrefix(date = new Date()) {
  if (date instanceof Date) {
    if (Number.isNaN(date.getTime())) {
      throw new RangeError("Invalid date");
    }
    return date.toISOString().slice(0, 7);
  }
  if (typeof date === "string") {
    const trimmed = date.trim();
    const match = /^(\d{4})-(\d{2})(?:$|[-T])/.exec(trimmed);
    if (match) {
      const month = Number(match[2]);
      if (month >= 1 && month <= 12) {
        return `${match[1]}-${match[2]}`;
      }
      throw new RangeError(`Invalid month in date: ${date}`);
    }
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString().slice(0, 7);
    }
  }
  throw new RangeError("Invalid date");
}

function escapeCsvField(value) {
  const str = String(value ?? "");
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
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
    const monthPrefix = resolveMonthPrefix(date);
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
    const monthPrefix = resolveMonthPrefix(date);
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

  function exportMonthlyReport({ format = "json", date = new Date() } = {}) {
    const fmt = String(format ?? "").toLowerCase();
    if (fmt !== "json" && fmt !== "csv") {
      throw new RangeError(`Unsupported export format: ${format}`);
    }

    const monthPrefix = resolveMonthPrefix(date);
    const entries = db
      .prepare(
        `SELECT id, created_at, model, purpose, input_tokens, output_tokens, cost_usd
         FROM llm_usage
         WHERE created_at LIKE ?
         ORDER BY created_at ASC, id ASC`
      )
      .all(`${monthPrefix}%`);

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostRaw = 0;
    for (const row of entries) {
      totalInputTokens += Number(row.input_tokens || 0);
      totalOutputTokens += Number(row.output_tokens || 0);
      totalCostRaw += Number(row.cost_usd || 0);
    }

    const totalCalls = entries.length;
    const totalCostUsd = Number(totalCostRaw.toFixed(6));
    const remainingUsd = Number(Math.max(0, monthlyCapUsd - totalCostUsd).toFixed(6));

    if (fmt === "json") {
      const byPurpose = getBreakdownByPurpose(monthPrefix).map((row) => ({
        purpose: row.purpose,
        calls: Number(row.calls || 0),
        total_usd: Number(Number(row.total_usd || 0).toFixed(6))
      }));
      return JSON.stringify(
        {
          month: monthPrefix,
          capUsd: monthlyCapUsd,
          totalCalls,
          totalInputTokens,
          totalOutputTokens,
          totalCostUsd,
          remainingUsd,
          byPurpose,
          entries
        },
        null,
        2
      );
    }

    const header = ["id", "created_at", "model", "purpose", "input_tokens", "output_tokens", "cost_usd"].join(",");
    const dataLines = entries.map((row) =>
      [
        row.id,
        row.created_at,
        row.model,
        row.purpose,
        row.input_tokens,
        row.output_tokens,
        Number(row.cost_usd || 0).toFixed(6)
      ]
        .map(escapeCsvField)
        .join(",")
    );
    const totalLine = [
      "TOTAL",
      monthPrefix,
      "all",
      `${totalCalls} calls`,
      totalInputTokens,
      totalOutputTokens,
      totalCostUsd.toFixed(6)
    ]
      .map(escapeCsvField)
      .join(",");

    return [header, ...dataLines, totalLine].join("\n");
  }

  function createBoundStreamMeter(options = {}) {
    return createStreamMeter({
      pricingTable,
      blockedTerms,
      recordUsage,
      ...options
    });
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
    estimateStreamTokens,
    createStreamMeter: createBoundStreamMeter,
    getMonthlySpend,
    canSpend,
    recordUsage,
    getBreakdownByPurpose,
    exportMonthlyReport,
    scanConfidentiality: (text) => scanConfidentiality(text, { blockedTerms }),
    redactConfidentiality: (text) => redactConfidentiality(text, { blockedTerms }),
    guardedCall,
    close
  };
}
