const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { createSession, repair } = require("../app/robot/session");
const { fakeLauncher, fakeModel, call, until } = require("./fixtures/robot");

function setup({ replies, approve, launcher = fakeLauncher(), ...rest }) {
  const events = [];
  const model = fakeModel(replies);
  const session = createSession({
    launcher,
    model,
    approve: approve ?? (async () => {}),
    emit: (e) => events.push(e),
    poll: 0.001,
    ...rest,
  });
  const of = (type) => events.filter((e) => e.type === type);
  return { launcher, model, session, events, of };
}
const reply = (...calls) => ({ content: "", tool_calls: calls });
const wait = (signal) =>
  new Promise((resolve, reject) =>
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    }),
  );

test("speaking during a pick stops it at once and the model replans", async () => {
  const launcher = fakeLauncher({ polls: 1e9 });
  const { session, of, model } = setup({
    launcher,
    replies: [
      reply(call("pick", { object: "apple" })),
      reply(call("say", { text: "Tangerine instead." })),
      { content: "OK." },
    ],
  });
  await session.hear("Get me an apple.");
  await until(() => of("phase").some((e) => e.phase === "pregrasp"));
  await until(() => launcher.goals.size === 1);
  const before = launcher.calls.length;
  await session.hear("No, the tangerine.");
  // The first thing sent after the utterance is the cancel.
  assert.equal(launcher.calls[before].name, "cancel_goal");
  const [reflex] = of("reflex");
  assert.equal(reflex.skill, "pick");
  assert.equal(reflex.phase, "pregrasp");
  assert.equal(typeof reflex.ms, "number");
  await session.idle();
  assert.deepEqual(launcher.after(before), []);
  assert.equal(of("replan").length, 2);
  // The model learned what was cancelled and where.
  const note = model.seen[1].at(-1).content;
  assert.match(note, /\[person\] No, the tangerine\./);
  assert.match(note, /"skill":"pick".*"phase":"pregrasp"/);
  await session.close();
});

test("a model turn cut off by speech can't start a motion", async () => {
  let answer;
  const { session, launcher, of } = setup({
    replies: [
      // The first answer arrives after the person spoke again.
      () =>
        new Promise((resolve) => {
          answer = () => resolve(reply(call("pick", { object: "apple" })));
        }),
      { content: "Stopped." },
    ],
  });
  const first = session.hear("Get me an apple.");
  await first;
  await until(() => answer);
  await session.hear("Stop, do nothing.");
  answer();
  await session.idle();
  await delay(10);
  assert.deepEqual(launcher.motions(), []);
  assert.deepEqual(of("start"), []);
  await session.close();
});

test("a turn cut off between its tool calls leaves answered calls only", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const launcher = fakeLauncher();
  const find = launcher.call;
  let reading = false;
  launcher.call = async (name, ...rest) => {
    if (name === "get_ee_pose") {
      reading = true;
      await gate;
    }
    return find(name, ...rest);
  };
  const { session, model, of } = setup({
    launcher,
    replies: [
      reply(call("state", {}, "a"), call("pick", { object: "apple" }, "b")),
      { content: "Waiting." },
    ],
  });
  await session.hear("Get me an apple.");
  await until(() => reading);
  await session.hear("Wait.");
  release();
  await session.idle();
  assert.deepEqual(launcher.motions(), []);
  assert.deepEqual(of("start"), []);
  const sent = model.seen[1];
  const tools = sent.filter((m) => m.role === "tool");
  assert.deepEqual(
    tools.map((m) => m.tool_call_id),
    ["a", "b"],
  );
  const at = sent.findIndex((m) => m.tool_calls);
  assert.equal(sent[at + 1].role, "tool");
  assert.equal(sent[at + 2].role, "tool");
  await session.close();
});

test("repair answers orphaned tool calls right after their message", () => {
  const messages = [
    { role: "system", content: "" },
    {
      role: "assistant",
      content: "",
      tool_calls: [{ id: "1" }, { id: "2" }],
    },
    { role: "tool", tool_call_id: "1", content: "ok" },
    { role: "user", content: "[person] stop" },
  ];
  repair(messages);
  assert.deepEqual(
    messages.map((m) => m.role + (m.tool_call_id ?? "")),
    ["system", "assistant", "tool1", "tool2", "user"],
  );
  assert.match(messages[3].content, /Not run/);
  assert.equal(repair(messages).length, 5);
});

