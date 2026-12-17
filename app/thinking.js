const { normalizeBaseUrl } = require("./gateway-url");

// Thinking is remembered per API root, never globally. A new or edited root
// starts with the option off, so a server that does not understand
// chat_template_kwargs never sees it before its own user chooses it.
const MAP = "disableThinkingRoots";
const LEGACY = "disableThinking";

function normalizedRoot(value) {
  try {
    return normalizeBaseUrl(value);
  } catch {
    return "";
  }
}
function mapOf(config) {
  const value = config?.[MAP];
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : null;
}
// `value` is the base URL currently in use; it defaults to the saved custom
// root. The old single boolean only ever applied to the root saved with it,
// which migrate() folds into this map at startup.
function disabled(config, value) {
  const root = normalizedRoot(value ?? config?.customBaseUrl);
  if (!root) return false;
  const map = mapOf(config);
  if (map) return map[root] === true;
  return config?.[LEGACY] === true;
}
// Used by the gateway itself: the very root that builds the endpoint also
// decides whether to send chat_template_kwargs, so the two cannot disagree.
function disabledFor(map, root) {
  return !!(map && typeof map === "object" && root && map[root] === true);
}
function setDisabled(config, value, on) {
  const root = normalizedRoot(value ?? config?.customBaseUrl);
  if (!root) throw Error("Connect to a custom API before changing this.");
  const map = { ...(mapOf(config) || {}) };
  if (on) map[root] = true;
  else delete map[root];
  const next = { ...config, [MAP]: map };
  delete next[LEGACY];
  return next;
}
function migrate(config) {
  if (!config || !Object.hasOwn(config, LEGACY)) return config;
  const next = { ...config };
  const legacy = next[LEGACY];
  delete next[LEGACY];
  if (legacy === true && !mapOf(next)) {
    const root = normalizedRoot(next.customBaseUrl);
    if (root) next[MAP] = { [root]: true };
  }
  return next;
}
module.exports = {
  MAP,
  LEGACY,
  normalizedRoot,
  disabled,
  disabledFor,
  setDisabled,
  migrate,
};
