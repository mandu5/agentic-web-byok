// agentic-web-byok: a bring-your-own-key model router for browser agent runtimes.
//
// One dependency-free ES module. A visitor picks a provider (or types any
// OpenAI-compatible base URL) and pastes a key; the browser sends the key and
// the prompt only to `<base URL>/chat/completions`. Nothing goes through the
// site's own server.
//
// MIT License. Extracted from Benchmark Lens (https://benchmark-lens-app.vercel.app).

/** A typed failure. `code` is one of: setup, timeout, router_unreachable, router_error, rate_limit. */
export class ByokError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ByokError";
    this.code = code;
  }
}

/**
 * Known OpenAI-compatible endpoints. Base URLs, key prefixes and default
 * models follow the Open Agentic Web reference runtime, so a pasted key lands
 * on its own provider. Default models are suggestions; visitors can change them.
 */
export const PROVIDERS = Object.freeze([
  { id: "otari", name: "Otari", baseUrl: "https://api.otari.ai/api/v1", model: "alibaba/qwen3.8-flash", keyPrefixes: ["otk_"] },
  { id: "otari_eu", name: "Otari EU", baseUrl: "https://eu.api.otari.ai/api/v1", model: "alibaba/qwen3.8-flash", keyPrefixes: ["otk_v1_eu_"] },
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-5.5", keyPrefixes: ["sk-proj-", "sk-svcacct-"] },
  { id: "anthropic", name: "Anthropic", baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-4-6", keyPrefixes: ["sk-ant-"] },
  { id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", model: "google/gemma-4-31b-it:free", keyPrefixes: ["sk-or-"] },
  { id: "gemini", name: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", model: "models/gemini-3.8-flash", keyPrefixes: ["AIza", "AQ."] },
  { id: "groq", name: "Groq", baseUrl: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b", keyPrefixes: ["gsk_"] },
  { id: "huggingface", name: "Hugging Face", baseUrl: "https://router.huggingface.co/v1", model: "", keyPrefixes: ["hf_"] },
].map((p) => Object.freeze({ ...p, keyPrefixes: Object.freeze([...p.keyPrefixes]) })));

/** The provider whose longest key prefix matches, so an Otari EU key finds Otari EU. */
export function providerForKey(key) {
  const k = String(key || "").trim();
  let best = null;
  let len = 0;
  for (const p of PROVIDERS) for (const pre of p.keyPrefixes) if (k.startsWith(pre) && pre.length > len) [best, len] = [p, pre.length];
  return best;
}

/** The preset whose base URL is exactly this one (a trailing slash is ignored), if any. */
export function providerForBaseUrl(base) {
  const b = String(base || "").trim().replace(/\/+$/, "");
  return PROVIDERS.find((p) => p.baseUrl === b) || null;
}

/** 127.0.0.1, localhost or [::1]: the visitor's own computer. */
export function isLoopbackHost(host) {
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

/**
 * Checks a router base URL against the site's policy and returns it without a
 * trailing slash. Throws ByokError("setup") when it is refused.
 *   policy.remote          true: any https host is allowed; false (default): loopback only.
 *   policy.blockedOrigins  origins that must never receive the visitor's key, such as
 *                          your own site and your peer sites.
 * Plain http is accepted only for loopback. A user name, password, query or
 * fragment is refused, since the key and the prompt would travel with them.
 */
export function checkRouterUrl(base, policy = {}) {
  const remote = policy.remote === true;
  const blocked = new Set(policy.blockedOrigins || []);
  let u;
  try {
    u = new URL(String(base || "").trim());
  } catch {
    throw new ByokError("setup", `Router base URL "${base}" is not a valid URL.`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ByokError("setup", "Router must be http(s).");
  if (u.username || u.password) throw new ByokError("setup", "Remove the user name or password from the router URL. Put the key in the API key field.");
  if (u.search || u.hash) throw new ByokError("setup", "Enter the router's base URL without ? or #, for example https://api.openai.com/v1.");
  const loopback = isLoopbackHost(u.hostname);
  if (!remote && !loopback) {
    throw new ByokError("setup", `Only a router on your own computer (127.0.0.1 or localhost) is accepted here. "${u.host}" is not allowed.`);
  }
  if (u.protocol === "http:" && !loopback) throw new ByokError("setup", `Use https for "${u.host}". Plain http is accepted only for a router on your own computer.`);
  if (blocked.has(u.origin)) {
    throw new ByokError("setup", `${u.origin} is this site or one of its peer sites, not a model provider. Your key is sent only to the provider or router you choose, never to these sites.`);
  }
  return u.toString().replace(/\/+$/, "");
}

/** Sliding one-minute window. Protects the visitor's account from a runaway loop. */
export class RateLimiter {
  constructor({ perMinute = 20, minIntervalMs = 150 } = {}, now = () => Date.now()) {
    this.perMinute = perMinute;
    this.minIntervalMs = minIntervalMs;
    this.now = now;
    this.calls = [];
  }
  /** Returns how long to wait before the call (ms), or throws ByokError("rate_limit"). */
  take() {
    const t = this.now();
    this.calls = this.calls.filter((c) => t - c < 60000);
    if (this.calls.length >= this.perMinute) throw new ByokError("rate_limit", `Model call rate limit: at most ${this.perMinute} calls per minute. Wait and run again.`);
    const last = this.calls[this.calls.length - 1];
    const wait = last != null ? Math.max(0, this.minIntervalMs - (t - last)) : 0;
    this.calls.push(t + wait);
    return wait;
  }
}

/**
 * Any OpenAI-compatible /chat/completions endpoint, called from the browser.
 *
 * Messages use a small neutral shape, converted to the OpenAI wire format:
 *   { role: "system" | "user", content }
 *   { role: "assistant", content, tool_calls: [{ id, name, arguments }] }   (arguments is a JSON string)
 *   { role: "tool", tool_call_id, content }
 * Tools: [{ name, description, parameters }] (parameters is a JSON Schema object).
 * complete() returns { content, toolCalls: [{ id, name, arguments }], meta }.
 */
export class OpenAICompatRouter {
  constructor({ baseUrl, model, apiKey = "", requiresKey = false, stream = true, perMinute = 20, timeoutMs = 60000, temperature = null, policy, fetchImpl }) {
    this.baseUrl = checkRouterUrl(baseUrl, policy);
    this.endpoint = `${this.baseUrl}/chat/completions`;
    this.model = model;
    this.apiKey = apiKey;
    this.requiresKey = requiresKey;
    this.stream = stream;
    this.timeoutMs = timeoutMs;
    this.temperature = temperature;
    this.limiter = new RateLimiter({ perMinute });
    this.fetch = fetchImpl || ((...a) => fetch(...a));
  }

  /** Safe to show and log: never contains the key. */
  describe() {
    return { kind: "model", model: this.model, baseUrl: this.baseUrl, host: new URL(this.baseUrl).host, credential: this.apiKey ? "present (kept in this browser)" : "none" };
  }

  async complete({ messages, tools = [], signal } = {}) {
    if (this.requiresKey && !this.apiKey) throw new ByokError("setup", "This router needs an API key.");
    if (!this.model) throw new ByokError("setup", "Choose a model name that this endpoint offers.");
    const wait = this.limiter.take();
    if (wait) await new Promise((r) => setTimeout(r, wait));
    const body = { model: this.model, messages: toWireMessages(messages || []), stream: this.stream };
    if (this.stream) body.stream_options = { include_usage: true };
    if (this.temperature != null) body.temperature = this.temperature;
    if (tools.length) {
      body.tools = tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
      body.tool_choice = "auto";
    }
    const headers = { "content-type": "application/json", accept: this.stream ? "text/event-stream" : "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    // Anthropic answers browser requests only when they say so.
    if (new URL(this.baseUrl).hostname === "api.anthropic.com") headers["anthropic-dangerous-direct-browser-access"] = "true";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    signal?.addEventListener("abort", () => ctrl.abort(), { once: true });
    const t0 = Date.now();
    let res;
    try {
      // The key goes to this one address only: no cookies, no referrer, and a
      // redirect is an error, so the key never follows a redirect elsewhere.
      res = await this.fetch(this.endpoint, { method: "POST", headers, body: JSON.stringify(body), signal: ctrl.signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store" });
    } catch {
      clearTimeout(timer);
      if (ctrl.signal.aborted) throw new ByokError("timeout", `The model router did not answer within ${this.timeoutMs} ms.`);
      throw new ByokError("router_unreachable", `Could not reach the model router at ${this.baseUrl} (offline, blocked by CORS, or not running).`);
    }
    try {
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new ByokError(res.status === 401 || res.status === 403 ? "setup" : "router_error", `Router answered HTTP ${res.status}${text ? ": " + text.slice(0, 160) : ""}.`);
      }
      const type = res.headers.get("content-type") || "";
      if (type.includes("text/event-stream")) {
        const out = await readStream(res);
        out.meta = { ...out.meta, latencyMs: Date.now() - t0, requestedModel: this.model, streamed: true };
        return out;
      }
      const json = await res.json();
      const msg = json.choices?.[0]?.message || {};
      return {
        content: msg.content ?? null,
        toolCalls: (msg.tool_calls || []).map((c, i) => ({ id: c.id || `call_${i}`, name: c.function?.name, arguments: c.function?.arguments || "{}" })),
        meta: { latencyMs: Date.now() - t0, requestedModel: this.model, model: json.model || null, id: json.id || null, usage: json.usage || null, finishReason: json.choices?.[0]?.finish_reason || null, streamed: false },
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

function toWireMessages(messages) {
  return messages.map((m) => {
    if (m.role === "assistant" && m.tool_calls) {
      return { role: "assistant", content: m.content ?? null, tool_calls: m.tool_calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.arguments } })) };
    }
    if (m.role === "tool") return { role: "tool", tool_call_id: m.tool_call_id, content: m.content };
    return { role: m.role, content: m.content };
  });
}

/** Reads an OpenAI-style server-sent event stream, joining tool-call pieces by index. */
async function readStream(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let content = "";
  const calls = [];
  const meta = { model: null, id: null, usage: null, finishReason: null, chunks: 0 };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const event = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of event.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let chunk;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        meta.chunks++;
        if (chunk.model) meta.model = chunk.model;
        if (chunk.id) meta.id = chunk.id;
        if (chunk.usage) meta.usage = chunk.usage;
        if (chunk.choices?.[0]?.finish_reason) meta.finishReason = chunk.choices[0].finish_reason;
        const d = chunk.choices?.[0]?.delta || {};
        if (d.content) content += d.content;
        for (const tc of d.tool_calls || []) {
          const i = tc.index ?? 0;
          calls[i] ||= { id: "", name: "", arguments: "" };
          if (tc.id) calls[i].id = tc.id;
          if (tc.function?.name) calls[i].name += tc.function.name;
          if (tc.function?.arguments) calls[i].arguments += tc.function.arguments;
        }
      }
    }
  }
  return { meta, content: content || null, toolCalls: calls.filter(Boolean).map((c, i) => ({ id: c.id || `call_${i}`, name: c.name, arguments: c.arguments || "{}" })) };
}

/**
 * Keeps the visitor's router choice, key included, for this tab only: it
 * survives a reload and is gone when the tab closes. Pass another Storage-like
 * object to test it. It never touches localStorage, cookies or URLs.
 */
export function sessionKeyStore(name = "byok.router", storage = globalThis.sessionStorage) {
  return {
    load() {
      try {
        const v = storage?.getItem(name);
        return v ? JSON.parse(v) : null;
      } catch {
        return null;
      }
    },
    save(cfg) {
      try {
        storage?.setItem(name, JSON.stringify(cfg));
        return true;
      } catch {
        return false;
      }
    },
    clear() {
      try {
        storage?.removeItem(name);
      } catch {
        /* nothing stored */
      }
    },
  };
}