test("a refused approval sends no motion", async () => {
  const { session, launcher, of, model } = setup({
    approve: async () => {
      throw Error("Action cancelled");
    },
    replies: [reply(call("pick", { object: "apple" })), { content: "OK." }],
  });
  await session.hear("Get me an apple.");
  await session.idle();
  assert.deepEqual(launcher.motions(), []);
  assert.equal(of("refused").length, 1);
  assert.match(model.seen[1].at(-1).content, /did not allow/);
  await session.close();
});

test("speaking while approval is pending withdraws the proposal", async () => {
  let asked;
  const { session, launcher, of } = setup({
    approve: (plans, signal) => {
      asked = plans;
      return wait(signal);
    },
    replies: [reply(call("pick", { object: "apple" })), { content: "OK." }],
  });
  await session.hear("Get me an apple.");
  await until(() => asked);
  assert.match(asked[0].describe, /pick the apple with the left arm/);
  await session.hear("Never mind.");
  await session.idle();
  assert.deepEqual(launcher.motions(), []);
  assert.deepEqual(of("start"), []);
  assert.deepEqual(of("refused"), []);
  await session.close();
});

test("approval is on unless explicitly skipped", async () => {
  let asked = 0;
  const approve = async () => {
    asked++;
  };
  const replies = () => [
    reply(call("home", { arm: "left" })),
    { content: "Home." },
  ];
  const on = setup({ approve, replies: replies() });
  await on.session.hear("Rest your left arm.");
  await on.session.idle();
  assert.equal(asked, 1);
  const off = setup({ approve, replies: replies(), skipApproval: true });
  await off.session.hear("Rest your left arm.");
  await off.session.idle();
  assert.equal(asked, 1);
  assert.equal(off.of("done").length, 1);
});

test("an invalid batch sends nothing at all", async () => {
  const batches = [
    reply(call("say", { text: "hi" }), call("pick", { object: "banana" })),
    reply(call("pick", { object: "apple" }), call("home", { arm: "right" })),
    reply(call("say", { text: "hi" }), call("launch_sim", {})),
    reply({
      id: "x",
      type: "function",
      function: { name: "say", arguments: "{" },
    }),
  ];
  for (const batch of batches) {
    const { session, launcher, of, model } = setup({
      replies: [batch, { content: "Sorry." }],
    });
    await session.hear("Do it.");
    await session.idle();
    assert.deepEqual(launcher.motions(), []);
    assert.deepEqual(of("say"), []);
    const answers = model.seen[1].filter((m) => m.role === "tool");
    assert.equal(answers.length, batch.tool_calls.length);
    assert.ok(answers.every((m) => /^Not run/.test(m.content)));
    await session.close();
  }
});

test("a finished motion goes back to the model", async () => {
  const { session, of, model } = setup({
    replies: [
      reply(call("pick", { object: "tangerine" })),
      { content: "Got it." },
    ],
  });
  await session.hear("Get me a tangerine.");
  await session.idle();
  assert.equal(of("done")[0].result.holding, true);
  assert.match(model.seen[1].at(-1).content, /pick finished/);
  assert.equal(of("reply")[0].text, "Got it.");
  await session.close();
});

test("close cancels the goal and leaves nothing polling", async () => {
  const launcher = fakeLauncher({ polls: 1e9 });
  const { session } = setup({
    launcher,
    replies: [reply(call("pick", { object: "apple" }))],
  });
  await session.hear("Get me an apple.");
  await until(() => launcher.goals.size === 1);
  await session.close();
  const after = launcher.calls.length;
  assert.deepEqual(
    launcher.calls.slice(-2).map((c) => c.name),
    ["cancel_goal", "get_goal"],
  );
  await delay(20);
  assert.equal(launcher.calls.length, after);
  // A closed session ignores anything else said.
  await session.hear("Get me a tangerine.");
  assert.equal(launcher.calls.length, after);
});

