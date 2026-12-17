const { win32: path } = require("node:path");
const { statSync } = require("node:fs");

function isFile(file) {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function windowsExecutable(target, env = process.env, exists = isFile) {
  if (target !== "chrome.exe") return target;

  // Prefer standard installations. Never search the working directory implicitly.
  const roots = [
    env.ProgramFiles,
    env.ProgramW6432,
    env["ProgramFiles(x86)"],
    env.LOCALAPPDATA,
  ];
  const directories = [
    ...roots
      .filter(Boolean)
      .map((root) => path.join(root, "Google", "Chrome", "Application")),
    ...(env.PATH || "").split(";").map((dir) => dir.replace(/^"(.*)"$/, "$1")),
  ];
  for (const dir of new Set(directories)) {
    if (!/^[a-z]:[\\/]/i.test(dir)) continue;
    const file = path.join(dir, target);
    if (exists(file)) return file;
  }
  throw new Error(
    "Google Chrome was not found. Install Chrome or add its folder to PATH.",
  );
}

module.exports = { windowsExecutable };
