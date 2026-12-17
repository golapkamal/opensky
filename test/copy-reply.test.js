const { test } = require("node:test");
const assert = require("node:assert/strict");
const { copyReply } = require("../app/copy-reply");

test("copyReply preserves the displayed response exactly", () => {
  const response = "  A synthetic reply.\n";
  let copied;
  assert.equal(
    copyReply(response, (text) => {
      copied = text;
    }),
    true,
  );
  assert.equal(copied, response);
});

test("copyReply rejects empty, oversized and unavailable clipboard requests", () => {
  let writes = 0;
  const writeText = () => writes++;
  for (const text of ["", " \n", "x".repeat(50_001), null])
    assert.throws(() => copyReply(text, writeText));
  assert.throws(() => copyReply("sample", null), /Clipboard is unavailable/);
  assert.equal(writes, 0);
});

test("copyReply surfaces clipboard failures", () => {
  assert.throws(
    () =>
      copyReply("sample", () => {
        throw Error("synthetic clipboard failure");
      }),
    /synthetic clipboard failure/,
  );
});
