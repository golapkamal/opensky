// Provider catalog used by Studio. Request-level model selection stays in
// providers.js; this module only describes each provider's setup surface.
const {
  nvidiaCapabilities,
  testNvidiaConnection,
  nvidiaModels,
} = require("./nvidia");
const { defaults, validModel } = require("./providers");

const nvidia = {
  id: "nvidia",
  label: "NVIDIA NIM",
  kind: "cloud",
  endpoint: "https://integrate.api.nvidia.com/v1",
  keyEnv: "NVIDIA_API_KEY",
  keyPrefix: "nvapi-",
  keyHelpUrl: "https://build.nvidia.com/settings/api-keys",
  voice: "local-whisper",
  signup: "Create an NVIDIA API key at build.nvidia.com, then paste it here.",
  description:
    "NVIDIA NIM hosted models via the official integrate.api.nvidia.com endpoint. Prompts and screenshots go to NVIDIA and the selected model provider; voice uses local Whisper.",
  supportsModelDiscovery: true,
  supportsManualModel: true,
  supportsConnectionTest: true,
  capabilities: nvidiaCapabilities,
  discover: (key) => nvidiaModels(key),
  test: (key, model) => testNvidiaConnection(key, model),
};

// OpenAI-compatible providers share request/streaming behavior, so a minimal
// completion is a meaningful connection check for them too.
async function probeOpenAI(key, model, url, label = "Provider") {
  if (!key) throw Error("Enter your API key first.");
  if (!validModel("custom", model))
    throw Error("Choose or enter a model first.");
  const started = performance.now();
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Reply with OK." }],
        max_tokens: 4,
        stream: false,
      }),
    });
  } catch {
    throw Error(
      "Could not reach the provider. Check your network or proxy settings.",
    );
  }
  if (!response.ok) {
    if (response.status === 401) throw Error(label + " rejected this API key.");
    if (response.status === 403)
      throw Error(label + " refused this request. Check key access and model.");
    if (response.status === 404)
      throw Error(label + " could not find this model. Check the model ID.");
    if (response.status === 429)
      throw Error(label + " rate limit reached. Try again shortly.");
    if (response.status >= 500)
      throw Error(label + " is temporarily unavailable. Try again shortly.");
    throw Error(label + " returned " + response.status + ".");
  }
  try {
    const body = await response.json();
    if (
      body?.error ||
      !Array.isArray(body?.choices) ||
      body.choices.some((choice) => choice?.error) ||
      !body.choices.some(
        (choice) =>
          typeof choice?.message?.content === "string" &&
          choice.message.content.trim(),
      )
    )
      throw Error("empty");
  } catch {
    throw Error(label + " returned no completion for this model.");
  }
  return {
    ok: true,
    latencyMs: Math.round(performance.now() - started),
    model,
  };
}

