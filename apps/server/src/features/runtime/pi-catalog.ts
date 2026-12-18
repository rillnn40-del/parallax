import { type Api, type Model } from "@earendil-works/pi-ai";
import { type BuiltinProvider, getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import type { ProviderSecretRecord } from "../providers/service.ts";

const OPENAI_COMPAT_FALLBACK_PROVIDERS: readonly BuiltinProvider[] = [
  "openai",
  "deepseek",
  "openrouter",
  "xai",
  "groq",
  "mistral",
  "together",
  "fireworks",
  "cloudflare-workers-ai",
  "moonshotai",
  "moonshotai-cn",
  "minimax",
  "minimax-cn",
  "zai",
  "zai-coding-cn",
  "qwen-token-plan",
  "qwen-token-plan-cn",
];

function inferOpenAiCatalogProviders(baseUrl: string): BuiltinProvider[] {
  const lower = baseUrl.toLowerCase();
  const prioritized: BuiltinProvider[] = [];
  const push = (...ids: BuiltinProvider[]) => {
    for (const id of ids) {
      if (!prioritized.includes(id)) {
        prioritized.push(id);
      }
    }
  };

  if (lower.includes("deepseek")) {
    push("deepseek");
  }
  if (lower.includes("openrouter.ai")) {
    push("openrouter");
  }
  if (lower.includes("api.openai.com")) {
    push("openai");
  }
  if (lower.includes("x.ai")) {
    push("xai");
  }
  if (lower.includes("groq.com")) {
    push("groq");
  }
  if (lower.includes("mistral.ai")) {
    push("mistral");
  }
  if (lower.includes("together.xyz")) {
    push("together");
  }
  if (lower.includes("fireworks.ai")) {
    push("fireworks");
  }
  if (lower.includes("cloudflare.com")) {
    push("cloudflare-workers-ai");
  }
  if (lower.includes("moonshot.cn")) {
    push("moonshotai-cn", "moonshotai");
  } else if (lower.includes("moonshot.ai")) {
    push("moonshotai", "moonshotai-cn");
  }
  if (lower.includes("minimaxi.com") || lower.includes("minimax.chat")) {
    push("minimax-cn", "minimax");
  } else if (lower.includes("minimax")) {
    push("minimax", "minimax-cn");
  }
  if (lower.includes("bigmodel.cn")) {
    push("zai-coding-cn", "zai");
  } else if (lower.includes("z.ai")) {
    push("zai", "zai-coding-cn");
  }
  if (lower.includes("dashscope")) {
    push("qwen-token-plan-cn", "qwen-token-plan");
  }

  push(...OPENAI_COMPAT_FALLBACK_PROVIDERS);
  return prioritized;
}

function findMatchingCatalogModel(
  models: readonly Model<Api>[],
  lookupId: string,
  targetApi: Api,
): Model<Api> | null {
  const lowerLookup = lookupId.toLowerCase();
  const exactSameApi = models.find(
    (m) => m.api === targetApi && m.id === lookupId,
  );
  if (exactSameApi) {
    return exactSameApi;
  }
  const ciSameApi = models.find(
    (m) => m.api === targetApi && m.id.toLowerCase() === lowerLookup,
  );
  if (ciSameApi) {
    return ciSameApi;
  }
  const exactAnyApi = models.find((m) => m.id === lookupId);
  if (exactAnyApi) {
    return exactAnyApi;
  }
  return models.find((m) => m.id.toLowerCase() === lowerLookup) ?? null;
}

const catalogCache = new Map<string, Model<Api> | null>();

export function lookupPiCatalogModel(provider: ProviderSecretRecord, modelId: string, api: Api) {
  let host: string;
  try { host = new URL(provider.baseUrl).host.toLowerCase(); } catch { return null; }
  const key = JSON.stringify([provider.kind, host, modelId, api]);
  const cached = catalogCache.get(key);
  if (cached !== undefined) return cached;
  const result = findPiCatalogModel({ ...provider, baseUrl: host }, modelId, api);
  if (catalogCache.size >= 128) catalogCache.delete(catalogCache.keys().next().value!);
  catalogCache.set(key, result);
  return result;
}

function findPiCatalogModel(
  provider: ProviderSecretRecord,
  normalizedModelId: string,
  targetApi: Api,
): Model<Api> | null {
  if (provider.kind === "faux") {
    return null;
  }

  if (provider.kind === "google") {
    const models = getBuiltinModels("google");
    const direct = findMatchingCatalogModel(models, normalizedModelId, targetApi);
    if (direct) {
      return direct;
    }
    const slashIdx = normalizedModelId.lastIndexOf("/");
    if (slashIdx >= 0 && slashIdx + 1 < normalizedModelId.length) {
      return findMatchingCatalogModel(
        models,
        normalizedModelId.slice(slashIdx + 1),
        targetApi,
      );
    }
    return null;
  }

  if (provider.kind === "anthropic") {
    const models = getBuiltinModels("anthropic");
    const direct = findMatchingCatalogModel(models, normalizedModelId, targetApi);
    if (direct) {
      return direct;
    }
    const slashIdx = normalizedModelId.lastIndexOf("/");
    if (slashIdx >= 0 && slashIdx + 1 < normalizedModelId.length) {
      return findMatchingCatalogModel(
        models,
        normalizedModelId.slice(slashIdx + 1),
        targetApi,
      );
    }
    return null;
  }

  const candidateProviders = inferOpenAiCatalogProviders(provider.baseUrl);
  let crossApiMatch: Model<Api> | null = null;
  for (const builtinProvider of candidateProviders) {
    const found = findMatchingCatalogModel(
      getBuiltinModels(builtinProvider),
      normalizedModelId,
      targetApi,
    );
    if (!found) {
      continue;
    }
    if (found.api === targetApi) {
      return found;
    }
    crossApiMatch ??= found;
  }
  return crossApiMatch;
}

export function normalizeCatalogLookupInput(
  provider: ProviderSecretRecord,
  modelId: string,
): { readonly effectiveModelId: string; readonly targetApi: Api } {
  const rawModelId =
    modelId.trim() || provider.defaultModel.trim() || "default";
  const effectiveModelId =
    provider.kind === "google"
      ? rawModelId.replace(/^models\//, "") || "default"
      : rawModelId;
  const targetApi: Api =
    provider.kind === "anthropic"
      ? "anthropic-messages"
      : provider.kind === "google"
        ? "google-generative-ai"
        : "openai-completions";
  return { effectiveModelId, targetApi };
}

/**
 * Returns the physical `contextWindow` from `pi-ai`'s builtin catalog when the
 * model is known (`> 0`), or `undefined` for `faux` / custom uncataloged models.
 * Used to clamp soft `contextBudgetTokens` without reducing custom endpoints.
 */
export function resolveKnownModelContextWindow(
  provider: ProviderSecretRecord,
  modelId: string,
): number | undefined {
  const { effectiveModelId, targetApi } = normalizeCatalogLookupInput(
    provider,
    modelId,
  );
  const catalogWindow = lookupPiCatalogModel(
    provider,
    effectiveModelId,
    targetApi,
  )?.contextWindow;
  if (
    typeof catalogWindow === "number" &&
    Number.isFinite(catalogWindow) &&
    catalogWindow > 0
  ) {
    return Math.floor(catalogWindow);
  }
  return undefined;
}
