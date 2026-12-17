const test = require("node:test");
const assert = require("node:assert/strict");
const { CustomGateway } = require("../app/vercel");
const { translate } = require("../app/i18n");

function makeClient(request, errors) {
  return new CustomGateway(
    "sample",
    {
      baseUrl: "http://127.0.0.1:8081/v1",
      model: "vision/model",
      preferences: "",
      arm() {},
      cancel() {},
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: assert.fail,
      done: assert.fail,
      error: (message) => errors.push(message),
    },
    request,
  );
}

test("null or non-JSON gateway responses report clean provider errors", async () => {
  const errors = [];
  await makeClient(
    async () => new Response("null", { status: 200 }),
    errors,
  ).ask("What is on screen?");
  await makeClient(
    async () => new Response("<html>proxy error</html>", { status: 200 }),
    errors,
  ).ask("What is on screen?");
  assert.equal(errors[0], "No response from Custom gateway.");
  assert.equal(errors[1], "Invalid response from Custom gateway.");
});

test("truncated JSON text never reaches the final answer or history", async () => {
  const errors = [],
    answers = [];
  const client = makeClient(
    async () =>
      Response.json({
        choices: [{ finish_reason: "length", message: { content: "Cut off" } }],
      }),
    errors,
  );
  client.done = (text) => answers.push(text);
  await client.ask("Summarize this page");
  assert.deepEqual(answers, []);
  assert.deepEqual(client.history, []);
  assert.deepEqual(errors, ["The model sent an invalid response."]);
});

function toolResponse(args, finish_reason) {
  return Response.json({
    choices: [
      {
        finish_reason,
        message: {
          role: "assistant",
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "desktop", arguments: args },
            },
          ],
        },
      },
    ],
  });
}

test("malformed tool call arguments report clean errors instead of raw TypeError or SyntaxError", async () => {
  const errors = [];
  await makeClient(async () => toolResponse("{truncated"), errors).ask(
    "Scroll down",
  );
  await makeClient(async () => toolResponse("null"), errors).ask("Scroll down");
  assert.equal(errors[0], "Invalid tool arguments from Custom gateway.");
  assert.match(errors[1], /Expected 1–8 actions/);
});

test("model waits discard ordinary microphone blocks and review keeps listening", async () => {
  const client = makeClient(async () => Response.json({}), []);
  let pushed = 0;
  const push = client.speech.push.bind(client.speech);
  client.speech.push = (bytes) => {
    pushed++;
    push(bytes);
  };
  const clip = Buffer.alloc(client.rate / 50);
  client.hold = true;
  client.audio(clip);
  assert.equal(pushed, 0);
  client.hold = false;
  client.audio(clip);
  assert.equal(pushed, 1);
  const gate = client.beginReview();
  client.audio(clip);
  assert.equal(pushed, 2);
  client.watchReviewPending(client.review, { result: Promise.resolve("取消") });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(gate.cancelled(), true);
  gate.end();
  assert.equal(client.reviewing, false);
});

test("clients without a local recognizer do not offer voice cancellation", () => {
  const ChatCompletions = require("../app/chat-completions");
  const base = new ChatCompletions("sample", { preferences: "" }, async () =>
    Response.json({}),
  );
  assert.equal(base.beginReview(), null);
  assert.notEqual(base.reviewing, true);
});

test("a late finishing superseded request cannot reopen another request's microphone gate", async () => {
  const errors = [],
    answers = [],
    pending = [];
  let pushed = 0;
  const client = makeClient(
    () =>
      new Promise((resolve) => {
        pending.push(resolve);
      }),
    errors,
  );
  client.done = (text) => answers.push(text);
  const push = client.speech.push.bind(client.speech);
  client.speech.push = (bytes) => {
    pushed++;
    push(bytes);
  };
  const loud = Buffer.alloc(client.rate / 25);
  for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(2400, i);
  const a = client.ask("request A");
  while (!pending[0]) await new Promise(setImmediate);
  const b = client.ask("request B");
  while (!pending[1]) await new Promise(setImmediate);
  for (let i = 0; i < 4; i++) client.audio(loud);
  assert.equal(pushed, 0);
  // A ignores its abort and only settles while B still owns the gate.
  pending[0](Response.json({ choices: [{ message: { content: "late A" } }] }));
  await a;
  assert.equal(client.hold, true);
  for (let i = 0; i < 4; i++) client.audio(loud);
  assert.equal(pushed, 0, "A must not release B's hold");
  pending[1](Response.json({ choices: [{ message: { content: "B done" } }] }));
  await b;
  assert.deepEqual(answers, ["B done"]);
  assert.equal(client.hold, false);
  client.audio(loud);
  assert.equal(pushed, 1);
});

