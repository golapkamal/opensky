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
      const message = (await response.json())?.choices?.[0]?.message;
      if (!message) throw Error(`${entry.label} sent no message.`);
      return message;
    },
  };
}

module.exports = { createModel, providers };
