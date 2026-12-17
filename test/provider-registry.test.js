const test = require("node:test");
const assert = require("node:assert/strict");
const registry = require("../app/provider-registry");

test("provider catalog describes NVIDIA NIM and existing providers", () => {
  const list = registry.listProviders();
  const ids = list.map((p) => p.id);
  for (const id of [
    "nvidia",
    "openai",
    "deepseek",
    "openrouter",
    "vercel",
    "trustedrouter",
    "custom",
    "ollama",
    "chatgpt",
  ])
    assert.ok(ids.includes(id), "missing " + id);
  const nvidia = list.find((p) => p.id === "nvidia");
  assert.equal(nvidia.label, "NVIDIA NIM");
  assert.equal(nvidia.endpoint, "https://integrate.api.nvidia.com/v1");
  assert.equal(nvidia.keyEnv, "NVIDIA_API_KEY");
  assert.equal(nvidia.requestProvider, "nvidia");
  assert.equal(nvidia.supportsModelDiscovery, true);
  assert.equal(nvidia.supportsManualModel, true);
  assert.equal(nvidia.supportsConnectionTest, true);
  assert.equal(
    nvidia.discover,
    undefined,
    "functions are not sent to the renderer",
  );
  assert.equal(nvidia.test, undefined);
  const openai = list.find((p) => p.id === "openai");
  assert.equal(openai.requestProvider, "api");
  assert.equal(registry.providerEntry("api").id, "openai");
  assert.throws(() => registry.providerEntry("missing"), /Unknown provider/);
});

test("provider capabilities are explicit about verified versus estimated values", () => {
  const nvidia = registry.capabilitiesFor(
    "nvidia",
    "meta/llama-3.2-11b-vision-instruct",
  );
  assert.equal(nvidia.vision, true);
  assert.equal(nvidia.tools, null);
  assert.equal(nvidia.source, "heuristic");
  const deepseek = registry.capabilitiesFor("deepseek", "deepseek-chat");
  assert.equal(deepseek.source, "catalog");
  assert.equal(deepseek.streaming, true);
});

test("provider connection tests reject HTTP 200 error payloads and empty completions", async () => {
  const originalFetch = global.fetch;
  try {
    global.fetch = async () =>
      Response.json({ error: { message: "model unavailable" } });
    await assert.rejects(
      registry.testFor("deepseek", {
        key: "synthetic-key",
        model: "deepseek-chat",
      }),
      /returned no completion/,
    );
    global.fetch = async () =>
      Response.json({ choices: [{ message: { content: "   " } }] });
    global.fetch = async () =>
      Response.json({
        choices: [
          { message: { content: "OK" } },
          { error: { message: "model unavailable" } },
        ],
      });
    await assert.rejects(
      registry.testFor("deepseek", {
        key: "synthetic-key",
        model: "deepseek-chat",
      }),
      /returned no completion/,
    );
    global.fetch = async () => Response.json({ choices: [null] });
    await assert.rejects(
      registry.testFor("deepseek", {
        key: "synthetic-key",
        model: "deepseek-chat",
      }),
      /returned no completion/,
    );
    global.fetch = async () =>
      Response.json({ choices: [{ message: { content: "OK" } }] });
    assert.equal(
      (await registry.testFor("deepseek", {
        key: "synthetic-key",
        model: "deepseek-chat",
      })).ok,
      true,
    );
    await assert.rejects(
      registry.testFor("deepseek", {
        key: "synthetic-key",
        model: "deepseek-chat",
      }),
      /returned no completion/,
    );
  } finally {
    global.fetch = originalFetch;
  }
});

test("provider connection tests validate inputs before any network request", async () => {
  await assert.rejects(
    registry.testFor("nvidia", {
      key: "",
      model: "meta/llama-3.3-70b-instruct",
    }),
    /Enter your NVIDIA NIM API key/,
  );
  await assert.rejects(
    registry.testFor("nvidia", { key: "nvapi-synthetic-key", model: "" }),
    /Choose or enter a model/,
  );
  await assert.rejects(
    registry.testFor("deepseek", { key: "", model: "deepseek-chat" }),
    /Enter your API key/,
  );
  await assert.rejects(
    registry.testFor("chatgpt", { key: "", model: "x" }),
    /not available/,
  );
  await assert.rejects(
    registry.testFor("custom", { key: "k", model: "m", baseUrl: "" }),
    /base URL/,
  );
  assert.deepEqual(await registry.discoverFor("chatgpt"), []);
});