test("a clicked control with no visible change is not clicked repeatedly", async () => {
  const errors = [],
    actions = [],
    answers = [];
  let request = 0;
  const client = makeClient(async () => {
    request++;
    if (request === 3)
      return Response.json({ choices: [{ message: { content: "Stopped." } }] });
    return Response.json({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            tool_calls: [
              {
                id: "call-" + request,
                type: "function",
                function: {
                  name: "desktop",
                  arguments: JSON.stringify({
                    steps: [
                      {
                        action: "click",
                        x: request === 1 ? 500 : 506,
                        y: request === 1 ? 500 : 503,
                      },
                    ],
                  }),
                },
              },
            ],
          },
        },
      ],
    });
  }, errors);
  client.done = (text) => answers.push(text);
  client.act = async (steps, localOnly, onFeedback) => {
    actions.push(steps);
    const feedback =
      "No visible change near the click. Remaining actions were skipped.";
    onFeedback?.(steps[0], feedback);
    return feedback;
  };
  await client.ask("Click that button.");
  assert.equal(request, 3);
  assert.equal(actions.length, 1);
  assert.deepEqual(answers, ["Stopped."]);
  assert.deepEqual(errors, []);
});

test("a fresh plan may click the same position again after intermediate steps", async () => {
  const errors = [],
    actions = [],
    answers = [];
  let request = 0;
  const client = makeClient(async () => {
    request++;
    if (request === 2)
      return Response.json({
        choices: [{ message: { content: "Finished." } }],
      });
    return Response.json({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            tool_calls: [
              {
                id: "fresh-plan",
                type: "function",
                function: {
                  name: "desktop",
                  arguments: JSON.stringify({
                    steps: [
                      { action: "click", x: 500, y: 500 },
                      { action: "press", text: "tab" },
                      { action: "click", x: 500, y: 500 },
                    ],
                  }),
                },
              },
            ],
          },
        },
      ],
    });
  }, errors);
  client.act = async (steps) => {
    actions.push(steps);
    return "Executed";
  };
  client.done = (text) => answers.push(text);
  await client.ask("Click, move to the next field, then click the same place.");
  assert.equal(request, 2);
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0], [
    { action: "click", x: 500, y: 500 },
    { action: "press", text: "tab" },
    { action: "click", x: 500, y: 500 },
  ]);
  assert.deepEqual(answers, ["Finished."]);
  assert.deepEqual(errors, []);
});

test("only the click that ran and produced uncertain feedback is recorded", async () => {
  const errors = [],
    actions = [],
    answers = [],
    requests = [];
  let request = 0;
  const batch = (id, steps) =>
    Response.json({
      choices: [
        {
          finish_reason: "tool_calls",
          message: {
            role: "assistant",
            tool_calls: [
              {
                id,
                type: "function",
                function: {
                  name: "desktop",
                  arguments: JSON.stringify({ steps }),
                },
              },
            ],
          },
        },
      ],
    });
  const client = makeClient(async (_url, options) => {
    requests.push(JSON.parse(options.body));
    request++;
    if (request === 1)
      return batch("interrupted", [
        { action: "click", x: 500, y: 500 },
        { action: "click", x: 700, y: 400 },
      ]);
    if (request === 2)
      return batch("second-never-ran", [{ action: "click", x: 700, y: 400 }]);
    if (request === 3)
      return batch("first-really-failed", [
        { action: "click", x: 504, y: 497 },
      ]);
    return Response.json({
      choices: [{ message: { content: "Finished." } }],
    });
  }, errors);
  const feedback =
    "No visible change near the click. Remaining actions were skipped.";
  let executed = 0;
  client.act = async (steps, localOnly, onFeedback) => {
    actions.push(steps);
    if (executed++ === 0) {
      // Only the first click actually ran; the later click was skipped.
      onFeedback?.(steps[0], feedback);
      return feedback;
    }
    return "The screen changed. Check the result in the new image before continuing.";
  };
  client.done = (text) => answers.push(text);
  await client.ask("Try the batch.");
  assert.equal(request, 4);
  assert.equal(
    actions.length,
    2,
    "the unexecuted second click was not blocked",
  );
  assert.deepEqual(actions[1], [{ action: "click", x: 700, y: 400 }]);
  assert.deepEqual(answers, ["Finished."]);
  assert.deepEqual(errors, []);
  const toolTexts = requests
    .flatMap((body) => body.messages)
    .filter((message) => message.role === "tool")
    .map((message) => message.content);
  const skipped = toolTexts.find((text) =>
    text.startsWith("Skipped repeated click:"),
  );
  assert.match(skipped, /earlier executed click/);
  assert.doesNotMatch(skipped, /double_click/);
});

