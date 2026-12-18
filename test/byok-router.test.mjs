import { test } from "node:test";
import assert from "node:assert/strict";
import { ByokError, PROVIDERS, providerForKey, providerForBaseUrl, checkRouterUrl, RateLimiter, OpenAICompatRouter, sessionKeyStore } from "../byok-router.js";

const SITE = "https://my-agent-site.example";
const PEER = "https://my-peer-site.example";
const PUBLIC = { remote: true, blockedOrigins: [SITE, PEER] };
const KEY = "test-key-not-real";

const json = (body, init = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });
function sse(events, { crlf = false } = {}) {
  const sep = crlf ? "\r\n\r\n" : "\n\n";
  const text = events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}`).join(sep) + sep;
  // Split into small pieces so a JSON object arrives across several reads.
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream({
    start(c) {
      for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
      c.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}
function recorder(respond) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return respond(url, init);
  };
  return { calls, fetchImpl };
}

test("router URL policy: loopback only unless the site allows remote endpoints", () => {
  assert.equal(checkRouterUrl("http://127.0.0.1:11434/v1/"), "http://127.0.0.1:11434/v1");
  assert.equal(checkRouterUrl("http://localhost:8080/v1"), "http://localhost:8080/v1");
  assert.throws(() => checkRouterUrl("https://api.openai.com/v1"), (e) => e instanceof ByokError && e.code === "setup" && /not allowed/.test(e.message));
  assert.equal(checkRouterUrl("https://api.openai.com/v1/", PUBLIC), "https://api.openai.com/v1");
  assert.equal(checkRouterUrl(" https://router.example.org/openai/v1 ", PUBLIC), "https://router.example.org/openai/v1");
  assert.equal(checkRouterUrl("http://127.0.0.1:11434/v1", PUBLIC), "http://127.0.0.1:11434/v1");
});

test("router URL policy: refuses plain http, credentials, queries, other schemes and garbage", () => {
  assert.throws(() => checkRouterUrl("http://models.example.com/v1", PUBLIC), /Use https/);
  assert.throws(() => checkRouterUrl("https://user:pw@models.example.com/v1", PUBLIC), /user name or password/);
  assert.throws(() => checkRouterUrl("https://models.example.com/v1?key=abc", PUBLIC), /without \? or #/);
  assert.throws(() => checkRouterUrl("https://models.example.com/v1#x", PUBLIC), /without \? or #/);
  assert.throws(() => checkRouterUrl("ftp://models.example.com/v1", PUBLIC), /http\(s\)/);
  assert.throws(() => checkRouterUrl("not a url", PUBLIC), /not a valid URL/);
});

test("your own site and your peers are never accepted as a model endpoint", () => {
  assert.throws(() => checkRouterUrl(`${SITE}/v1`, PUBLIC), /never to these sites/);
  assert.throws(() => checkRouterUrl(`${PEER}/agents`, PUBLIC), /never to these sites/);
  const sent = [];
  assert.throws(() => new OpenAICompatRouter({ baseUrl: `${SITE}/v1`, model: "m", apiKey: KEY, policy: PUBLIC, fetchImpl: async (u) => sent.push(u) }), ByokError);
  assert.equal(sent.length, 0);
});

test("a pasted key selects its provider by prefix, longest prefix first", () => {
  const id = (k) => providerForKey(k)?.id ?? null;
  // The prefixes the organizer's Stage 1 checker uses for its stand-in keys.
  assert.equal(id("otk_x"), "otari");
  assert.equal(id("otk_v1_eu_x"), "otari_eu");
  assert.equal(id("sk-proj-x"), "openai");
  assert.equal(id("sk-svcacct-x"), "openai");
  assert.equal(id("sk-or-v1-x"), "openrouter");
  assert.equal(id("AIzax"), "gemini");
  assert.equal(id("AQ.x"), "gemini");
  assert.equal(id("sk-ant-x"), "anthropic");
  assert.equal(id("hf_x"), "huggingface");
  assert.equal(id("gsk_x"), "groq");
  assert.equal(id("  sk-ant-x  "), "anthropic");
  assert.equal(id("something-else"), null);
  assert.equal(id(""), null);
});

test("every preset passes the public policy and is found by its base URL", () => {
  assert.equal(new Set(PROVIDERS.map((p) => p.id)).size, PROVIDERS.length);
  for (const p of PROVIDERS) {
    assert.equal(checkRouterUrl(p.baseUrl, PUBLIC), p.baseUrl, p.id);
    assert.equal(providerForBaseUrl(`${p.baseUrl}/`)?.id, p.id);
    assert.ok(new URL(p.baseUrl).protocol === "https:", p.id);
  }
  assert.ok(Object.isFrozen(PROVIDERS) && Object.isFrozen(PROVIDERS[0]));
});

test("the key goes only to <base URL>/chat/completions, in the Authorization header, never in the body", async () => {
  const { calls, fetchImpl } = recorder(() => json({ id: "r1", model: "m", choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
  const r = new OpenAICompatRouter({ baseUrl: "https://models.example.org/v1/", model: "m", apiKey: KEY, requiresKey: true, stream: false, policy: PUBLIC, fetchImpl });
  const out = await r.complete({ messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }] });
  assert.equal(out.content, "ok");
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url, "https://models.example.org/v1/chat/completions");
  assert.equal(init.method, "POST");
  assert.equal(init.headers.authorization, `Bearer ${KEY}`);
  assert.ok(!init.body.includes(KEY), "the key is never in the prompt or body");
  assert.equal(init.credentials, "omit");
  assert.equal(init.redirect, "error");
  assert.equal(init.referrerPolicy, "no-referrer");
  assert.ok(!JSON.stringify(r.describe()).includes(KEY), "describe() is safe to log");
});

test("Anthropic's endpoint gets the browser-access header; other providers do not", async () => {
  const { calls, fetchImpl } = recorder(() => json({ choices: [{ message: { content: "ok" } }] }));
  for (const baseUrl of ["https://api.anthropic.com/v1", "https://api.openai.com/v1"]) {
    await new OpenAICompatRouter({ baseUrl, model: "m", apiKey: KEY, stream: false, policy: PUBLIC, fetchImpl }).complete({ messages: [{ role: "user", content: "hi" }] });
  }
  assert.equal(calls[0].init.headers["anthropic-dangerous-direct-browser-access"], "true");
  assert.equal(calls[1].init.headers["anthropic-dangerous-direct-browser-access"], undefined);
});

test("messages and tools are sent in the OpenAI chat completions format", async () => {
  const { calls, fetchImpl } = recorder(() => json({ choices: [{ message: { content: null, tool_calls: [{ id: "c9", type: "function", function: { name: "read_report", arguments: "{\"report\":\"B\"}" } }] }, finish_reason: "tool_calls" }] }));
  const r = new OpenAICompatRouter({ baseUrl: "https://api.openai.com/v1", model: "m", apiKey: KEY, stream: false, temperature: 0, policy: PUBLIC, fetchImpl });
  const tools = [{ name: "read_report", description: "Reads a report.", parameters: { type: "object", properties: { report: { type: "string", enum: ["A", "B"] } }, required: ["report"] } }];
  const out = await r.complete({
    tools,
    messages: [
      { role: "user", content: "{\"request\":\"compare\"}" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", name: "read_report", arguments: "{\"report\":\"A\"}" }] },
      { role: "tool", tool_call_id: "c1", content: "{\"ok\":true}" },
    ],
  });
  const body = calls[0].body;
  assert.equal(body.model, "m");
  assert.equal(body.temperature, 0);
  assert.equal(body.stream, false);
  assert.equal(body.tool_choice, "auto");
  assert.deepEqual(body.tools, [{ type: "function", function: tools[0] }]);
  assert.deepEqual(body.messages[1], { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read_report", arguments: "{\"report\":\"A\"}" } }] });
  assert.deepEqual(body.messages[2], { role: "tool", tool_call_id: "c1", content: "{\"ok\":true}" });
  assert.deepEqual(out.toolCalls, [{ id: "c9", name: "read_report", arguments: "{\"report\":\"B\"}" }]);
});

test("streamed answers: tool-call pieces are joined by index, usage and model are kept", async () => {
  const events = [
    { id: "s1", model: "m-1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_a", type: "function", function: { name: "read_", arguments: "" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "report", arguments: "{\"rep" } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "ort\":\"A\"}" } }, { index: 1, id: "call_b", function: { name: "audit_pair", arguments: "{}" } }] } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
    "[DONE]",
  ];
  for (const crlf of [false, true]) {
    const { calls, fetchImpl } = recorder(() => sse(events, { crlf }));
    const r = new OpenAICompatRouter({ baseUrl: "https://openrouter.ai/api/v1", model: "m", apiKey: KEY, policy: PUBLIC, fetchImpl });
    const out = await r.complete({ messages: [{ role: "user", content: "go" }], tools: [{ name: "read_report", parameters: { type: "object" } }] });
    assert.equal(calls[0].body.stream, true);
    assert.deepEqual(calls[0].body.stream_options, { include_usage: true });
    assert.deepEqual(out.toolCalls, [{ id: "call_a", name: "read_report", arguments: "{\"report\":\"A\"}" }, { id: "call_b", name: "audit_pair", arguments: "{}" }]);
    assert.equal(out.content, null);
    assert.equal(out.meta.model, "m-1");
    assert.equal(out.meta.finishReason, "tool_calls");
    assert.deepEqual(out.meta.usage, { prompt_tokens: 10, completion_tokens: 5 });
    assert.equal(out.meta.streamed, true);
  }
});

test("streamed text is joined in order", async () => {
  const { fetchImpl } = recorder(() => sse([{ choices: [{ delta: { content: "Report B " } }] }, { choices: [{ delta: { content: "leads by 2.4 points." } }] }, "[DONE]"]));
  const out = await new OpenAICompatRouter({ baseUrl: "https://api.groq.com/openai/v1", model: "m", apiKey: KEY, policy: PUBLIC, fetchImpl }).complete({ messages: [{ role: "user", content: "x" }] });
  assert.equal(out.content, "Report B leads by 2.4 points.");
  assert.deepEqual(out.toolCalls, []);
});

test("failures are typed: refused key, server error, unreachable, timeout, missing key or model", async () => {
  const make = (fetchImpl, extra = {}) => new OpenAICompatRouter({ baseUrl: "https://api.openai.com/v1", model: "m", apiKey: KEY, stream: false, policy: PUBLIC, fetchImpl, ...extra });
  const msg = { messages: [{ role: "user", content: "x" }] };
  await assert.rejects(make(async () => new Response("bad key", { status: 401 })).complete(msg), (e) => e.code === "setup" && /401/.test(e.message));
  await assert.rejects(make(async () => new Response("busy", { status: 503 })).complete(msg), (e) => e.code === "router_error" && /503/.test(e.message));
  await assert.rejects(make(async () => { throw new TypeError("Failed to fetch"); }).complete(msg), (e) => e.code === "router_unreachable");
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
  await assert.rejects(make(hang, { timeoutMs: 30 }).complete(msg), (e) => e.code === "timeout");
  let called = 0;
  await assert.rejects(make(async () => (called++, json({})), { apiKey: "", requiresKey: true }).complete(msg), (e) => e.code === "setup" && /needs an API key/.test(e.message));
  await assert.rejects(make(async () => (called++, json({})), { model: "" }).complete(msg), (e) => e.code === "setup" && /model/.test(e.message));
  assert.equal(called, 0, "nothing is sent without a key or a model");
});

test("the visitor can cancel a call with an AbortSignal", async () => {
  const ctrl = new AbortController();
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
  const p = new OpenAICompatRouter({ baseUrl: "https://api.openai.com/v1", model: "m", apiKey: KEY, stream: false, policy: PUBLIC, fetchImpl: hang }).complete({ messages: [{ role: "user", content: "x" }], signal: ctrl.signal });
  ctrl.abort();
  await assert.rejects(p, (e) => e.code === "timeout");
});

test("rate limiter refuses calls past the per-minute cap and spaces calls out", () => {
  let now = 1000;
  const rl = new RateLimiter({ perMinute: 3, minIntervalMs: 100 }, () => now);
  assert.equal(rl.take(), 0);
  assert.equal(rl.take(), 100);
  rl.take();
  assert.throws(() => rl.take(), (e) => e.code === "rate_limit");
  now += 61000;
  assert.equal(rl.take(), 0);
});

test("sessionKeyStore keeps the choice in the storage it is given, and clears it", () => {
  const data = new Map();
  const storage = { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), removeItem: (k) => data.delete(k) };
  const store = sessionKeyStore("byok.test", storage);
  assert.equal(store.load(), null);
  assert.equal(store.save({ url: "https://api.openai.com/v1", model: "m", key: KEY }), true);
  assert.deepEqual(store.load(), { url: "https://api.openai.com/v1", model: "m", key: KEY });
  assert.deepEqual([...data.keys()], ["byok.test"]);
  store.clear();
  assert.equal(store.load(), null);
  data.set("byok.test", "{not json");
  assert.equal(store.load(), null);
  // No storage at all (for example, in Node): every call is a no-op.
  const none = sessionKeyStore("x", undefined);
  assert.equal(none.load(), null);
  none.clear();
});
