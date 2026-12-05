# llm-cost-guard

Zero-dependency **Node.js 24+** library (`node:sqlite`) providing **tiered LLM routing**, **hard monthly USD budget enforcement**, and **bidirectional confidentiality & secret redaction** for production AI agents.

---

### Why This Exists
Naive multi-agent loops fail in production in two predictable ways:
1. **Runaway token bills** from sending every low-signal classification or pre-filter step to frontier models without a persistent budget cap.
2. **Confidentiality & credential leaks** when internal project names or API tokens slip into prompts or model outputs.

`llm-cost-guard` puts deterministic software guardrails around every LLM call in under 200 lines of zero-dependency JavaScript.

---

### Architecture

```text
Prompt ──► [ Confidentiality & Secret Scanner ] ──► [ Tier Router: Tier 0 ($0) / Tier 1 / Tier 2 ]
                                                                   │
                                                         [ SQLite Budget Cap Check ]
                                                            ├── Over Cap ─► Deterministic Fallback ($0)
                                                            └── Under Cap ─► Model Call ─► Redact Output ─► Log Cost
```

---

### Quick Start (Node >= 24)

```js
import { createCostGuard, routeTier } from "./src/index.mjs";

const guard = createCostGuard({
  dbPath: "./data/spend.db",
  monthlyCapUsd: 10,
  blockedTerms: ["InternalCodename", "ConfidentialClient"]
});

const route = routeTier({ complexity: "medium" });

const result = await guard.guardedCall({
  purpose: "proposal_draft",
  model: route.model,
  estimatedUsd: route.estimatedUsdPerCall,
  prompt: "Draft a concise engineering proposal...",
  callFn: async (cleanPrompt) => await callYourModel(cleanPrompt),
  fallbackFn: async () => "Deterministic local template output ($0)"
});
```

### Run Tests
```bash
npm test
```

---

*Built by [Kishore K](https://kishore2797.github.io) · [GitHub](https://github.com/kishore2797) · `kishorek1127@gmail.com`*
