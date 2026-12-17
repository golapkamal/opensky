const { WhisperGateway } = require("./vercel");
const { validModel } = require("./providers");

const base = "https://amr-link.open-design.ai/v1";

async function openDesignModels(key, request = fetch) {
  if (!key) return [];
  const response = await request(base + "/models", {
    headers: { Authorization: "Bearer " + key },
    signal: AbortSignal.timeout(8000),
    redirect: "error",
  });
  if (!response.ok) throw Error("OpenDesign Go model list unavailable.");
  const { data } = await response.json();
  if (!Array.isArray(data))
    throw Error("OpenDesign Go model list unavailable.");
  const ids = new Set(
    data.filter((m) => validModel("opendesign", m?.id)).map(({ id }) => id),
  );
  return [...ids].sort((a, b) => a.localeCompare(b)).map((id) => ({ id }));
}

class OpenDesign extends WhisperGateway {
  static stream = true;
  static label = "OpenDesign Go";
  static endpoint = base + "/chat/completions";
  static headers = { "X-Title": "Opensky" };
}

module.exports = { OpenDesign, openDesignModels };
