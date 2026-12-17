const maxLength = 50_000;

function copyReply(text, writeText) {
  if (typeof text !== "string" || !text.trim()) throw Error("Nothing to copy.");
  if (text.length > maxLength) throw Error("Response is too long to copy.");
  if (typeof writeText !== "function") throw Error("Clipboard is unavailable.");
  writeText(text);
  return true;
}

module.exports = { copyReply };
