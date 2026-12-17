// A native activation may have reached the app even when its result could not
// be confirmed. Keep this separate from cancellation/retry messages so clients
// never replace the warning with an empty successful response.
const UNCERTAIN_PRESS =
  "Paused · Couldn’t confirm the button press. It may already have worked. Check the result before trying again. No second press was sent.";
const UNCERTAIN_PRESS_PATTERN =
  /^Paused · Couldn[’']t confirm (?:this button|the button press)\./i;

function pauseWarning(message, tr) {
  if (!UNCERTAIN_PRESS_PATTERN.test(String(message || ""))) return "";
  const translated = typeof tr === "function" ? tr(UNCERTAIN_PRESS) : "";
  return typeof translated === "string" && translated
    ? translated
    : UNCERTAIN_PRESS;
}

module.exports = { UNCERTAIN_PRESS, pauseWarning };
