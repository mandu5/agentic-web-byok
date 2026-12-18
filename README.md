# agentic-web-byok

A bring-your-own-key model router for browser agent runtimes. A visitor picks a provider, or types any OpenAI-compatible base URL, and pastes a key. The browser sends the key and the prompt only to `<base URL>/chat/completions`. Your site never sees the key.

It is one dependency-free ES module, `byok-router.js`, with no build step. It was extracted from [Benchmark Lens](https://benchmark-lens-app.vercel.app), an Open Agentic Web Challenge entry.

## Why

The Open Agentic Web Challenge asks that visitors can enter their own key to run a site's agent network on a model, that any OpenAI-compatible endpoint works, and that the key goes straight to the provider or router, never to the site's server. The reference runtime does this for sites built with it. This module does it for sites with their own runtime, in about 300 lines you can read in one sitting.

## What it does

- Presets for Otari, Otari EU, OpenAI, Anthropic, OpenRouter, Google Gemini, Groq and Hugging Face, with the base URLs, key prefixes and default models of the challenge's reference runtime. A pasted key selects its provider by its prefix, longest prefix first.
- A URL policy. Any https endpoint when you allow it, otherwise only `127.0.0.1` and `localhost`. Plain http is refused except on loopback, and so are URLs with a user name, password, query or fragment. Your own site and your peer sites are refused as model endpoints, so the key cannot be sent to them by mistake.
- Request hygiene. The key travels only in the `Authorization` header of the one request to `/chat/completions`. The request sends no cookies and no referrer, and it treats a redirect as an error, so the key never follows a redirect elsewhere. Anthropic gets the header it requires for browser calls.
- Streaming and plain JSON answers, with tool calls joined across stream chunks.
- Typed failures (`setup`, `timeout`, `router_unreachable`, `router_error`, `rate_limit`) and a per-minute call limit that protects the visitor's account from a runaway loop.
- `sessionKeyStore()`, which keeps the visitor's choice and key in `sessionStorage` for the tab only. It never writes to `localStorage`, cookies or URLs.

## Use it

Copy `byok-router.js` into your site, or install from the repository, and import it as a module.

```js
import { OpenAICompatRouter, PROVIDERS, providerForKey, sessionKeyStore } from "./byok-router.js";

const policy = {
  remote: true,                                   // allow any https endpoint
  blockedOrigins: [location.origin, "https://your-peer-site.example"],
};
const store = sessionKeyStore();

// After the visitor presses "Use this key":
const provider = providerForKey(key) || PROVIDERS.find((p) => p.id === selectedId);
const router = new OpenAICompatRouter({
  baseUrl: typedBaseUrl || provider.baseUrl,
  model: typedModel || provider.model,
  apiKey: key,
  requiresKey: true,
  perMinute: 60,
  policy,                                         // throws ByokError("setup") if refused
});
store.save({ url: router.baseUrl, model: router.model, key });

// One planner step for an agent:
const { content, toolCalls, meta } = await router.complete({
  messages: [
    { role: "system", content: agent.instructions },
    { role: "user", content: visitorMessage },
  ],
  tools: [{ name: "website_read_report", description: "Reads a report.", parameters: { type: "object", properties: { report: { type: "string" } } } }],
});
```

Messages use a small neutral shape that the router converts to the OpenAI format: `{ role, content }`, an assistant message may carry `tool_calls: [{ id, name, arguments }]` (arguments as a JSON string), and a tool result is `{ role: "tool", tool_call_id, content }`. `complete()` returns `{ content, toolCalls, meta }`.

### The key field

Use a password field and mark it, so the challenge's Stage 1 checker (`conformance/check_site.mjs`) finds it without guessing:

```html
<select id="byok-provider"></select>
<input id="byok-url" type="url" placeholder="https://api.openai.com/v1">
<input id="byok-model" type="text">
<input id="byok-key" type="password" autocomplete="off" data-agent-check="key">
<button id="byok-use" type="button" data-agent-check="key-save">Use this key</button>
```

The checker types a stand-in key with a real provider prefix (`otk_`, `sk-proj-`, `sk-or-v1-`, `AIza`, `sk-ant-`, `hf_`, `gsk_`), so fill the base URL and model from `providerForKey()` when the key changes. Clear the field after use and show where requests will go, for example `router.describe().host`.

### Content Security Policy

The page has to reach whatever endpoint the visitor types, so `connect-src` needs `https:`, plus `http://127.0.0.1:* http://localhost:*` if you allow a model server on the visitor's computer. Keep `script-src 'self'` and no third-party scripts: a key in `sessionStorage` is readable by any script on your origin.

## Providers

CORS preflights were sent on 2026-12-18 with `curl`, with the `Origin` of a public https site, asking for `POST` with `authorization` and `content-type` (and Anthropic's browser-access header). "Real request" means a model answered a request sent from Benchmark Lens's live page by the router this module was extracted from.

| Provider | Base URL | Preflight (2026-12-18) | Real request |
| --- | --- | --- | --- |
| Otari | `https://api.otari.ai/api/v1` | allowed | not checked |
| Otari EU | `https://eu.api.otari.ai/api/v1` | not checked | not checked |
| OpenAI | `https://api.openai.com/v1` | allowed | not checked |
| Anthropic | `https://api.anthropic.com/v1` | allowed with the browser-access header | 200 from `claude-sonnet-4-6`, through the challenge's checker on 2026-12-18 |
| OpenRouter | `https://openrouter.ai/api/v1` | allowed | four agent runs with `nvidia/nemotron-3.5-super-vl:free`, 6 to 8 calls each, every call answered 200; the preset `google/gemma-4-31b-it:free` answered 429 (provider busy) three times the same day |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | allowed | not checked |
| Groq | `https://api.groq.com/openai/v1` | allowed | not checked |
| Hugging Face | `https://router.huggingface.co/v1` | allowed | not checked |

A run of an agent network on a hosted model can take 30 to 50 seconds for 7 or 8 calls. If your runtime caps a run's time, leave room for that.

## Tests

```sh
npm test          # or: node --test test/
```

15 tests, no dependencies, run on Node.js 26 (the module needs only `fetch`, streams and `AbortController`; `engines` says 20 or newer, which was not tested). They check the URL policy, prefix detection (including the checker's stand-in prefixes), that the key goes only to the typed endpoint and never into the body, the request options, the OpenAI wire format, streamed and plain answers, typed failures, cancellation, the rate limit, session storage, and that no file in this repository looks like an API key. Nine deliberate breaks of the module (the key in the body, own site accepted, plain http accepted, redirects followed, referrer or cookies sent, stream pieces not joined, wrong prefix order, missing Anthropic header) each turned the suite red.

The router this module was extracted from runs on [Benchmark Lens](https://benchmark-lens-app.vercel.app), which passes the challenge's Stage 1 conformance check, including `P1 page.runs` and `P6 page.key` (the checker's key went only to the model router). The module differs from it in packaging: its own error class, a session-storage helper, a `describe()` without the key, and tolerance for `\r\n` in streams.

## Limits

- Only the OpenAI chat completions format. Anthropic and Gemini are reached through their OpenAI-compatible endpoints, not their native APIs.
- Model names change. The presets are defaults that a visitor can edit.
- A provider's CORS policy can change. The table above is what was observed on one day.

## Licence

MIT. See `LICENSE`.
