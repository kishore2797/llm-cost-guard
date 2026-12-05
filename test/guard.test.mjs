import assert from "node:assert/strict";
import test from "node:test";
import {
  createCostGuard,
  createStreamMeter,
  estimateCostUsd,
  estimateStreamTokens,
  redactConfidentiality,
  routeTier,
  scanConfidentiality
} from "../src/index.mjs";

test("routeTier assigns tier0 for deterministic work and tier1/tier2 by complexity", () => {
  assert.equal(routeTier({ deterministicHandled: true }).tier, "tier0");
  assert.equal(routeTier({ deterministicHandled: true }).estimatedUsdPerCall, 0);
  assert.equal(routeTier({ complexity: "low", allowLocal: true }).model, "local-ollama");
  assert.equal(routeTier({ complexity: "high" }).tier, "tier2");
});

test("monthly spend cap blocks calls over cap and rolls over cleanly across months", async () => {
  const guard = createCostGuard({ dbPath: ":memory:", monthlyCapUsd: 0.05 });
  try {
    const now = new Date().toISOString();
    // Past month usage should NOT count against current month cap
    guard.recordUsage({
      model: "gpt-4o",
      purpose: "old_run",
      costUsd: 5.0,
      createdAt: "2024-01-15T10:00:00.000Z"
    });
    assert.equal(guard.getMonthlySpend(), 0);

    guard.recordUsage({ model: "gpt-4o-mini", purpose: "draft", costUsd: 0.045, createdAt: now });
    assert.equal(guard.canSpend(0.004).allowed, true);
    assert.equal(guard.canSpend(0.01).allowed, false);

    let llmCalled = false;
    const res = await guard.guardedCall({
      purpose: "draft",
      estimatedUsd: 0.01,
      prompt: "Summarize this request",
      callFn: async () => {
        llmCalled = true;
        return "LLM output";
      },
      fallbackFn: async ({ reason }) => `local-fallback:${reason}`
    });

    assert.equal(llmCalled, false);
    assert.equal(res.mode, "fallback");
    assert.equal(res.text, "local-fallback:budget_cap_reached");
  } finally {
    guard.close();
  }
});

test("bidirectional confidentiality and API secret redaction protect prompt and output", async () => {
  const blocked = ["AcmeInternal", "ProjectOrion"];
  const raw = "Deploy ProjectOrion using key sk-1234567890abcdef123456 and Bearer secret_token_1234567890";
  const scan = scanConfidentiality(raw, { blockedTerms: blocked });
  assert.equal(scan.safe, false);

  const redacted = redactConfidentiality(raw, { blockedTerms: blocked });
  assert.doesNotMatch(redacted, /ProjectOrion/);
  assert.doesNotMatch(redacted, /sk-123456/);
  assert.doesNotMatch(redacted, /secret_token_1234567890/);

  const guard = createCostGuard({ dbPath: ":memory:", monthlyCapUsd: 10, blockedTerms: blocked });
  try {
    let seenPrompt = "";
    const out = await guard.guardedCall({
      purpose: "proposal",
      model: "gpt-4o-mini",
      estimatedUsd: 0.001,
      prompt: "Write pitch mentioning AcmeInternal",
      callFn: async (cleanPrompt) => {
        seenPrompt = cleanPrompt;
        return { text: "Output leaked ProjectOrion", inputTokens: 100, outputTokens: 50 };
      }
    });
    assert.doesNotMatch(seenPrompt, /AcmeInternal/);
    assert.doesNotMatch(out.text, /ProjectOrion/);
    assert.equal(out.inputSanitized, true);
    assert.ok(guard.getBreakdownByPurpose().length === 1);
    assert.ok(estimateCostUsd("gpt-4o-mini", 1000, 1000) > 0);
  } finally {
    guard.close();
  }
});


test("estimateStreamTokens buffers character counts across chunks and validates options", () => {
  assert.equal(estimateStreamTokens(""), 0);
  assert.equal(estimateStreamTokens([]), 0);
  assert.equal(estimateStreamTokens(null), 0);

  // 12 total chars across 4 chunks -> Math.ceil(12 / 4) = 3 (not 4 from per-chunk rounding)
  const chunks = ["He", "llo ", { delta: "wor" }, { text: "ld!" }];
  assert.equal(estimateStreamTokens(chunks), 3);
  assert.equal(estimateStreamTokens(["abcd", { content: "efgh" }], { charsPerToken: 2 }), 4);

  assert.throws(() => estimateStreamTokens("hi", { charsPerToken: 0 }), RangeError);
  assert.throws(() => estimateStreamTokens("hi", { charsPerToken: -2 }), RangeError);
  assert.throws(() => estimateStreamTokens(42), TypeError);
});

