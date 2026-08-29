// Provider-agnostic AI client (Anthropic Claude or Google Gemini).
//
// Design intent (see README "AI layer"): AI in PayChaos is used ONLY
// for two bounded, non-authoritative jobs — narrating a verdict that
// the deterministic engine already computed, and drafting a scenario
// YAML that then runs through that same deterministic engine before
// anything is trusted. AI never decides PASS/FAIL/BLOCKED, regardless
// of which provider answers the call.
//
// Provider selection (checked in this order):
//   1. GEMINI_API_KEY set        -> Google Gemini (has a genuine, ongoing
//                                    free tier — no card, no expiration —
//                                    so this is the zero-cost default)
//   2. ANTHROPIC_API_KEY set     -> Claude (no ongoing free tier, but new
//                                    accounts get a one-time trial credit;
//                                    actual usage here is small enough
//                                    that the credit typically covers it)
//   3. neither set               -> null; every caller falls back to
//                                    deterministic behavior
//
// Set PAYCHAOS_AI_PROVIDER=gemini|anthropic to force a provider instead
// of relying on auto-detection (useful if both keys happen to be set).

export type AiProvider = "gemini" | "anthropic";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_MODEL = "claude-sonnet-4-5-20250929";

// Flash is the model Google steers free-tier traffic toward — generous
// daily quota, no card required. Override with GEMINI_MODEL if you have
// paid-tier access to something else.
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const geminiUrl = (model: string) =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

export function activeProvider(): AiProvider | null {
  const forced = process.env.PAYCHAOS_AI_PROVIDER as AiProvider | undefined;
  if (forced === "gemini" && process.env.GEMINI_API_KEY) return "gemini";
  if (forced === "anthropic" && process.env.ANTHROPIC_API_KEY) return "anthropic";
  if (forced) return null; // forced a provider with no matching key — don't silently use the other one

  if (process.env.GEMINI_API_KEY) return "gemini";
  if (process.env.ANTHROPIC_API_KEY) return "anthropic";
  return null;
}

export function hasApiKey(): boolean {
  return activeProvider() !== null;
}

export interface AiCallOptions {
  system: string;
  user: string;
  maxTokens?: number;
}

async function callAnthropic(opts: AiCallOptions): Promise<string | null> {
  const apiKey = process.env.ANTHROPIC_API_KEY!;
  try {
    const res = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: ANTHROPIC_MODEL,
        max_tokens: opts.maxTokens ?? 1024,
        system: opts.system,
        messages: [{ role: "user", content: opts.user }],
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.error(`[ai] Anthropic API returned ${res.status}: ${body.slice(0, 200)}`);
      return null;
    }

    const data = (await res.json()) as { content?: { type: string; text?: string }[] };
    const textBlock = data.content?.find((b) => b.type === "text");
    return textBlock?.text?.trim() ?? null;
  } catch (e) {
    console.error(`[ai] Anthropic API call failed: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

async function callGemini(opts: AiCallOptions): Promise<string | null> {
  const apiKey = process.env.GEMINI_API_KEY!;
  try {
    const res = await fetch(`${geminiUrl(GEMINI_MODEL)}?key=${encodeURIComponent(apiKey)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: opts.system }] },
        contents: [{ role: "user", parts: [{ text: opts.user }] }],
        generationConfig: { maxOutputTokens: opts.maxTokens ?? 1024 },
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.error(`[ai] Gemini API returned ${res.status}: ${body.slice(0, 200)}`);
      return null;
    }

    const data = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] } }[];
    };
    const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("");
    return text?.trim() || null;
  } catch (e) {
    console.error(`[ai] Gemini API call failed: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/**
 * Returns the model's text response, or null if no API key is
 * configured or the call failed for any reason. Callers must always
 * handle the null case with a deterministic fallback — this function
 * intentionally never throws.
 */
export async function callAiModel(opts: AiCallOptions): Promise<string | null> {
  const provider = activeProvider();
  if (provider === "gemini") return callGemini(opts);
  if (provider === "anthropic") return callAnthropic(opts);
  return null;
}
