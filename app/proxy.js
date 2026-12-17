// Hosted WebSocket connections run in the main process with the `ws` package,
// which ignores the operating system's proxy. Resolve the proxy Chromium would
// use and tunnel through it. Only HTTP(S) proxies are supported.
const { HttpsProxyAgent } = require("https-proxy-agent");

let resolver = null;

function setResolver(fn) {
  resolver = fn;
}

// Pick the first usable entry from a Chromium proxy list such as
// "PROXY 127.0.0.1:7890; DIRECT". Returns a proxy URL, or null to go direct.
function parse(list) {
  for (const entry of String(list || "").split(";")) {
    const [kind, host] = entry.trim().split(/\s+/);
    if (/^direct$/i.test(kind)) return null;
    if (/^(proxy|http)$/i.test(kind) && host) return "http://" + host;
    if (/^https$/i.test(kind) && host) return "https://" + host;
  }
  return null;
}

function environment(url, env) {
  const { hostname } = new URL(url);
  const skip = (env.NO_PROXY || env.no_proxy || "")
    .split(",")
    .map((s) => s.trim().replace(/^\*?\./, ""))
    .filter(Boolean);
  if (
    skip.includes("*") ||
    skip.some((s) => hostname === s || hostname.endsWith("." + s))
  )
    return null;
  const value =
    env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy;
  return /^https?:\/\//i.test(value || "") ? value : null;
}

const hosts = [
  "https://generativelanguage.googleapis.com",
  "https://openrouter.ai",
  "https://api.openai.com",
];
const cache = new Map();

function resolve(url, env) {
  return resolver
    ? Promise.resolve(resolver(url)).then(parse)
    : Promise.resolve(environment(url, env));
}

// Look the proxy up ahead of time so opening a socket stays synchronous. A
// failed lookup means a direct connection and never blocks anything.
async function prime(urls = hosts, env = process.env) {
  await Promise.all(
    urls.map(async (url) => {
      let proxy = null;
      try {
        proxy = await resolve(url, env);
      } catch {}
      cache.set(new URL(url).host, proxy && new HttpsProxyAgent(proxy));
    }),
  );
}

// An agent for `ws` when the host's cached lookup found a proxy.
function agentFor(url) {
  return cache.get(new URL(url).host) || undefined;
}

module.exports = { agentFor, parse, prime, setResolver };