test("createStreamMeter tracks chunks incrementally, redacts split leaks, and logs once via recordUsage", () => {
  const guard = createCostGuard({
    dbPath: ":memory:",
    monthlyCapUsd: 5,
    blockedTerms: ["AcmeInternal"]
  });

  try {
    const meter = guard.createStreamMeter({
      model: "gpt-4o-mini",
      purpose: "stream_summary",
      prompt: "Summarize deployment steps", // 26 chars -> 7 input tokens
      createdAt: "2026-12-05T10:00:00.000Z"
    });

    const s1 = meter.push("Deploy ");
    assert.equal(s1.chunkCount, 1);
    assert.equal(s1.outputChars, 7);
    assert.equal(s1.outputTokens, 2);
    assert.equal(s1.finalized, false);

    // Split blocked term & secret across chunks
    meter.push({ delta: "Acme" });
    meter.push({ text: "Internal key " });
    const s4 = meter.push({ content: "sk-" + "1234567890abcdef123456" });
    assert.equal(s4.chunkCount, 4);
    assert.equal(s4.outputChars, 49);
    assert.equal(s4.outputTokens, 13);

    const finalized = meter.finalize();
    assert.equal(finalized.finalized, true);
    assert.equal(finalized.inputTokens, 7);
    assert.equal(finalized.outputTokens, 13);
    assert.equal(finalized.outputSanitized, true);
    assert.doesNotMatch(finalized.text, /AcmeInternal/);
    assert.doesNotMatch(finalized.text, /1234567890abcdef123456/);
    assert.match(finalized.text, /\[REDACTED\]/);
    assert.match(finalized.text, /\[REDACTED_API_KEY\]/);

    const expectedCost = estimateCostUsd("gpt-4o-mini", 7, 13);
    assert.equal(finalized.costUsd, expectedCost);
    assert.equal(guard.getMonthlySpend("2026-12"), expectedCost);

    // Finalize is idempotent (no duplicate billing rows)
    const secondFinalize = meter.finalize();
    assert.equal(secondFinalize, finalized);
    assert.equal(guard.getMonthlySpend("2026-12"), expectedCost);

    // Pushing after finalize throws
    assert.throws(() => meter.push("extra"), /finalized/);

    // Standalone meter with explicit provider usage overrides
    const standalone = createStreamMeter({ model: "claude-3-5-haiku", inputTokens: 100 });
    standalone.push("ok");
    const overrideRes = standalone.finalize({ inputTokens: 120, outputTokens: 80 });
    assert.equal(overrideRes.inputTokens, 120);
    assert.equal(overrideRes.outputTokens, 80);
    assert.equal(overrideRes.costUsd, estimateCostUsd("claude-3-5-haiku", 120, 80));
  } finally {
    guard.close();
  }
});

test("exportMonthlyReport produces accurate JSON and RFC-4180 escaped CSV with totals and validates inputs", () => {
  const guard = createCostGuard({ dbPath: ":memory:", monthlyCapUsd: 2.5 });
  try {
    // Different month entry should be excluded from 2026-12 export
    guard.recordUsage({
      model: "gpt-4o",
      purpose: "prior_month",
      inputTokens: 1000,
      outputTokens: 500,
      costUsd: 1.25,
      createdAt: "2026-11-30T23:59:59.000Z"
    });

    guard.recordUsage({
      model: "gpt-4o-mini",
      purpose: 'draft, "v1"\nline2',
      inputTokens: 400,
      outputTokens: 200,
      costUsd: 0.00018,
      createdAt: "2026-12-01T08:00:00.000Z"
    });
    guard.recordUsage({
      model: "gemini-2.5-pro",
      purpose: "architecture",
      inputTokens: 1000,
      outputTokens: 1000,
      costUsd: 0.00625,
      createdAt: "2026-12-05T12:00:00.000Z"
    });

    const jsonReport = JSON.parse(
      guard.exportMonthlyReport({ format: "json", date: new Date("2026-12-15T00:00:00.000Z") })
    );
    assert.equal(jsonReport.month, "2026-12");
    assert.equal(jsonReport.capUsd, 2.5);
    assert.equal(jsonReport.totalCalls, 2);
    assert.equal(jsonReport.totalInputTokens, 1400);
    assert.equal(jsonReport.totalOutputTokens, 1200);
    assert.equal(jsonReport.totalCostUsd, 0.00643);
    assert.equal(jsonReport.remainingUsd, 2.49357);
    assert.equal(jsonReport.entries.length, 2);
    assert.equal(jsonReport.byPurpose.length, 2);

    const csvReport = guard.exportMonthlyReport({ format: "csv", date: "2026-12" });
    assert.match(csvReport, /^id,created_at,model,purpose,input_tokens,output_tokens,cost_usd\n/);
    assert.match(csvReport, /"draft, ""v1""\nline2"/);
    assert.match(csvReport, /\nTOTAL,2026-12,all,2 calls,1400,1200,0\.006430$/);

    // Empty month export returns zero totals cleanly
    const emptyJson = JSON.parse(guard.exportMonthlyReport({ format: "json", date: "2025-01" }));
    assert.equal(emptyJson.totalCalls, 0);
    assert.equal(emptyJson.totalCostUsd, 0);
    assert.deepEqual(emptyJson.entries, []);

    const emptyCsv = guard.exportMonthlyReport({ format: "csv", date: "2025-01" });
    assert.equal(
      emptyCsv,
      "id,created_at,model,purpose,input_tokens,output_tokens,cost_usd\nTOTAL,2025-01,all,0 calls,0,0,0.000000"
    );

    assert.throws(() => guard.exportMonthlyReport({ format: "xml", date: "2026-12" }), RangeError);
    assert.throws(() => guard.exportMonthlyReport({ format: "json", date: "2026-13" }), RangeError);
    assert.throws(() => guard.exportMonthlyReport({ format: "json", date: "not-a-date" }), RangeError);
  } finally {
    guard.close();
  }
});
