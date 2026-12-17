const ChatCompletions = require("./chat-completions");
const { ready, transcribe } = require("./local-services");
const { normalizeBaseUrl, chatCompletionsPath } = require("./gateway-url");
const { disabledFor } = require("./thinking");
const { validModel, hasCapability } = require("./providers");

const base = "https://ai-gateway.vercel.sh/v1";
async function gatewayModels(request = fetch) {
  const response = await request(base + "/models", {
    signal: AbortSignal.timeout(8000),
    redirect: "error",
  });
  if (!response.ok) throw Error("Vercel AI Gateway model list unavailable.");
  const { data } = await response.json();
  return data
    .filter(
      (m) =>
        validModel("vercel", m?.id) &&
        m.type === "language" &&
        hasCapability(m.modalities?.input, "image") &&
        hasCapability(m.modalities?.output, "text") &&
        (m.supported_parameters == null
          ? hasCapability(m.tags, "tool-use")
          : hasCapability(m.supported_parameters, "tools")) &&
        !/(?:-|:|\/)batch$/.test(m.id),
    )
    .map(({ id }) => ({ id }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

class WhisperGateway extends ChatCompletions {
  static rate = 16000;

  constructor(...args) {
    super(...args);
    this.speech.useLocalTranscription(
      (audio, signal) =>
        transcribe(audio, this.request, signal, this.language, this.tr),
      this.partial && ((text) => this.partial(text)),
    );
  }
  voiceReady() {
    return ready("whisper", this.request);
  }
}
class Vercel extends WhisperGateway {
  static stream = true;
  static label = "Vercel AI Gateway";
  static endpoint = base + "/chat/completions";
}

class CustomGateway extends WhisperGateway {
  static label = "Custom gateway";

  constructor(key, options, request) {
    super(key, options, request);
    const root = normalizeBaseUrl(options.baseUrl);
    this.endpoint = root + chatCompletionsPath(root);
    // Look the flag up with the same normalized root that built the endpoint.
    // An edited or different root has no entry, so nothing is injected until
    // its own user turns the option on. A bare boolean is still honored for
    // callers that have not moved to the per-root map yet.
    this.disableThinking = options.disableThinkingRoots
      ? disabledFor(options.disableThinkingRoots, root)
      : !!options.disableThinking;
  }
  options() {
    return this.disableThinking
      ? { chat_template_kwargs: { enable_thinking: false } }
      : {};
  }
}

module.exports = { Vercel, CustomGateway, WhisperGateway, gatewayModels };