const entries = [
  nvidia,
  {
    id: "openai",
    provider: "api",
    label: "OpenAI API",
    kind: "cloud",
    endpoint: "https://api.openai.com/v1",
    keyEnv: "OPENAI_API_KEY",
    keyPrefix: "sk-",
    keyHelpUrl: "https://platform.openai.com/api-keys",
    voice: "realtime",
    description:
      "OpenAI Realtime voice and screen requests; audio and screenshots stream to OpenAI while listening.",
    supportsModelDiscovery: false,
    supportsManualModel: true,
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    kind: "cloud",
    endpoint: "https://api.deepseek.com/v1",
    keyEnv: "DEEPSEEK_API_KEY",
    keyPrefix: "sk-",
    keyHelpUrl: "https://platform.deepseek.com/api_keys",
    voice: "local-whisper",
    description:
      "DeepSeek chat models with local Whisper voice. Prompts and screenshots go to DeepSeek.",
    supportsModelDiscovery: true,
    supportsManualModel: true,
    discover: (key) =>
      probeModels("deepseek", "https://api.deepseek.com/v1/models", key),
    test: (key, model) =>
      probeOpenAI(
        key,
        model,
        "https://api.deepseek.com/v1/chat/completions",
        "DeepSeek",
      ),
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    kind: "cloud",
    endpoint: "https://openrouter.ai/api/v1",
    keyEnv: "OPENROUTER_API_KEY",
    keyPrefix: "sk-or-",
    keyHelpUrl: "https://openrouter.ai/settings/keys",
    voice: "realtime",
    description:
      "OpenRouter models and optional Gemini Live through OpenRouter.",
    supportsModelDiscovery: true,
    supportsManualModel: true,
    test: (key, model) =>
      probeOpenAI(
        key,
        model,
        "https://openrouter.ai/api/v1/chat/completions",
        "OpenRouter",
      ),
  },
  {
    id: "vercel",
    label: "Vercel AI Gateway",
    kind: "cloud",
    endpoint: "https://ai-gateway.vercel.sh/v1",
    keyEnv: "AI_GATEWAY_API_KEY",
    keyPrefix: "vck",
    keyHelpUrl:
      "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys&title=AI+Gateway+API+Keys",
    voice: "local-whisper",
    description: "Vercel AI Gateway models with local Whisper voice.",
    supportsModelDiscovery: true,
    supportsManualModel: true,
    test: (key, model) =>
      probeOpenAI(
        key,
        model,
        "https://ai-gateway.vercel.sh/v1/chat/completions",
        "Vercel AI Gateway",
      ),
  },
  {
    id: "trustedrouter",
    label: "TrustedRouter",
    kind: "cloud",
    endpoint: "",
    keyEnv: "TRUSTEDROUTER_API_KEY",
    keyPrefix: "sk-tr-v1-",
    keyHelpUrl: "https://trustedrouter.com/console/api-keys",
    voice: "local-whisper",
    description: "TrustedRouter catalog with local Whisper voice.",
    supportsModelDiscovery: true,
    supportsManualModel: true,
  },
  {
    id: "custom",
    label: "OpenAI-compatible API",
    kind: "local-or-custom",
    endpoint: "User-defined base URL",
    keyEnv: "OPENSKY_CUSTOM_API_KEY",
    keyPrefix: "",
    voice: "local-whisper",
    description:
      "Any OpenAI-compatible server. Opensky adds /chat/completions to the base URL you enter.",
    supportsModelDiscovery: false,
    supportsManualModel: true,
    test: (key, model, baseUrl) => {
      if (!baseUrl) throw Error("Enter the API base URL first.");
      const url = String(baseUrl).replace(/\/+$/, "") + "/chat/completions";
      if (!/^https?:\/\//i.test(url))
        throw Error("Use an http or https base URL.");
      return probeOpenAI(key, model, url, "Custom gateway");
    },
  },
  {
    id: "ollama",
    label: "Ollama",
    kind: "local",
    endpoint: "http://127.0.0.1:11434",
    keyEnv: "",
    keyPrefix: "",
    voice: "local-whisper",
    description:
      "Local Ollama models. Prompts and screenshots stay on this computer by default.",
    supportsModelDiscovery: true,
    supportsManualModel: true,
  },
  {
    id: "chatgpt",
    label: "ChatGPT subscription",
    kind: "oauth",
    endpoint: "https://chatgpt.com/backend-api",
    keyEnv: "",
    keyPrefix: "",
    voice: "codex",
    description:
      "Uses your Codex sign-in and ChatGPT plan. Selected screenshots go to ChatGPT when you ask.",
    supportsModelDiscovery: true,
    supportsManualModel: false,
  },
];

async function probeModels(provider, url, key) {
  let response;
  try {
    response = await fetch(url, {
      headers: key ? { Authorization: "Bearer " + key } : {},
      signal: AbortSignal.timeout(8000),
      redirect: "error",
    });
  } catch {
    throw Error("Model list unavailable. Check your network.");
  }
  if (!response.ok) throw Error("Model list unavailable.");
  let data;
  try {
    data = await response.json();
  } catch {
    throw Error("Model list unavailable.");
  }
  const list = Array.isArray(data?.data)
    ? data.data
    : Array.isArray(data)
      ? data
      : [];
  return [
    ...new Set(
      list
        .map((m) => m?.id || m?.name)
        .filter((id) => validModel(provider, id)),
    ),
  ]
    .sort()
    .slice(0, 500)
    .map((id) => ({ id }));
}

function listProviders() {
  return entries.map(({ discover, test, capabilities, ...entry }) => ({
    ...entry,
    requestProvider: entry.provider || entry.id,
  }));
}

function providerEntry(id) {
  const entry = entries.find((e) => e.id === id || e.provider === id);
  if (!entry) throw Error("Unknown provider.");
  return entry;
}

function capabilitiesFor(id, model) {
  const entry = providerEntry(id);
  if (entry.capabilities) return entry.capabilities(model);
  return {
    source: "catalog",
    vision: true,
    tools: true,
    streaming: true,
    voice: entry.voice !== "none" ? entry.voice : null,
  };
}

async function discoverFor(id, { key, baseUrl } = {}) {
  const entry = providerEntry(id);
  if (!entry.discover) return [];
  return entry.discover(key, baseUrl);
}

async function testFor(id, { key, model, baseUrl } = {}) {
  const entry = providerEntry(id);
  if (!entry.test)
    throw Error("Connection tests are not available for this provider yet.");
  return entry.test(key, model, baseUrl);
}

module.exports = {
  listProviders,
  providerEntry,
  capabilitiesFor,
  discoverFor,
  testFor,
  probeModels,
  defaults,
};
