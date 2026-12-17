const test = require("node:test");
const assert = require("node:assert/strict");
const {
  Nvidia,
  nvidiaModels,
  nvidiaCapabilities,
  testNvidiaConnection,
  nvidiaStatus,
} = require("../app/nvidia");
const {
  saveConfig,
  readKey,
  credentials,
  availableKey,
  defaults,
  validModel,
} = require("../app/providers");

const base = "https://integrate.api.nvidia.com/v1";
const storage = {
  isEncryptionAvailable: () => true,
  getSelectedStorageBackend: () => "dpapi",
  encryptString: (s) => Buffer.from(s),
  decryptString: (b) => b.toString(),
};
const reply = (message) => Response.json({ choices: [{ message }] });

function client(request, overrides = {}) {
  return new Nvidia(
    "nvapi-synthetic-key-value",
    {
      model: "meta/llama-3.2-11b-vision-instruct",
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      error: assert.fail,
      done: assert.fail,
      ...overrides,
    },
    request,
  );
}

test("NVIDIA NIM sends the key, model, image and desktop tool to the official endpoint", async () => {
  const answers = [];
  await client(
    async (url, options) => {
      assert.equal(url, base + "/chat/completions");
      assert.equal(options.method, "POST");
      assert.equal(options.redirect, "error");
      assert.equal(
        options.headers.Authorization,
        "Bearer nvapi-synthetic-key-value",
      );
      const body = JSON.parse(options.body);
      assert.equal(body.model, "meta/llama-3.2-11b-vision-instruct");
      assert.equal(body.stream, true);
      assert.equal(body.tools[0].function.name, "desktop");
      assert.equal(body.messages.at(-1).content[1].type, "image_url");
      return reply({ content: "A settings window" });
    },
    { done: (answer) => answers.push(answer) },
  ).ask("What is on my screen?");
  assert.deepEqual(answers, ["A settings window"]);
});

test("NVIDIA NIM streams tool calls and executes them after the stream completes", async () => {
  const sse =
    "data: " +
    JSON.stringify({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: {
                  name: "desktop",
                  arguments: '{"steps":[{"action":"scroll","dy":200}]}',
                },
              },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }) +
    "\n\ndata: [DONE]\n\n";
  const actions = [],
    answers = [],
    usage = [];
  let calls = 0;
  await client(
    async () =>
      calls++
        ? reply({ content: "Scrolled" })
        : new Response(sse, {
            headers: { "Content-Type": "text/event-stream" },
          }),
    {
      act: async (steps) => {
        actions.push(steps);
        return "Executed";
      },
      done: (answer) => answers.push(answer),
      usage: (value) => usage.push(value),
    },
  ).ask("Scroll down");
  assert.deepEqual(actions, [[{ action: "scroll", dy: 200 }]]);
  assert.deepEqual(answers, ["Scrolled"]);
  assert.equal(usage[0].total_tokens, 15);
});

test("NVIDIA failures use provider-specific, key-free messages", async () => {
  const errors = [];
  for (const status of [401, 403, 402, 404, 410, 429, 500])
    await client(async () => ({ ok: false, status }), {
      error: (message) => errors.push(message),
    }).ask("What is this?");
  assert.match(errors[0], /NVIDIA NIM API key/);
  assert.match(errors[1], /NVIDIA NIM API key/);
  assert.match(errors[2], /NVIDIA NIM needs more credits/);
  assert.match(errors[3], /NVIDIA NIM.*404/);
  assert.match(errors[4], /NVIDIA NIM.*410/);
  assert.match(errors[5], /NVIDIA NIM rate limit/);
  assert.match(errors[6], /NVIDIA NIM returned 500/);
  for (const message of errors) assert(!message.includes("nvapi-synthetic"));
});

test("NVIDIA model discovery accepts only valid IDs and puts likely vision models first", async () => {
  const list = await nvidiaModels("nvapi-x", async (url, init) => {
    assert.equal(url, base + "/models");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, "Bearer nvapi-x");
    return Response.json({
      data: [
        null,
        { id: 17 },
        { id: "bad id" },
        { id: "meta/llama-3.3-70b-instruct" },
        { id: "meta/llama-3.2-11b-vision-instruct" },
        { id: "nvidia/llama-3.1-nemotron-nano-vl-8b-v1" },
        { id: "meta/llama-3.2-11b-vision-instruct" },
      ],
    });
  });
  assert.equal(list[0].id, "meta/llama-3.2-11b-vision-instruct");
  assert.equal(list.length, 3);
  assert.deepEqual(
    new Set(list.map((m) => m.id)),
    new Set([
      "meta/llama-3.2-11b-vision-instruct",
      "meta/llama-3.3-70b-instruct",
      "nvidia/llama-3.1-nemotron-nano-vl-8b-v1",
    ]),
  );
  await assert.rejects(
    nvidiaModels("k", async () => ({ ok: false, status: 500 })),
    /NVIDIA NIM model list unavailable/,
  );
  await assert.rejects(
    nvidiaModels("k", async () => Response.json({ data: "nope" })),
    /NVIDIA NIM model list unavailable/,
  );
});

test("NVIDIA capability detection is explicit about what is not verified", () => {
  const vision = nvidiaCapabilities("meta/llama-3.2-11b-vision-instruct");
  assert.equal(vision.vision, true);
  assert.equal(vision.streaming, true);
  assert.equal(vision.tools, null);
  const text = nvidiaCapabilities("meta/llama-3.3-70b-instruct");
  assert.equal(text.vision, null);
  const embed = nvidiaCapabilities("nvidia/nv-embedqa-e5-v5");
  assert.equal(embed.tools, false);
  assert.equal(embed.streaming, false);
  assert.equal(nvidiaCapabilities("").streaming, false);
});

