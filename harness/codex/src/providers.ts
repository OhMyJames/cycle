import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessAdapterProviders, HarnessProviderModel } from "@cycle/harness";
import type { CatalogModel } from "./settings.ts";

export const PROVIDER_TOKEN_ENV = "CYCLE_PROVIDER_TOKEN";
export type ProviderModel = HarnessProviderModel;
export type AdapterProviders = HarnessAdapterProviders;
export type BundledModel = {
  slug: string;
  model_messages?: { instructions_template?: string | null } | null;
  base_instructions?: string | null;
};

export const providerCatalog = (models: readonly ProviderModel[]): CatalogModel[] =>
  models.map((m) => ({
    model: m.id,
    displayName: m.name,
    description: m.description,
    hidden: false,
    isDefault: false,
    supportedReasoningEfforts: m.efforts.map((e) => ({
      reasoningEffort: e.id,
      description: e.description || e.id,
    })),
    defaultReasoningEffort: m.defaultEffort,
    provider: m.provider,
  }));

const MODEL_DEFAULTS = {
  shell_type: "unified_exec",
  visibility: "none" as const,
  supported_in_api: true,
  additional_speed_tiers: [],
  service_tiers: [],
  available_access_programs: null,
  availability_nux: null,
  upgrade: null,
  include_skills_usage_instructions: false,
  include_plugin_usage_instructions: false,
  include_apps_usage_instructions: false,
  default_reasoning_summary: "auto",
  web_search_tool_type: "text",
  truncation_policy: { mode: "bytes", limit: 10_000 },
  supports_image_detail_original: false,
  comp_hash: null,
  effective_context_window_percent: 95,
  experimental_supported_tools: [],
  supports_search_tool: true,
  supports_experimental_context: false,
  use_responses_lite: false,
  supports_reasoning_effort_updates: false,
  node_repl_auto_review_required: false,
  node_repl_disabled: false,
  tool_mode: null,
  multi_agent_version: null,
  multi_agent_reasoning_effort: null,
};

export const providerCatalogDocument = (
  models: readonly ProviderModel[],
  bundled: readonly BundledModel[],
) => {
  const tpl =
    bundled.find((m) => m.slug === "gpt-5.6-sol") ??
    bundled.find((m) => m.slug === "gpt-5.5") ??
    bundled.find((m) => m.model_messages?.instructions_template || m.base_instructions);
  const instructions = tpl?.model_messages?.instructions_template ?? tpl?.base_instructions;
  if (!instructions)
    throw new Error("Codex gpt-5.6-sol has no instructions in its bundled model catalog");
  return {
    models: models.map((m, i) => {
      const ds = m.provider.id === "deepseek";
      return {
        ...MODEL_DEFAULTS,
        slug: m.id,
        display_name: m.name,
        description: m.description,
        default_reasoning_level: m.defaultEffort,
        supported_reasoning_levels: m.efforts.map((e) => ({
          effort: e.id,
          description: e.description || e.id,
        })),
        priority: 99 + i,
        model_messages: { instructions_template: instructions },
        support_verbosity: ds,
        default_verbosity: ds ? "high" : null,
        apply_patch_tool_type: ds ? "freeform" : null,
        context_window: m.contextWindow,
        max_context_window: m.contextWindow,
        auto_compact_token_limit: Math.min(250_000, Math.floor(m.contextWindow * 0.85)),
        input_modalities: m.images ? ["text", "image"] : ["text"],
        supports_parallel_tool_calls: ds ? true : null,
      };
    }),
  };
};

export async function loadBundledModels(config: {
  codexExecutable: string;
  env: Record<string, string>;
}): Promise<BundledModel[]> {
  const { [PROVIDER_TOKEN_ENV]: _, ...env } = config.env;
  const cwd =
    (env.CODEX_HOME && existsSync(env.CODEX_HOME) ? env.CODEX_HOME : undefined) ??
    (env.HOME && existsSync(env.HOME) ? env.HOME : undefined) ??
    process.cwd();
  const child = Bun.spawn([config.codexExecutable, "debug", "models", "--bundled"], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill();
  }, 20_000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (timedOut) throw new Error("Codex did not list its bundled models in 20 seconds");
    if (code !== 0)
      throw new Error(
        `Codex could not list its bundled models (${code}): ${stderr.trim().slice(0, 500)}`,
      );
    const parsed = JSON.parse(stdout) as { models?: unknown };
    if (!Array.isArray(parsed.models)) throw new Error("Codex's bundled model catalog is invalid");
    return parsed.models as BundledModel[];
  } finally {
    clearTimeout(timer);
  }
}

export async function writeProviderCatalog(document: unknown) {
  const dir = await mkdtemp(join(tmpdir(), "cycle-codex-catalog-"));
  try {
    await chmod(dir, 0o700);
    const path = join(dir, "models.json");
    await writeFile(path, JSON.stringify(document), { mode: 0o600 });
    return { dir, path };
  } catch (e) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

export const providerThreadConfig = (providers: AdapterProviders, catalogPath: string) => ({
  model_provider: "cycle",
  model_providers: {
    cycle: {
      name: "Cycle",
      base_url: providers.url,
      wire_api: "responses",
      env_key: PROVIDER_TOKEN_ENV,
    },
  },
  model_catalog_json: catalogPath,
  "shell_environment_policy.exclude": [PROVIDER_TOKEN_ENV],
});
