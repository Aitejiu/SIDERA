export interface ModelUnitPricing {
  /** USD per 1,000,000 uncached input tokens. */
  readonly inputPerM: number;
  /** USD per 1,000,000 cache-read input tokens. */
  readonly cacheReadPerM: number;
  /** USD per 1,000,000 cache-write (creation) input tokens. */
  readonly cacheWritePerM: number;
  /** USD per 1,000,000 output tokens (includes reasoning). */
  readonly outputPerM: number;
}

export interface CostSplitInput {
  readonly providerId: string;
  readonly modelId: string;
  /** Total input tokens (includes uncached + cacheRead + cacheWrite). */
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  /** Optional native cost already reported by underlying CLI log (USD). */
  readonly nativeCostUsd?: number;
}

export interface CostSplitResult {
  readonly uncachedInputTokens: number;
  readonly costUsd: number;
  readonly baseCostUsd: number;
  readonly cacheSavingsUsd: number;
  readonly priced: boolean;
}

interface PricingRule {
  readonly match: (normalizedModel: string, normalizedProvider: string) => boolean;
  readonly pricing: ModelUnitPricing;
}

function prefixOrContains(prefixes: readonly string[]): (m: string) => boolean {
  return (m: string) =>
    prefixes.some((p) => m === p || m.startsWith(`${p}-`) || m.startsWith(`${p}.`) || m.startsWith(`${p}_`) || m.includes(p));
}

/**
 * Magpie-aligned public API pricing catalog (USD per 1M tokens).
 * Ordered from most specific to more general within each model family.
 * Unmatched custom/private models return `null` (`priced: false`) and are
 * never assigned fabricated prices.
 */
