const { test } = require("node:test");
const assert = require("node:assert/strict");
const { windowsExecutable } = require("../app/windows");

for (const key of [
  "ProgramFiles",
  "ProgramW6432",
  "ProgramFiles(x86)",
  "LOCALAPPDATA",
]) {
  test("find Chrome outside PATH via " + key, () => {
    const root = "C:\\Program Files";
    const file = root + "\\Google\\Chrome\\Application\\chrome.exe";
    const env = { [key]: root, PATH: "D:\\Tools" };
    assert.equal(
      windowsExecutable("chrome.exe", env, () => true),
      file,
    );
  });
}

test("skip missing installations and use an absolute PATH entry", () => {
  const env = { ProgramFiles: "C:\\Apps", PATH: ';;.;relative;"D:\\My Apps"' };
  const checked = [];
  const file = windowsExecutable("chrome.exe", env, (candidate) => {
    checked.push(candidate);
    return candidate.startsWith("D:");
  });
  assert.equal(file, "D:\\My Apps\\chrome.exe");
  assert.deepEqual(checked, [
    "C:\\Apps\\Google\\Chrome\\Application\\chrome.exe",
    file,
  ]);
});

test("missing Chrome gives a useful error without launching a bare name", () => {
  assert.throws(
    () => windowsExecutable("chrome.exe", {}),
    /Chrome was not found/,
  );
});

test("leave Windows system commands unchanged", () => {
  assert.equal(windowsExecutable("calc.exe", {}), "calc.exe");
});