test("stale targets end the turn quietly while API failures still report", async () => {
  for (const activeVoice of [false, true]) {
    const errors = [],
      answers = [];
    const stale = makeClient(
      async () => toolResponse('{"steps":[{"action":"click","x":10,"y":10}]}'),
      errors,
    );
    stale.activeVoice = () => activeVoice;
    stale.done = (text) => answers.push(text);
    stale.act = async () => {
      throw Error("Paused · The target changed. Ask again.");
    };
    await stale.ask("Click it");
    if (activeVoice) {
      assert.deepEqual(answers, [""]);
      assert.deepEqual(errors, []);
    } else {
      assert.deepEqual(answers, []);
      assert.deepEqual(errors, ["Paused · The target changed. Ask again."]);
    }
  }
});

test("a truncated JSON tool reply cannot dispatch actions or capture a follow-up frame", async () => {
  const errors = [],
    actions = [];
  let frames = 0;
  const args = JSON.stringify({ steps: [{ action: "scroll", dy: 90 }] });
  const client = makeClient(async () => toolResponse(args, "length"), errors);
  client.frame = async () => "screen-" + ++frames;
  client.act = async (steps) => actions.push(steps);
  await client.ask("Show more of this article");
  assert.deepEqual(actions, []);
  assert.equal(frames, 1);
  assert.deepEqual(errors, ["The model sent an invalid response."]);
});

test("closed ChatCompletions client ignores late ask() and duplicate fail()", async () => {
  let requests = 0;
  const errors = [];
  const client = makeClient(async () => {
    requests++;
    return Response.json({ choices: [{ message: { content: "ok" } }] });
  }, errors);
  client.close();
  client.fail("late error");
  await client.ask("Hello");
  assert.equal(requests, 0);
  assert.deepEqual(errors, []);
});

const steps = '{"steps":[{"action":"click","x":125,"y":250}]}';

test("a desktop call written as text gets a local hint and never acts", async () => {
  for (const content of [
    steps,
    steps + "}\n</tool_call>",
    "<tool_call>" + steps + "</tool_call>",
  ]) {
    const errors = [],
      answers = [];
    let actions = 0,
      frames = 0;
    const client = makeClient(
      async () => Response.json({ choices: [{ message: { content } }] }),
      errors,
    );
    client.frame = async () => "image-" + ++frames;
    client.act = () => actions++;
    client.done = (answer) => answers.push(answer);
    await client.ask("Click the sample button");
    assert.equal(actions, 0);
    assert.equal(frames, 1);
    assert.deepEqual(errors, []);
    assert.equal(answers.length, 1);
    assert.ok(answers[0].startsWith(content + "\n\n"));
    assert.match(answers[0], /native tool calls/);
    assert.equal(client.history.at(-1).content, content);
  }
});

test("only a standalone desktop plan on a tool-enabled turn gets the hint", async () => {
  const errors = [],
    answers = [];
  let content;
  const client = makeClient(
    async () => Response.json({ choices: [{ message: { content } }] }),
    errors,
  );
  client.done = (answer) => answers.push(answer);
  client.tr = (text) => translate("zh-Hans", text);
  for (content of [
    "For example, " + steps,
    "```json\n" + steps + "\n```",
    '{"steps":[{"action":"mix"}]}',
    '{"steps":[{"action":"click"}],"description":"example"}',
    '{"steps":[',
  ]) {
    await client.ask("Explain this snippet");
    assert.equal(answers.at(-1), content);
  }
  content = steps;
  await client.ask("What did I just ask?");
  assert.equal(answers.at(-1), content);
  await client.ask("Click the sample button");
  assert.match(answers.at(-1), /工具调用/);
  assert.deepEqual(errors, []);
});

