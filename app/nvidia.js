// NVIDIA NIM exposes an OpenAI-compatible API at integrate.api.nvidia.com/v1.
// Streaming, vision and tool calling depend on the hosted model, so capability
// detection is reported as verified/unknown instead of being assumed for every ID.
const { WhisperGateway } = require("./vercel");
const { validModel } = require("./providers");

const base = "https://integrate.api.nvidia.com/v1";
const nonChat =
  /(?:embed|rerank|reward|parse|guard|safety|moderation|whisper|riva|cosmos|fuyu|clip\b)/i;
const visionPattern =
  /(?:vision|(?:^|[-_/])vl(?:[-_/.]|$)|llava|pixtral|internvl|qwen[\w.-]*[-_]?vl|gemma[-_ ]?3|phi[-_ ]?(?:3\.5[-_ ]?vision|4[-_ ]?multimodal)|kosmos|idefics|blip|moondream|minicpm[-_ ]?v|nemotron[\w.-]*(?:vl|vision)|llama[\w.-]*vision|deepseek[\w.-]*vl)/i;

// Estimate capabilities from the model ID. Unknown stays null so the UI can say
// "not verified" rather than promising a feature the server may not implement.
function nvidiaCapabilities(model) {
  const id = typeof model === "string" ? model : "";
  const chat = !!id && !nonChat.test(id);
  return {
    source: "heuristic",
    vision: visionPattern.test(id) ? true : null,
    tools: chat ? null : false,
    streaming: chat ? true : false,
    voice: null,
  };
}

function sortNvidiaModels(models) {
  return models
    .map((m) => m.id)
    .sort((a, b) => {
      const av = visionPattern.test(a) ? 0 : 1;
      const bv = visionPattern.test(b) ? 0 : 1;
      return av - bv || a.localeCompare(b);
    });
}

async function nvidiaModels(key, request = fetch) {
  let response;
  try {
    response = await request(base + "/models", {
      headers: key ? { Authorization: "Bearer " + key } : {},
      signal: AbortSignal.timeout(8000),
      redirect: "error",
    });
  } catch {
    throw Error("NVIDIA NIM model list unavailable. Check your network.");
  }
  if (!response.ok) throw Error("NVIDIA NIM model list unavailable.");
  let data;
  try {
    ({ data } = await response.json());
  } catch {
    throw Error("NVIDIA NIM model list unavailable.");
  }
  if (!Array.isArray(data)) throw Error("NVIDIA NIM model list unavailable.");
  const ids = [
    ...new Set(data.map((m) => m?.id).filter((id) => validModel("nvidia", id))),
  ];
  return sortNvidiaModels(ids.map((id) => ({ id })))
    .slice(0, 500)
    .map((id) => ({ id }));
}

function nvidiaStatus(status) {
  if (status === 401 || status === 403)
    return "NVIDIA NIM rejected this API key. Check the key and model access.";
  if (status === 402) return "NVIDIA NIM needs more credits.";
  if (status === 404)
    return "NVIDIA NIM could not find this model. Check the model ID.";
  if (status === 410)
    return "NVIDIA NIM refused this request (410). Check the API key and model ID.";
  if (status === 429)
    return "NVIDIA NIM rate limit reached. Try again shortly.";
  if (status >= 500)
    return "NVIDIA NIM is temporarily unavailable. Try again shortly.";
  return "NVIDIA NIM returned " + status + ". Check model availability.";
}

// The public /models catalog answers even without a valid key, so a real
// minimal completion is the only honest connection test.
async function testNvidiaConnection(key, model, request = fetch) {
  if (!key) throw Error("Enter your NVIDIA NIM API key first.");
  if (!validModel("nvidia", model))
    throw Error("Choose or enter a model first.");
  const started = performance.now();
  let response;
  try {
    response = await request(base + "/chat/completions", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "Reply with OK." }],
        max_tokens: 4,
        temperature: 0,
        stream: false,
      }),
    });
  } catch (error) {
    if (error?.name === "TimeoutError")
      throw Error("NVIDIA NIM timed out. Try again.");
    throw Error(
      "Could not reach NVIDIA NIM. Check your network or proxy settings.",
    );
  }
  if (!response.ok) throw Error(nvidiaStatus(response.status));
  let body;
  try {
    body = await response.json();
  } catch {
    throw Error("NVIDIA NIM returned an invalid response.");
  }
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
    throw Error("NVIDIA NIM returned no completion for this model.");
  return {
    ok: true,
    latencyMs: Math.round(performance.now() - started),
    model,
  };
}

class Nvidia extends WhisperGateway {
  static stream = true;
  static label = "NVIDIA NIM";
  static endpoint = base + "/chat/completions";
}

module.exports = {
  Nvidia,
  nvidiaModels,
  nvidiaCapabilities,
  testNvidiaConnection,
  nvidiaStatus,
  base,
};
