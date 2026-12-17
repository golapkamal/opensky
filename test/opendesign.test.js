const test = require("node:test");
const assert = require("node:assert/strict");
const { OpenDesign, openDesignModels } = require("../app/opendesign");
const {
  availableKey,
  saveConfig,
  readKey,
  credentials,
  defaults,
} = require("../app/providers");

const base = "https://amr-link.open-design.ai/v1";
const json = (data) => Response.json(data);
const reply = (message) => json({ choices: [{ message }] });
const storage = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(s),
  decryptString: (b) => b.toString(),
};

function client(request, overrides = {}) {
  return new OpenDesign(
    "sk-od-test",
    {
      model: defaults.opendesign,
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

test("OpenDesign Go sends the model, screenshot, and tool to amr-link", async () => {
  const answers = [];
  await client(
    async (url, options) => {
      assert.equal(url, base + "/chat/completions");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, "Bearer sk-od-test");
      assert.equal(options.headers["X-Title"], "Opensky");
      const body = JSON.parse(options.body);
      assert.equal(body.model, "gpt-6.1-terra");
      assert.equal(body.stream, true);
      assert.equal(body.messages.at(-1).content[1].type, "image_url");
      assert.equal(body.tools[0].function.name, "desktop");
      return reply({ content: "A browser window" });
    },
    { done: (answer) => answers.push(answer) },
  ).ask("What is on my screen?");
  assert.deepEqual(answers, ["A browser window"]);
});

test("OpenDesign Go lists models with Bearer auth and sorts them", async () => {
  const models = await openDesignModels("sk-od-test", async (url, options) => {
    assert.equal(url, base + "/models");
    assert.equal(options.headers.Authorization, "Bearer sk-od-test");
    return json({
      data: [{ id: "gpt-6.1-terra" }, { id: "claude-haiku-5.5" }, { id: "" }],
    });
  });
  assert.deepEqual(models, [
    { id: "claude-haiku-5.5" },
    { id: "gpt-6.1-terra" },
  ]);
});

test("OpenDesign Go saves and reads OPENDESIGN_API_KEY credentials", () => {
  const saved = saveConfig(
    {},
    {
      provider: "opendesign",
      model: "gpt-6.1-terra",
      key: "sk-od-secret",
      preferences: "",
    },
    storage,
    {},
  );
  assert.equal(saved.provider, "opendesign");
  assert.equal(readKey("opendesign", saved, storage, {}), "sk-od-secret");
  assert.equal(credentials(saved, {}).opendesign.saved, true);
  assert.equal(availableKey({}, { OPENDESIGN_API_KEY: "env-k" }), "opendesign");
});