test("connection test performs a minimal completion and classifies failures", async () => {
  let asked;
  const result = await testNvidiaConnection(
    "nvapi-synthetic",
    "meta/llama-3.2-11b-vision-instruct",
    async (url, options) => {
      asked = { url, options };
      return Response.json({ choices: [{ message: { content: "OK" } }] });
    },
  );
  assert.equal(asked.url, base + "/chat/completions");
  assert.equal(asked.options.headers.Authorization, "Bearer nvapi-synthetic");
  const body = JSON.parse(asked.options.body);
  assert.equal(body.max_tokens, 4);
  assert.equal(body.stream, false);
  assert.equal(body.tools, undefined);
  assert.equal(result.ok, true);
  assert.equal(result.model, "meta/llama-3.2-11b-vision-instruct");
  assert.equal(typeof result.latencyMs, "number");
  await assert.rejects(
    testNvidiaConnection("nvapi-synthetic", "m", async () => ({
      ok: false,
      status: 401,
    })),
    /rejected this API key/,
  );
  await assert.rejects(
    testNvidiaConnection("nvapi-synthetic", "m", async () => ({
      ok: false,
      status: 404,
    })),
    /could not find this model/,
  );
  await assert.rejects(
    testNvidiaConnection("", "m", assert.fail),
    /Enter your NVIDIA NIM API key/,
  );
  await assert.rejects(
    testNvidiaConnection("nvapi-synthetic", "", assert.fail),
    /Choose or enter a model/,
  );
  for (const invalidBody of [
    { error: { message: "model unavailable" } },
    { choices: [] },
    { choices: [{ message: { content: " " } }] },
    { choices: [{ error: { message: "model unavailable" } }] },
    { choices: [{ message: { content: "OK" } }, { error: { message: "model unavailable" } }] },
    { choices: [null] },
  ]) {
    await assert.rejects(
      testNvidiaConnection("nvapi-synthetic", "m", async () => Response.json(invalidBody)),
      /no completion/,
    );
  }
  // A valid answer remains valid when the gateway omits finish_reason.
  const noFinishReason = await testNvidiaConnection(
    "nvapi-synthetic", "m", async () => Response.json({ choices: [{ message: { content: "OK" } }] }),
  );
  assert.equal(noFinishReason.ok, true);
  await assert.rejects(
    testNvidiaConnection("nvapi-synthetic", "m", async () => Response.json({})),
    /no completion/,
  );
  await assert.rejects(
    testNvidiaConnection(
      "nvapi-synthetic",
      "m",
      async () => Response.json({ error: { message: "model unavailable" } }),
    ),
    /no completion/,
  );
  await assert.rejects(
    testNvidiaConnection(
      "nvapi-synthetic",
      "m",
      async () =>
        Response.json({ choices: [{ message: { content: " " } }] }),
    ),
    /no completion/,
  );
  await assert.rejects(
    testNvidiaConnection(
      "nvapi-synthetic",
      "m",
      async () =>
        Response.json({
          choices: [
            { message: { content: "OK" } },
            { error: { message: "model unavailable" } },
          ],
        }),
    ),
    /no completion/,
  );
  await assert.rejects(
    testNvidiaConnection("nvapi-synthetic", "m", async () =>
      Response.json({ choices: [null] }),
    ),
    /no completion/,
  );
  assert.match(nvidiaStatus(429), /rate limit/);
  assert.match(nvidiaStatus(500), /temporarily unavailable/);
  assert.match(nvidiaStatus(418), /returned 418/);
});

test("NVIDIA key is saved separately, read back and never blocks existing provider priority", () => {
  assert.equal(defaults.nvidia, "");
  assert.equal(validModel("nvidia", "meta/llama-3.3-70b-instruct"), true);
  assert.equal(validModel("nvidia", "bad id"), false);
  const prefs = {
    provider: "nvidia",
    model: "meta/llama-3.2-11b-vision-instruct",
    key: "nvapi-0123456789abcdef",
    preferences: "",
  };
  const config = saveConfig({ deepseekSecret: "b3RoZXI=" }, prefs, storage, {});
  assert.equal(config.deepseekSecret, "b3RoZXI=");
  assert.equal(readKey("nvidia", config, storage, {}), prefs.key);
  assert.equal(
    readKey("nvidia", config, storage, { NVIDIA_API_KEY: "nvapi-env-key" }),
    "nvapi-env-key",
  );
  assert.deepEqual(credentials(config, {}).nvidia, {
    saved: true,
    env: null,
  });
  for (const [key, message] of [
    ["sk-or-v1-abc", /OpenRouter/],
    ["sk-proj-abc", /OpenAI API/],
    ["AIzaSyExample", /Gemini/],
    ["sk-something", /nvapi-/],
  ])
    assert.throws(
      () => saveConfig({}, { ...prefs, key }, storage, {}),
      message,
    );
  assert.throws(
    () => saveConfig({}, { ...prefs, key: "" }, storage, {}),
    /Enter your NVIDIA NIM API key/,
  );
  const after = saveConfig(
    config,
    { ...prefs, key: "", remove: true },
    storage,
    {},
  );
  assert.equal(after.nvidiaSecret, undefined);
  assert.equal(readKey("nvidia", after, storage, {}), "");
  // Existing keys keep their priority over the newly added provider.
  assert.equal(
    availableKey({}, { DEEPSEEK_API_KEY: "sk-x", NVIDIA_API_KEY: "nvapi-x" }),
    "deepseek",
  );
  assert.equal(availableKey({}, { NVIDIA_API_KEY: "nvapi-x" }), "nvidia");
});
