import assert from "node:assert/strict";
import test from "node:test";
import { createCostGuard, estimateCostUsd, redactConfidentiality, routeTier, scanConfidentiality } from "../src/index.mjs";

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