const PRICING_RULES: readonly PricingRule[] = [
  // --- Anthropic Claude ---
  {
    match: prefixOrContains(['claude-opus-4-6', 'claude-opus-4-5', 'claude-4-6-opus', 'claude-4-5-opus']),
    pricing: { inputPerM: 5.0, cacheReadPerM: 0.5, cacheWritePerM: 6.25, outputPerM: 25.0 }
  },
  {
    match: prefixOrContains(['claude-opus-4-1', 'claude-opus-4', 'claude-4-opus', 'claude-3-opus']),
    pricing: { inputPerM: 15.0, cacheReadPerM: 1.5, cacheWritePerM: 18.75, outputPerM: 75.0 }
  },
  {
    match: prefixOrContains([
      'claude-sonnet-4-6',
      'claude-sonnet-4-5',
      'claude-sonnet-4',
      'claude-4-6-sonnet',
      'claude-4-5-sonnet',
      'claude-4-sonnet',
      'claude-3-7-sonnet',
      'claude-3-5-sonnet',
      'claude-3-sonnet'
    ]),
    pricing: { inputPerM: 3.0, cacheReadPerM: 0.3, cacheWritePerM: 3.75, outputPerM: 15.0 }
  },
  {
    match: prefixOrContains(['claude-haiku-4-5', 'claude-4-5-haiku']),
    pricing: { inputPerM: 1.0, cacheReadPerM: 0.1, cacheWritePerM: 1.25, outputPerM: 5.0 }
  },
  {
    match: prefixOrContains(['claude-3-5-haiku', 'claude-haiku-3-5']),
    pricing: { inputPerM: 0.8, cacheReadPerM: 0.08, cacheWritePerM: 1.0, outputPerM: 4.0 }
  },
  {
    match: prefixOrContains(['claude-3-haiku', 'claude-haiku']),
    pricing: { inputPerM: 0.25, cacheReadPerM: 0.03, cacheWritePerM: 0.3, outputPerM: 1.25 }
  },

  // --- OpenAI GPT / o-series / Codex ---
  {
    match: prefixOrContains(['gpt-5-pro', 'gpt-5-4-pro', 'gpt-5-2-pro']),
    pricing: { inputPerM: 15.0, cacheReadPerM: 1.5, cacheWritePerM: 15.0, outputPerM: 120.0 }
  },
  {
    match: prefixOrContains(['gpt-5-nano']),
    pricing: { inputPerM: 0.05, cacheReadPerM: 0.005, cacheWritePerM: 0.05, outputPerM: 0.4 }
  },
  {
    match: prefixOrContains(['gpt-5-mini', 'gpt-5-codex-mini', 'gpt-5-1-codex-mini']),
    pricing: { inputPerM: 0.25, cacheReadPerM: 0.025, cacheWritePerM: 0.25, outputPerM: 2.0 }
  },
  {
    match: prefixOrContains(['gpt-5-4', 'gpt-5-3', 'gpt-5-2', 'gpt-5-1', 'gpt-5', 'gpt-6']),
    pricing: { inputPerM: 1.25, cacheReadPerM: 0.125, cacheWritePerM: 1.25, outputPerM: 10.0 }
  },
  {
    match: prefixOrContains(['codex-mini']),
    pricing: { inputPerM: 1.5, cacheReadPerM: 0.375, cacheWritePerM: 1.5, outputPerM: 6.0 }
  },
  {
    match: (m, p) => (m === 'codex' || m.startsWith('codex-')) && (p === 'openai' || p === 'codex'),
    pricing: { inputPerM: 1.25, cacheReadPerM: 0.125, cacheWritePerM: 1.25, outputPerM: 10.0 }
  },
  {
    match: prefixOrContains(['gpt-4-1-nano']),
    pricing: { inputPerM: 0.1, cacheReadPerM: 0.025, cacheWritePerM: 0.1, outputPerM: 0.4 }
  },
  {
    match: prefixOrContains(['gpt-4-1-mini']),
    pricing: { inputPerM: 0.4, cacheReadPerM: 0.1, cacheWritePerM: 0.4, outputPerM: 1.6 }
  },
  {
    match: prefixOrContains(['gpt-4-1']),
    pricing: { inputPerM: 2.0, cacheReadPerM: 0.5, cacheWritePerM: 2.0, outputPerM: 8.0 }
  },
  {
    match: prefixOrContains(['gpt-4o-mini']),
    pricing: { inputPerM: 0.15, cacheReadPerM: 0.075, cacheWritePerM: 0.15, outputPerM: 0.6 }
  },
  {
    match: prefixOrContains(['gpt-4o']),
    pricing: { inputPerM: 2.5, cacheReadPerM: 1.25, cacheWritePerM: 2.5, outputPerM: 10.0 }
  },
  {
    match: prefixOrContains(['o3-pro']),
    pricing: { inputPerM: 20.0, cacheReadPerM: 5.0, cacheWritePerM: 20.0, outputPerM: 80.0 }
  },
  {
    match: prefixOrContains(['o4-mini', 'o3-mini']),
    pricing: { inputPerM: 1.1, cacheReadPerM: 0.275, cacheWritePerM: 1.1, outputPerM: 4.4 }
  },
  {
    match: prefixOrContains(['o3']),
    pricing: { inputPerM: 2.0, cacheReadPerM: 0.5, cacheWritePerM: 2.0, outputPerM: 8.0 }
  },
  {
    match: prefixOrContains(['o1-mini']),
    pricing: { inputPerM: 1.1, cacheReadPerM: 0.55, cacheWritePerM: 1.1, outputPerM: 4.4 }
  },
  {
    match: prefixOrContains(['o1']),
    pricing: { inputPerM: 15.0, cacheReadPerM: 7.5, cacheWritePerM: 15.0, outputPerM: 60.0 }
  },

  // --- Google Gemini ---
  {
    match: prefixOrContains(['gemini-2-5-flash-lite', 'gemini-3-flash-lite', 'gemini-2-0-flash-lite']),
    pricing: { inputPerM: 0.1, cacheReadPerM: 0.01, cacheWritePerM: 0.1, outputPerM: 0.4 }
  },
  {
    match: prefixOrContains(['gemini-2-5-flash', 'gemini-3-flash', 'gemini-3-1-flash', 'gemini-4-flash']),
    pricing: { inputPerM: 0.3, cacheReadPerM: 0.03, cacheWritePerM: 0.3, outputPerM: 2.5 }
  },
  {
    match: prefixOrContains(['gemini-2-0-flash']),
    pricing: { inputPerM: 0.1, cacheReadPerM: 0.025, cacheWritePerM: 0.1, outputPerM: 0.4 }
  },
  {
    match: prefixOrContains(['gemini-4', 'gemini-3-1-pro', 'gemini-3-pro', 'gemini-2-5-pro', 'gemini-pro']),
    pricing: { inputPerM: 1.25, cacheReadPerM: 0.125, cacheWritePerM: 1.25, outputPerM: 10.0 }
  },

  // --- DeepSeek ---
  {
    match: prefixOrContains(['deepseek-reasoner', 'deepseek-r1']),
    pricing: { inputPerM: 0.55, cacheReadPerM: 0.14, cacheWritePerM: 0.55, outputPerM: 2.19 }
  },
  {
    match: prefixOrContains(['deepseek-chat', 'deepseek-v4', 'deepseek-v3', 'deepseek-coder']),
    pricing: { inputPerM: 0.28, cacheReadPerM: 0.028, cacheWritePerM: 0.28, outputPerM: 0.42 }
  },

  // --- GLM / Zhipu ---
  {
    match: prefixOrContains(['glm-4-5-air', 'glm-4-air', 'glm-4-flash', 'glm-4-5-flash']),
    pricing: { inputPerM: 0.2, cacheReadPerM: 0.03, cacheWritePerM: 0.2, outputPerM: 1.1 }
  },
  {
    match: prefixOrContains(['glm-5', 'glm-4-7', 'glm-4-6', 'glm-4-5', 'glm-4-plus', 'glm-4']),
    pricing: { inputPerM: 0.6, cacheReadPerM: 0.11, cacheWritePerM: 0.6, outputPerM: 2.2 }
  },

  // --- Kimi / Moonshot ---
  {
    match: prefixOrContains(['kimi-k2', 'kimi-for-coding', 'kimi-k1', 'moonshot-v1']),
    pricing: { inputPerM: 0.6, cacheReadPerM: 0.15, cacheWritePerM: 0.6, outputPerM: 2.5 }
  },

  // --- Qwen ---
  {
    match: prefixOrContains(['qwen3-flash', 'qwen-turbo']),
    pricing: { inputPerM: 0.05, cacheReadPerM: 0.01, cacheWritePerM: 0.05, outputPerM: 0.2 }
  },
  {
    match: prefixOrContains(['qwen3-coder', 'qwen3-max', 'qwen-max']),
    pricing: { inputPerM: 1.2, cacheReadPerM: 0.24, cacheWritePerM: 1.2, outputPerM: 6.0 }
  },
  {
    match: prefixOrContains(['qwen3', 'qwen2-5', 'qwen-plus', 'qwq']),
    pricing: { inputPerM: 0.4, cacheReadPerM: 0.08, cacheWritePerM: 0.4, outputPerM: 1.2 }
  },

  // --- MiniMax ---
  {
    match: prefixOrContains(['minimax-m2', 'minimax-m1', 'minimax-text', 'minimax']),
    pricing: { inputPerM: 0.3, cacheReadPerM: 0.03, cacheWritePerM: 0.3, outputPerM: 1.2 }
  },

  // --- xAI Grok ---
  {
    match: prefixOrContains(['grok-3-mini', 'grok-code']),
    pricing: { inputPerM: 0.3, cacheReadPerM: 0.075, cacheWritePerM: 0.3, outputPerM: 0.5 }
  },
  {
    match: prefixOrContains(['grok-4', 'grok-3', 'grok-2']),
    pricing: { inputPerM: 3.0, cacheReadPerM: 0.75, cacheWritePerM: 3.0, outputPerM: 15.0 }
  }
];

