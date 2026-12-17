const test = require("node:test");
const assert = require("node:assert/strict");
const { agentFor, parse, prime, setResolver } = require("../app/proxy");

test.afterEach(() => setResolver(null));

test("Chromium proxy lists pick the first usable entry", () => {
  assert.equal(parse("PROXY 127.0.0.1:7890; DIRECT"), "http://127.0.0.1:7890");
  assert.equal(parse("HTTPS proxy.test:443"), "https://proxy.test:443");
  assert.equal(parse("DIRECT"), null);
  assert.equal(parse("DIRECT; PROXY 127.0.0.1:1"), null);
  assert.equal(parse("SOCKS5 127.0.0.1:1080"), null);
  assert.equal(parse(""), null);
  assert.equal(parse(undefined), null);
});

test("the system proxy becomes a tunnelling agent and DIRECT stays direct", async () => {
  const seen = [];
  setResolver(async (url) => {
    seen.push(url);
    return "PROXY 127.0.0.1:7890; DIRECT";
  });
  await prime(["https://generativelanguage.googleapis.com"]);
  const agent = agentFor(
    "wss://generativelanguage.googleapis.com/ws?key=secret",
  );
  assert.equal(agent.proxy.href, "http://127.0.0.1:7890/");
  assert.deepEqual(seen, ["https://generativelanguage.googleapis.com"]);
  setResolver(async () => "DIRECT");
  await prime(["https://generativelanguage.googleapis.com"]);
  assert.equal(
    agentFor("https://generativelanguage.googleapis.com"),
    undefined,
  );
});

test("a failing resolver connects directly instead of blocking", async () => {
  setResolver(async () => {
    throw Error("no proxy service");
  });
  await prime(["https://example.test"]);
  assert.equal(agentFor("https://example.test"), undefined);
});

test("a host that was never primed connects directly", () => {
  assert.equal(agentFor("https://never-primed.test"), undefined);
});

test("without a resolver the environment proxy applies unless NO_PROXY matches", async () => {
  const env = { HTTPS_PROXY: "http://127.0.0.1:8080" };
  await prime(["https://api.test"], env);
  assert.equal(
    agentFor("https://api.test").proxy.href,
    "http://127.0.0.1:8080/",
  );
  await prime(["https://api.test"], { ...env, NO_PROXY: ".test" });
  assert.equal(agentFor("https://api.test"), undefined);
  await prime(["https://api.test"], { ALL_PROXY: "socks5://127.0.0.1:1" });
  assert.equal(agentFor("https://api.test"), undefined);
});