test("request failures use fixed messages without the key or upstream text", async () => {
  const { OpenRouter } = require("../app/openrouter");
  const { Vercel } = require("../app/vercel");
  const { DeepSeek } = require("../app/deepseek");
  const options = (errors, tr) => ({
    model: "vision/model",
    preferences: "",
    tr,
    arm() {},
    cancel() {},
    status() {},
    frame: async () => "data:image/jpeg;base64,AA==",
    act: assert.fail,
    done: assert.fail,
    error: (message) => errors.push(message),
  });

  // The real fetch rejects this header before connecting and quotes it.
  const key = "sk-or-v1-sample\nsecret";
  const errors = [];
  await new OpenRouter(key, options(errors)).ask("What is on screen?");
  assert.deepEqual(errors, [
    "OpenRouter request failed. Check your network and API key.",
  ]);

  const failed = (code) =>
    Object.assign(TypeError("fetch failed"), {
      cause: Object.assign(Error("connect " + code + " " + key), { code }),
    });
  for (const [Client, label] of [
    [Vercel, "Vercel AI Gateway"],
    [DeepSeek, "DeepSeek"],
  ]) {
    for (const [error, message] of [
      [
        failed("ENOTFOUND"),
        "Could not resolve {provider}. Check your network and DNS.",
      ],
      [
        failed("ECONNREFUSED"),
        "The {provider} connection was refused. Check your network or proxy settings.",
      ],
      [
        failed("UND_ERR_CONNECT_TIMEOUT"),
        "Could not reach {provider}. Check your network or proxy settings.",
      ],
      [
        failed("CERT_HAS_EXPIRED"),
        "Could not verify the {provider} server certificate. Check your device clock or contact your network administrator.",
      ],
      [
        failed("UNKNOWN"),
        "{provider} request failed. Check your network and API key.",
      ],
      [
        new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        ),
        "{provider} timed out. Try again.",
      ],
    ]) {
      for (const locale of ["en", "ko", "zh-Hans"]) {
        const tr = (text, values) => translate(locale, text, values);
        const errors = [];
        await new Client("sample", options(errors, tr), async () =>
          Promise.reject(error),
        ).ask("What is on screen?");
        const expected = translate(locale, message, { provider: label });
        assert.deepEqual(errors, [expected]);
        assert.ok(expected.includes(label));
        if (locale !== "en") assert.notEqual(expected, message);
      }
    }
  }
});

test("an interrupted gateway stream reports an incomplete reply and discards the draft", async () => {
  const message =
    "The response from {provider} ended early. Check your connection.";
  const values = { provider: "Custom gateway" };
  for (const abrupt of [true, false]) {
    for (const locale of ["en", "ko", "zh-Hans", "zh-Hant"]) {
      const errors = [];
      let stream, preview;
      const body = new ReadableStream({
        start(controller) {
          stream = controller;
        },
      });
      const response = new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
      const client = makeClient(async () => response, errors);
      client.tr = (text, data) => translate(locale, text, data);
      client.status = (text) => (preview = text);
      const turn = client.ask("Describe this page");
      stream.enqueue(
        Buffer.from('data: {"choices":[{"delta":{"content":"Draft"}}]}\n\n'),
      );
      await new Promise(setImmediate);
      assert.equal(preview, "Draft");
      if (abrupt) stream.error(new TypeError("terminated"));
      else stream.close();
      await turn;

      const expected = translate(locale, message, values);
      assert.deepEqual(errors, [expected]);
      assert.ok(expected.includes(values.provider));
      if (locale !== "en")
        assert.notEqual(expected, translate("en", message, values));
      assert.equal(response.body.locked, false);
      assert.deepEqual(client.history, []);
    }
  }
});

test("a stream that outlasts the request deadline reports a timeout", async () => {
  const errors = [];
  const client = makeClient(async () => {
    // The 90-second request signal aborts the body read with this reason.
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(": waiting\n\n"));
      },
      pull(controller) {
        controller.error(
          new DOMException(
            "The operation was aborted due to timeout",
            "TimeoutError",
          ),
        );
      },
    });
    return new Response(body, {
      headers: { "content-type": "text/event-stream" },
    });
  }, errors);
  client.tr = (text, values) => translate("zh-Hans", text, values);
  await client.ask("What is on screen?");
  assert.deepEqual(errors, ["Custom gateway 响应超时。请重试。"]);
});
