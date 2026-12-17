// Chat Completions with tool calling, one request per model turn. The key
// stays in this object: errors carry only the status or network cause.
const { normalizeBaseUrl, chatCompletionsPath } = require("../gateway-url");

const providers = {
  deepseek: {
    env: "DEEPSEEK_API_KEY",
    label: "DeepSeek",
    endpoint: () => "https://api.deepseek.com/chat/completions",
    // Thinking would need reasoning_content round-trips on every turn.
    body: { thinking: { type: "disabled" } },
  },
  custom: {
    env: "OPENSKY_CUSTOM_BASE_URL",
    key: "OPENSKY_CUSTOM_API_KEY",
    label: "Custom gateway",
    endpoint: (env) => {
      const root = normalizeBaseUrl(env.OPENSKY_CUSTOM_BASE_URL);
      return root + chatCompletionsPath(root);
    },
  },
};

function failure(label, error) {
  if (error?.name === "AbortError") return error;
  if (error?.name === "TimeoutError") return Error(`${label} timed out.`);
  const cause = error?.cause?.code;
  return Error(`${label} request failed${cause ? ` (${cause})` : ""}.`);
}

// Only a reply the model finished may reach the session. A cut-off, filtered
// or refused reply can still hold a tool call that parses.
const finished = new Set(["stop", "tool_calls"]);
function complete(label, body) {
  const choice = body?.choices?.[0];
  const message = choice?.message;
  if (body?.error || !message) throw Error(`${label} sent no usable reply.`);
  if (!finished.has(choice.finish_reason))
    throw Error(
      `${label} did not finish its reply (${String(choice.finish_reason ?? "no reason")}). Nothing was done.`,
    );
  if (message.refusal) throw Error(`${label} refused. Nothing was done.`);
  return message;
}

function createModel({
  provider,
  key,
  model,
  env = {},
  request = fetch,
  timeout = 60000,
}) {
  const entry = providers[provider];
  const endpoint = entry.endpoint(env);
  return {
    label: entry.label,
    model,
    async chat(messages, tools, signal) {
      let response;
      try {
        response = await request(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(key && { authorization: "Bearer " + key }),
          },
          body: JSON.stringify({
            model,
            messages,
            tools: tools.map((t) => ({ type: "function", function: t })),
            max_tokens: 2000,
            ...entry.body,
          }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
          redirect: "error",
        });
      } catch (e) {
        throw failure(entry.label, e);
      }
      if (!response.ok)
        throw Error(`${entry.label} answered HTTP ${response.status}.`);
      return complete(entry.label, await response.json().catch(() => null));
    },
  };
}

module.exports = { createModel, providers };
