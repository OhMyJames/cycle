import { expect, test } from "bun:test";
import { modes, options, policy, turnPolicy } from "../src/settings.ts";

test("Codex owns its permission mapping and exposes model-dependent effort options", () => {
  expect(policy("read-only")).toMatchObject({ approvalPolicy: "on-request", sandbox: "read-only" });
  expect(policy("full-access")).toMatchObject({
    approvalPolicy: "never",
    sandbox: "danger-full-access",
  });
  expect(turnPolicy("untrusted")).toMatchObject({
    approvalPolicy: "untrusted",
    sandboxPolicy: { type: "workspaceWrite" },
  });
  expect(modes.map((mode) => mode.value)).toEqual([
    "default",
    "untrusted",
    "read-only",
    "auto-review",
    "plan",
    "full-access",
  ]);
  const catalog = [
    {
      id: "m1",
      model: "gpt-test",
      upgrade: null,
      upgradeInfo: null,
      availabilityNux: null,
      displayName: "Test model",
      description: "A test model",
      modelSpecialty: null,
      hidden: false,
      supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
      defaultReasoningEffort: "high",
      inputModalities: [],
      supportsPersonality: false,
      multiAgentVersion: null,
      additionalSpeedTiers: [],
      serviceTiers: [],
      defaultServiceTier: null,
      availableAccessPrograms: null,
      isDefault: true,
    },
  ];
  const model = options("default", catalog, "gpt-test", "high");
  expect(model.find((option) => option.configId === "model")?.currentValue).toBe("gpt-test");
  expect(model.find((option) => option.configId === "effort")?.options).toEqual([
    { value: "default", name: "Default" },
    { value: "high", name: "High" },
  ]);
});

test("effort options use short tier names and keep the long sentence as description", () => {
  const ids = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "turbo"];
  const catalog = [
    {
      model: "gpt-test",
      displayName: "Test",
      description: "",
      hidden: false,
      isDefault: true,
      supportedReasoningEfforts: ids.map((id) => ({
        reasoningEffort: id,
        description: `Long sentence about ${id} reasoning`,
      })),
      defaultReasoningEffort: "medium",
    },
  ] as unknown as Parameters<typeof options>[1];
  const effort = options("default", catalog, "gpt-test", "medium").find(
    (option) => option.configId === "effort",
  );
  expect(effort?.options.slice(1)).toEqual(
    ["None", "Minimal", "Low", "Medium", "High", "XHigh", "Max", "Ultra", "Turbo"].map((name) => ({
      value: name.toLowerCase(),
      name,
      description: `Long sentence about ${name.toLowerCase()} reasoning`,
    })),
  );
});
