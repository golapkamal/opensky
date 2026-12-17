const test = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: tick } = require("node:timers/promises");
const { translate } = require("../app/i18n");
const { CustomGateway } = require("../app/vercel");
const { Subscription } = require("../app/codex");
const {
  UNCERTAIN_PRESS,
  pauseWarning,
} = require("../app/controls/pause-warning");

const localized = translate("zh-Hans", UNCERTAIN_PRESS);
const toolTurn = {
  choices: [
    {
      finish_reason: "tool_calls",
      message: {
        role: "assistant",
        tool_calls: [
          {
            id: "native-press",
            type: "function",
            function: {
              name: "desktop",
              arguments: JSON.stringify({
                steps: [{ action: "click", x: 500, y: 500 }],
              }),
            },
          },
        ],
      },
    },
  ],
};

test("an unconfirmed native press has a localized warning and keeps legacy wording recognizable", () => {
  assert.notEqual(localized, UNCERTAIN_PRESS);
  assert.match(localized, /可能已经生效/);
  assert.match(localized, /查看结果/);
  assert.equal(
    pauseWarning(UNCERTAIN_PRESS, (text) => translate("zh-Hant", text)),
    translate("zh-Hant", UNCERTAIN_PRESS),
  );
  assert.notEqual(
    translate("ko", UNCERTAIN_PRESS),
    UNCERTAIN_PRESS,
    "Korean has a translation too",
  );
  assert.equal(
    pauseWarning(
      "Paused · Couldn’t confirm this button. No second click was sent.",
      () => "localized",
    ),
    "localized",
  );
  assert.equal(
    pauseWarning("Action cancelled", () => "localized"),
    "",
  );
});

for (const typed of [true, false]) {
  test(`ChatCompletions shows the ${typed ? "typed" : "voice"} native-press warning while voice is active`, async () => {
    const answers = [],
      errors = [];
    let presses = 0,
      cancels = 0;
    const client = new CustomGateway(
      "sample",
      {
        baseUrl: "http://127.0.0.1:8081/v1",
        model: "vision/model",
        preferences: "",
        activeVoice: () => true,
        tr: (text) => translate("zh-Hans", text),
        arm() {},
        cancel() {
          cancels++;
        },
        status() {},
        frame: async () => "data:image/jpeg;base64,AA==",
        act: async () => {
          presses++;
          throw Error(UNCERTAIN_PRESS);
        },
        done: (message) => answers.push(message),
        error: (message) => errors.push(message),
      },
      async () => Response.json(toolTurn),
    );
    client.speech.recognize = () => {};
    client.speech.transcript = async () => "Press the button";
    if (typed) await client.ask("Press the button");
    else await client.ask(null, "data:audio/wav;base64,AA==");
    assert.equal(presses, 1, "exactly one native press was attempted");
    assert.deepEqual(answers, [localized]);
    assert.deepEqual(errors, []);
    assert.equal(cancels, 1);
    assert(!client.closed, "the desktop voice session stays alive");
    assert.equal(client.hold, false);
  });
}

class Mock {
  messages = [];
  account() {
    return true;
  }
  async request(method) {
    this.messages.push({ method });
    if (method === "model/list")
      return { data: [{ model: "mock", inputModalities: ["audio", "image"] }] };
    if (method === "thread/start") return { thread: { id: "test" } };
    if (method === "turn/start") return { turn: { id: "turn" } };
  }
  send(message) {
    this.messages.push(message);
  }
  close() {}
}

for (const typed of [true, false]) {
  test(`Subscription shows the ${typed ? "typed" : "voice"} native-press warning while voice is active`, async () => {
    const answers = [],
      errors = [];
    let presses = 0,
      cancels = 0;
    const bot = new Subscription(
      null,
      {
        activeVoice: () => true,
        tr: (text) => translate("zh-Hans", text),
        arm() {},
        cancel() {
          cancels++;
        },
        status() {},
        preferences: "",
        ...(typed ? {} : { localVoice: true, language: "en" }),
        frame: async () => "sample",
        act: async () => {
          presses++;
          throw Error(UNCERTAIN_PRESS);
        },
        done: (message) => answers.push(message),
        error: (message) => errors.push(message),
      },
      Mock,
    );
    if (!typed) {
      bot.speech.recognize = () => {};
      bot.speech.transcript = async () => "Press the button";
    }
    if (typed) await bot.ask("Press the button");
    else await bot.ask(null, "data:audio/wav;base64,AA==");
    bot.server.onEvent({
      id: 7,
      method: "item/tool/call",
      params: {
        threadId: "test",
        turnId: "turn",
        tool: "desktop",
        arguments: { steps: [{ action: "click", x: 500, y: 500 }] },
      },
    });
    for (let i = 0; i < 20 && !answers.length; i++) await tick();
    assert.equal(presses, 1, "exactly one native press was attempted");
    assert.deepEqual(answers, [localized]);
    assert.deepEqual(errors, []);
    assert.equal(cancels, 1);
    assert(!bot.closed, "the desktop voice session stays alive");
    assert.equal(bot.hold, false);
  });
}