test("interrupt stops the motion and waits for the person", async () => {
  const launcher = fakeLauncher({ polls: 1e9 });
  const { session, model } = setup({
    launcher,
    replies: [reply(call("pick", { object: "apple" }))],
  });
  await session.hear("Get me an apple.");
  await until(() => launcher.goals.size === 1);
  await session.interrupt();
  await session.idle();
  assert.equal(model.seen.length, 1);
  assert.equal([...launcher.goals.values()][0].status, "canceled");
  await session.close();
});

test("two utterances in a row reach the model in the order they were said", async () => {
  const launcher = fakeLauncher({ polls: 1e9 });
  const original = launcher.call;
  launcher.call = async (name, ...rest) => {
    if (name === "cancel_goal") await delay(30);
    return original(name, ...rest);
  };
  const { session, model } = setup({
    launcher,
    replies: [reply(call("pick", { object: "apple" }))],
  });
  await session.hear("Get me an apple.");
  await until(() => launcher.goals.size === 1);
  const first = session.hear("No, wait.");
  const second = session.hear("Get me a tangerine.");
  await Promise.all([first, second]);
  await session.idle();
  const people = model.seen
    .at(-1)
    .filter((m) => m.role === "user")
    .map((m) => m.content);
  assert.equal(people.length, 3);
  assert.match(
    people[1],
    /^\[person\] No, wait\.\n\[runtime\] Your pick was stopped/,
  );
  assert.equal(people[2], "[person] Get me a tangerine.");
  await session.close();
});

test("Ctrl+C while a stop is pending leaves the session idle", async (t) => {
  const launcher = fakeLauncher({ polls: 1e9 });
  const original = launcher.call;
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let cancelling = false;
  launcher.call = async (name, ...rest) => {
    if (name === "cancel_goal") {
      cancelling = true;
      await gate;
    }
    return original(name, ...rest);
  };
  const { session, model, of } = setup({
    launcher,
    replies: [
      reply(call("pick", { object: "apple" })),
      reply(call("pick", { object: "tangerine" })),
    ],
  });
  t.after(() => session.close());
  await session.hear("Get me an apple.");
  await until(() => launcher.goals.size === 1);
  const heard = session.hear("No, the tangerine.");
  await until(() => cancelling);
  const interrupted = session.interrupt();
  release();
  await Promise.all([heard, interrupted]);
  await delay(30);
  assert.equal(model.seen.length, 1);
  assert.equal(session.busy, false);
  assert.equal(launcher.calls.filter((c) => c.name === "move_ee").length, 1);
  assert.deepEqual(of("start").length, 1);
  // A new request still works.
  model.replies.splice(0, Infinity, { content: "Ready." });
  await session.hear("Are you there?");
  await session.idle();
  assert.equal(model.seen.length, 2);
  assert.match(
    model.seen[1].map((m) => m.content).join("\n"),
    /pressed Stop[\s\S]*\[person\] Are you there\?/,
  );
});

test("after an unconfirmed stop the model can't start a motion until Ctrl+C confirms one", async () => {
  const launcher = fakeLauncher({ polls: 1e9, cancel: "reject" });
  const { session, model, of } = setup({
    launcher,
    replies: [
      reply(call("pick", { object: "apple" })),
      reply(call("pick", { object: "tangerine" })),
      { content: "I can't move until the stop is confirmed." },
    ],
  });
  await session.hear("Get me an apple.");
  await until(() => launcher.goals.size === 1);
  await session.hear("No, the tangerine.");
  await session.idle();
  assert.equal(of("reflex")[0].confirmed, false);
  assert.equal(launcher.calls.filter((c) => c.name === "move_ee").length, 1);
  assert.match(model.seen[1].at(-1).content, /NOT confirmed/);
  const refused = model.seen[2].filter((m) => m.role === "tool").at(-1);
  assert.match(refused.content, /^Not run.*not confirmed/i);
  launcher.cancel = "ok";
  const stopped = await session.interrupt();
  assert.equal(stopped.confirmed, true);
  await session.close();
});