function normalizeModelToken(rawModelId: string): string {
  let clean = rawModelId.trim().toLowerCase();
  const slashIdx = clean.lastIndexOf('/');
  if (slashIdx >= 0 && slashIdx < clean.length - 1) {
    clean = clean.slice(slashIdx + 1);
  }
  // Strip trailing routing qualifiers like `:free`, `:thinking`, `@20250514`
  clean = clean.replace(/[:@].*$/, '');
  // Strip trailing date stamps like `-20250514` or `-2025-05-14`
  clean = clean.replace(/-(?:20\d{2}-?\d{2}-?\d{2}|latest)$/, '');
  // Normalize dots & underscores to hyphens so `4.5` / `4_5` / `4-5` match uniformly.
  clean = clean.replace(/[._]+/g, '-');
  return clean;
}

export function lookupModelUnitPricing(
  providerId: string,
  modelId: string
): ModelUnitPricing | null {
  const normalizedModel = normalizeModelToken(modelId);
  if (normalizedModel === '' || normalizedModel === 'unknown') return null;
  const normalizedProvider = providerId.trim().toLowerCase();
  for (const rule of PRICING_RULES) {
    if (rule.match(normalizedModel, normalizedProvider)) {
      return rule.pricing;
    }
  }
  return null;
}

/**
 * Computes Magpie-aligned `CostSplit` USD cost for a single usage record.
 * - Prefers valid non-negative `nativeCostUsd` if already reported by the CLI.
 * - Otherwise applies `uncachedInput * inputPerM + cacheRead * cacheReadPerM + cacheWrite * cacheWritePerM + output * outputPerM`.
 * - Computes `baseCostUsd` (uncached baseline) and `cacheSavingsUsd = max(0, baseCostUsd - costUsd)`.
 * - Returns `priced: false` with zero USD for unknown/custom models (never fabricates rates).
 */
