const { test } = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: tick } = require("node:timers/promises");
const { SpokenAnswer, understand } = require("../app/controls/spoken-answer");

const loud = (rate = 16000) => {
  const block = Buffer.alloc(rate / 25);
  for (let i = 0; i < block.length; i += 2)
    block.writeInt16LE(i % 4 ? 5000 : -5000, i);
  return block;
};
const quiet = (rate = 16000) => Buffer.alloc(rate / 25);

function setup(words, { rate = 16000, names } = {}) {
  const answers = [];
  const clips = [];
  const listener = new SpokenAnswer({
    rate,
    names,
    transcribe: async (clip, signal) => {
      clips.push(clip);
      const next = words.shift();
      const text = typeof next === "function" ? await next(signal) : next;
      signal.throwIfAborted();
      return text;
    },
    answer: (allow) => answers.push(allow),
    unclear: () => answers.push("unclear"),
  });
  const push = (block, count) => {
    for (let i = 0; i < count; i++) listener.push(block(rate));
  };
  return {
    listener,
    answers,
    clips,
    push,
    async say(blocks = 16) {
      push(loud, blocks);
      push(quiet, 16);
      for (let i = 0; i < 8; i++) await tick();
    },
  };
}

test("everyday ways of saying yes are understood", () => {
  for (const text of [
    "OK",
    "Okay.",
    "O.K.",
    "ok, go ahead",
    "Yes please!",
    "yeah, do it",
    "Yep",
    "sure, that's fine",
    "Allow",
    "allow it",
    "Allow once",
    "Um, yes. Go ahead.",
    "I confirm",
    "sounds good",
    "sí",
    "oui",
    "ja, bitte",
    "はい",
    "네",
    "好的",
    "允许",
  ])
    assert.equal(understand(text), true, text);
});

test("any refusal wins, even next to a yes", () => {
  for (const text of [
    "No",
    "nope",
    "Cancel",
    "stop",
    "don’t do it",
    "ok no, cancel that",
    "yes. Wait, stop",
    "not okay",
    "do not allow it",
    "never mind",
    "Node",
    "Console.",
    "nein",
    "non merci",
    "いいえ",
    "아니요",
    "不可以",
    "不要",
    "取消",
  ])
    assert.equal(understand(text), false, text);
});

test("other speech never counts as a yes", () => {
  for (const text of [
    "",
    "okay so the meeting is on Thursday",
    "he said yes to the offer",
    "open Chrome",
    "what does that do",
    "allow all actions from now on",
    "thanks",
    "Hello",
    "yet",
    "please",
    "Send",
  ])
    assert.equal(understand(text), null, text);
  assert.equal(understand("yes, send it"), null);
  assert.equal(understand("yes, send it", "Send"), true);
  assert.equal(understand("send it", "Send"), null);
  // An app picks its own button names. They cannot turn into an answer.
  assert.equal(understand("the weather", "yes the weather"), null);
});

test("a clear spoken answer is given once", async () => {
  const yes = setup(["Okay.", "okay"]);
  yes.push(quiet, 10);
  await yes.say();
  await yes.say();
  assert.deepEqual(yes.answers, [true]);
  const no = setup(["no"]);
  no.push(quiet, 10);
  await no.say();
  assert.deepEqual(no.answers, [false]);
});

test("unclear speech keeps the prompt open and the next answer still works", async () => {
  const { push, say, answers } = setup([
    "what is this",
    // An empty early transcript is requested once more at the end of speech.
    "",
    "",
    "yes",
  ]);
  push(quiet, 10);
  await say();
  await say();
  assert.deepEqual(answers, ["unclear"]);
  await say();
  assert.deepEqual(answers, ["unclear", true]);
});

test("the end of an earlier sentence cannot approve a new prompt", async () => {
  const { push, say, answers, clips } = setup(["okay"]);
  // Already talking when the prompt appeared.
  push(loud, 30);
  push(quiet, 16);
  await tick();
  assert.deepEqual([answers, clips], [[], []]);
  await say();
  assert.deepEqual(answers, [true]);
});

test("a short noise heard as okay does not approve", async () => {
  const { push, say, answers } = setup(["okay"]);
  push(quiet, 10);
  await say(5);
  assert.deepEqual(answers, ["unclear"]);
});

test("speaking again replaces an answer that is still being transcribed", async () => {
  let release;
  const { push, say, answers } = setup([
    () => new Promise((resolve) => (release = () => resolve("yes"))),
    "no, wait",
  ]);
  push(quiet, 10);
  await say();
  await say();
  release();
  await tick();
  assert.deepEqual(answers, [false]);
});

test("closing the prompt discards a late transcript", async () => {
  let release;
  const { listener, push, say, answers } = setup([
    () => new Promise((resolve) => (release = () => resolve("yes"))),
  ]);
  push(quiet, 10);
  await say();
  listener.close();
  release();
  await tick();
  push(loud, 16);
  assert.deepEqual(answers, []);
});

test("a failed transcription never approves", async () => {
  const { push, say, answers } = setup([
    () => Promise.reject(Error("Whisper stopped")),
    () => Promise.reject(Error("Whisper stopped")),
  ]);
  push(quiet, 10);
  await say();
  assert.deepEqual(answers, ["unclear"]);
});

test("24 kHz microphones are converted for Whisper", async () => {
  const { push, say, answers, clips } = setup(["yes"], { rate: 24000 });
  push(quiet, 10);
  await say();
  assert.deepEqual(answers, [true]);
  const wav = Buffer.from(clips[0].split(",")[1], "base64");
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal((wav.length - 44) % 640, 0);
});
