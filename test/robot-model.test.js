const test = require("node:test");
const assert = require("node:assert/strict");
const { createModel } = require("../app/robot/model");
const { createSession } = require("../app/robot/session");
const { fakeLauncher, call } = require("./fixtures/robot");

const pick = call("pick", { object: "apple" });
const answer =
  (choice, status = 200) =>
  async () =>
    Response.json(choice, { status });
const model = (request) =>
  createModel({ provider: "deepseek", key: "k", model: "m", request });

const incomplete = {
  "a reply cut off at the token limit": answer({
    choices: [
      { finish_reason: "length", message: { content: "", tool_calls: [pick] } },
    ],
  }),
  "a filtered reply": answer({
    choices: [
      {
        finish_reason: "content_filter",
        message: { content: "", tool_calls: [pick] },
      },
    ],
  }),
  "a refusal": answer({
    choices: [
      {
        finish_reason: "stop",
        message: { content: "", refusal: "I can't help.", tool_calls: [pick] },
      },
    ],
  }),
  "a provider error in the body": answer({
    error: { message: "overloaded" },
    choices: [{ finish_reason: "tool_calls", message: { tool_calls: [pick] } }],
  }),
  "an unknown finish reason": answer({
    choices: [
      {
        finish_reason: "insufficient_system_resource",
        message: { tool_calls: [pick] },
      },
    ],
  }),
  "an HTTP error": answer({ error: { message: "bad key" } }, 401),
  "no finish reason": answer({
    choices: [{ message: { content: "", tool_calls: [pick] } }],
  }),
};

for (const [name, request] of Object.entries(incomplete))
  test(`${name} never reaches the session`, async () => {
    const launcher = fakeLauncher();
    const events = [];
    let asked = 0;
    const session = createSession({
      launcher,
      model: model(request),
      approve: async () => {
        asked++;
        throw Error("Action cancelled");
      },
      emit: (e) => events.push(e),
      poll: 0.001,
    });
    await session.hear("Get me an apple.");
    await session.idle();
    assert.equal(asked, 0);
    assert.deepEqual(launcher.motions(), []);
    assert.deepEqual(
      events.filter((e) => ["approval", "start", "model"].includes(e.type)),
      [],
    );
    assert.equal(events.filter((e) => e.type === "error").length, 1);
    await session.close();
  });

test("complete replies pass through", async () => {
  for (const finish_reason of ["stop", "tool_calls"]) {
    const message = await model(
      answer({ choices: [{ finish_reason, message: { content: "Hi." } }] }),
    ).chat([], [], new AbortController().signal);
    assert.equal(message.content, "Hi.");
  }
});

test("errors carry neither the key nor the provider's text", async () => {
  const leaky = answer({ error: { message: "key k is wrong" } }, 401);
  await assert.rejects(
    model(leaky).chat([], [], new AbortController().signal),
    (e) => e.message === "DeepSeek answered HTTP 401.",
  );
});