export function computeCostSplit(input: CostSplitInput): CostSplitResult {
  const safeInput = Math.max(0, Number.isFinite(input.inputTokens) ? input.inputTokens : 0);
  const safeCacheRead = Math.min(
    safeInput,
    Math.max(0, Number.isFinite(input.cacheReadTokens) ? input.cacheReadTokens : 0)
  );
  const safeCacheWrite = Math.min(
    Math.max(0, safeInput - safeCacheRead),
    Math.max(0, Number.isFinite(input.cacheWriteTokens) ? input.cacheWriteTokens : 0)
  );
  const uncachedInputTokens = Math.max(0, safeInput - safeCacheRead - safeCacheWrite);
  const safeOutput = Math.max(0, Number.isFinite(input.outputTokens) ? input.outputTokens : 0);

  const unit = lookupModelUnitPricing(input.providerId, input.modelId);
  const fullBaseUsd =
    unit === null ? 0 : (safeInput * unit.inputPerM + safeOutput * unit.outputPerM) / 1_000_000;

  if (
    typeof input.nativeCostUsd === 'number' &&
    Number.isFinite(input.nativeCostUsd) &&
    input.nativeCostUsd >= 0
  ) {
    const costUsd = input.nativeCostUsd;
    const baseCostUsd = unit === null ? costUsd : Math.max(costUsd, fullBaseUsd);
    return {
      uncachedInputTokens,
      costUsd,
      baseCostUsd,
      cacheSavingsUsd: Math.max(0, baseCostUsd - costUsd),
      priced: true
    };
  }

  if (unit === null) {
    return {
      uncachedInputTokens,
      costUsd: 0,
      baseCostUsd: 0,
      cacheSavingsUsd: 0,
      priced: false
    };
  }

  const costUsd =
    (uncachedInputTokens * unit.inputPerM +
      safeCacheRead * unit.cacheReadPerM +
      safeCacheWrite * unit.cacheWritePerM +
      safeOutput * unit.outputPerM) /
    1_000_000;

  return {
    uncachedInputTokens,
    costUsd,
    baseCostUsd: fullBaseUsd,
    cacheSavingsUsd: Math.max(0, fullBaseUsd - costUsd),
    priced: true
  };
}
