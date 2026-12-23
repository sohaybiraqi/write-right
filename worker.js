// worker.js — Cloudflare Worker.
//
// This is the server half of WriteRight. It receives text from the Chrome
// extension, calls OpenRouter using a secret key that only THIS worker
// knows (set as an encrypted environment variable, never in this file),
// and sends back a clean array of suggestions. The extension's users never
// see your OpenRouter key.
//
// Deploy this by pasting it into a new Cloudflare Worker (see README.md
// in the main project for exact click-by-click steps), then add a secret
// variable named OPENROUTER_API_KEY with your real key as the value.

const ALLOWED_MODELS = new Set([
  "openai/gpt-4o-mini",
  "openai/gpt-4o",
  "anthropic/claude-3.5-sonnet",
  "anthropic/claude-3-haiku",
  "google/gemini-flash-1.5",
]);
const DEFAULT_MODEL = "openai/gpt-4o-mini";
const MAX_INPUT_CHARS = 6000;

const SYSTEM_PROMPT = `You are a meticulous proofreading engine, similar to Grammarly's core checker.
Given a piece of user-written text, identify genuine grammar, spelling, punctuation, word-choice, and clarity issues.

Respond with ONLY a raw JSON array (no markdown fences, no commentary) of objects shaped like this:
[{"original": "<exact substring copied from the input text that contains the issue>", "replacement": "<corrected version of that exact substring>", "type": "grammar" | "spelling" | "punctuation" | "clarity" | "style", "explanation": "<one short, friendly sentence explaining the fix>"}]

Rules:
- "original" MUST be copied character-for-character from the input text (same casing, spacing, punctuation) so it can be located with a simple string search.
- Keep each "original" short — usually a word, a few words, or a single clause. Never return the entire input as one giant match.
- Do not flag correct text. If there are no issues, return [].
- Do not invent text that is not present in the input.
- Limit to at most 20 of the most useful suggestions.`;

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders() });
    }

    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, message: "WriteRight proxy is alive." });
    }

    if (request.method !== "POST") {
      return json({ ok: false, error: "Method not allowed" }, 405);
    }

    if (!env.OPENROUTER_API_KEY) {
      return json(
        { ok: false, error: "Server misconfigured: OPENROUTER_API_KEY secret is not set." },
        500
      );
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ ok: false, error: "Invalid JSON body" }, 400);
    }

    const text = typeof body?.text === "string" ? body.text : "";
    if (text.trim().length < 3) {
      return json({ ok: true, suggestions: [] });
    }

    const model = ALLOWED_MODELS.has(body?.model) ? body.model : DEFAULT_MODEL;
    const trimmed = text.length > MAX_INPUT_CHARS ? text.slice(0, MAX_INPUT_CHARS) : text;

    let resp;
    try {
      resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${env.OPENROUTER_API_KEY}`,
          "HTTP-Referer": "https://writeright.extension",
          "X-Title": "WriteRight Chrome Extension",
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          max_tokens: 1200,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: trimmed },
          ],
        }),
      });
    } catch (e) {
      return json({ ok: false, error: `Could not reach OpenRouter: ${e.message || e}` }, 502);
    }

    if (!resp.ok) {
      const errText = await resp.text().catch(() => "");
      return json(
        { ok: false, error: `OpenRouter error ${resp.status}: ${errText.slice(0, 200)}` },
        502
      );
    }

    const data = await resp.json();
    const raw = data?.choices?.[0]?.message?.content ?? "[]";
    return json({ ok: true, suggestions: parseSuggestions(raw) });
  },
};

function parseSuggestions(raw) {
  let cleaned = String(raw).trim();
  cleaned = cleaned.replace(/^```(json)?/i, "").replace(/```$/, "").trim();
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start !== -1 && end !== -1 && end > start) {
    cleaned = cleaned.slice(start, end + 1);
  }
  try {
    const parsed = JSON.parse(cleaned);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (s) =>
          s &&
          typeof s.original === "string" &&
          typeof s.replacement === "string" &&
          s.original.length > 0
      )
      .slice(0, 20);
  } catch {
    return [];
  }
}

function corsHeaders() {
  return {
    // You can tighten this later to "chrome-extension://<your-extension-id>"
    // once the extension has a stable ID. "*" is fine to get started.
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders() },
  });
}
