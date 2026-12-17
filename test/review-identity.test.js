const test = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: tick } = require("node:timers/promises");
const { CustomGateway } = require("../app/vercel");
const { Subscription } = require("../app/codex");

const empty = async () => {};
function chat() {
  return new CustomGateway(
    "sample",
    {
      baseUrl: "http://127.0.0.1:8081/v1",
      model: "vision/model",
      preferences: "",
      arm: empty,
      cancel: empty,
      status: empty,
      frame: async () => "",
      act: empty,
      done: empty,
      error: empty,
    },
    async () => Response.json({}),
  );
}
class Mock {
  account() {
    return true;
  }
  async request(method) {
    if (method === "model/list")
      return { data: [{ model: "mock", inputModalities: ["audio", "image"] }] };
    if (method === "thread/start") return { thread: { id: "test" } };
    if (method === "turn/start") return { turn: { id: "turn" } };
  }
  send() {}
  close() {}
}
function subscription() {
  return new Subscription(
    null,
    {
      localVoice: true,
      arm: empty,
      cancel: empty,
      status: empty,
      preferences: "",
      frame: async () => "",
      act: empty,
      done: empty,
      error: empty,
    },
    Mock,
  );
}
for (const [name, make] of [
  ["ChatCompletions", chat],
  ["Subscription", subscription],
]) {
  test(`${name}: a stale pending transcript from review A cannot cancel review B`, async () => {
    const bot = make();
    let settle;
    const first = bot.beginReview();
    const pending = { result: new Promise((resolve) => (settle = resolve)) };
    bot.watchReviewPending(bot.review, pending);
    const firstReview = bot.review;
    first.end();
    const second = bot.beginReview();
    assert.notEqual(bot.review, firstReview);
    settle("cancel");
    await tick();
    assert.equal(second.cancelled(), false);
    assert.equal(bot.review.jobs, 0);
    second.end();
  });

  test(`${name}: a late reviewTranscript from review A is ignored after review B opens`, async () => {
    const bot = make();
    let settle;
    bot.speech.transcript = () => new Promise((resolve) => (settle = resolve));
    const first = bot.beginReview();
    const firstReview = bot.review;
    const late = bot.reviewTranscript(firstReview, "old-clip");
    first.end();
    const second = bot.beginReview();
    assert.equal(second.cancelled(), false);
    settle("取消");
    await late;
    assert.equal(second.cancelled(), false);
    assert.equal(bot.review.jobs, 0);
    second.end();
    bot.close?.();
  });
}
