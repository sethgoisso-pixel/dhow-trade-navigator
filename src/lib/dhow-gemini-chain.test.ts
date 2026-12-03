import { afterEach, describe, expect, it } from "vitest";
import { callGeminiChain, GeminiError } from "./dhow-gemini";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const ok = (text = '{"action":"finish"}') => new Response(JSON.stringify({ candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } }));
const req = { instructions: "x", input: "y", schema: {} };
const fast = { backoffMs: 1 };
const script = (responses: Array<Response | Error>) => {
  const urls: string[] = [];
  let i = 0;
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    const r = responses[Math.min(i++, responses.length - 1)]!;
    if (r instanceof Error) throw r;
    return r.clone();
  }) as never;
  return urls;
};

describe("Gemini chain", () => {
  it("retries a 503 once on the same model", async () => {
    const urls = script([new Response("x", { status: 503 }), ok()]);
    const meter = { calls: 0, inputTokens: 0, outputTokens: 0 } as { calls: number; inputTokens: number; outputTokens: number; model?: string };
    expect(await callGeminiChain("k", ["google/a", "google/b"], req, meter, fast)).toEqual({ action: "finish" });
    expect(urls.length).toBe(2);
    expect(urls.every((u) => u.includes("/a:"))).toBe(true);
    expect(meter.model).toBe("google/a");
    expect(meter.calls).toBe(2);
  });
  it("moves to the next model after three failures or on a quota error", async () => {
    const urls = script([new Response("x", { status: 503 }), new Response("x", { status: 503 }), new Response("x", { status: 503 }), ok()]);
    const meter = { calls: 0, inputTokens: 0, outputTokens: 0 } as { calls: number; inputTokens: number; outputTokens: number; model?: string };
    await callGeminiChain("k", ["google/a", "google/b"], req, meter, fast);
    expect(urls.map((u) => (u.includes("/a:") ? "a" : "b"))).toEqual(["a", "a", "a", "b"]);
    expect(meter.model).toBe("google/b");
    const urls2 = script([new Response("x", { status: 429 }), ok()]);
    await callGeminiChain("k", ["google/a", "google/b"], req, undefined, fast);
    expect(urls2.map((u) => (u.includes("/a:") ? "a" : "b"))).toEqual(["a", "b"]);
  });
  it("recovers on the third attempt of the same model", async () => {
    const urls = script([new Response("x", { status: 503 }), new Response("x", { status: 503 }), ok()]);
    expect(await callGeminiChain("k", ["google/a", "google/b"], req, undefined, fast)).toEqual({ action: "finish" });
    expect(urls.map((u) => (u.includes("/a:") ? "a" : "b"))).toEqual(["a", "a", "a"]);
  });
  it("can use a third model when the first two are overloaded", async () => {
    const bad = () => new Response("x", { status: 503 });
    const urls = script([bad(), bad(), bad(), bad(), bad(), bad(), ok()]);
    await callGeminiChain("k", ["google/a", "google/b", "google/c"], req, undefined, fast);
    expect(urls.filter((u) => u.includes("/c:")).length).toBe(1);
  });
  it("stops trying once the time budget of the analysis is spent", async () => {
    const urls = script([new Response("x", { status: 503 }), ok()]);
    const meter = { calls: 0, inputTokens: 0, outputTokens: 0, deadlineAt: Date.now() - 1 };
    await expect(callGeminiChain("k", ["google/a", "google/b"], req, meter, fast)).rejects.toThrow("did not answer in time");
    expect(urls.length).toBe(0);
  });
  it("asks the next model in parallel when the first one is slow, and keeps the first good answer", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      if (url.includes("/a:")) { await new Promise((r) => setTimeout(r, 300)); return ok('{"from":"a"}'); }
      return ok('{"from":"b"}');
    }) as never;
    const meter = { calls: 0, inputTokens: 0, outputTokens: 0 } as { calls: number; inputTokens: number; outputTokens: number; model?: string };
    expect(await callGeminiChain("k", ["google/a", "google/b"], req, meter, { backoffMs: 1, hedgeMs: 20 })).toEqual({ from: "b" });
    expect(meter.model).toBe("google/b");
    expect(urls.length).toBe(2);
  });
  it("does not start a second call when the first answers quickly", async () => {
    const urls = script([ok()]);
    await callGeminiChain("k", ["google/a", "google/b"], req, undefined, { backoffMs: 1, hedgeMs: 500 });
    expect(urls.length).toBe(1);
  });
  it("still fails over normally when both parallel calls fail", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      await new Promise((r) => setTimeout(r, 40));
      return urls.length > 4 ? ok() : new Response("x", { status: 503 });
    }) as never;
    expect(await callGeminiChain("k", ["google/a", "google/b"], req, undefined, { backoffMs: 1, hedgeMs: 10 })).toEqual({ action: "finish" });
  });
  it("treats a timeout as temporary", async () => {
    script([new Error("The operation was aborted due to timeout"), ok()]);
    expect(await callGeminiChain("k", ["google/a"], req, undefined, fast)).toEqual({ action: "finish" });
  });
  it("treats a timeout while reading the answer as temporary and wraps it", async () => {
    const broken = { ok: true, status: 200, json: async () => { throw new Error("The operation was aborted due to timeout"); }, clone() { return broken; } } as unknown as Response;
    script([broken, broken]);
    const err = await callGeminiChain("k", ["google/a"], req, undefined, fast).catch((e) => e as Error);
    expect(err).toBeInstanceOf(GeminiError);
    if (!(err instanceof GeminiError)) throw new Error("Expected GeminiError");
    expect(err.message).toContain("did not answer in time");
  });
  it("stops at once on a configuration error", async () => {
    const urls = script([new Response("x", { status: 403 }), ok()]);
    await expect(callGeminiChain("k", ["google/a", "google/b"], req, undefined, fast)).rejects.toThrow("rejected the configuration");
    expect(urls.length).toBe(1);
  });
  it("gives a clear error when every model fails, without upstream data", async () => {
    script([new Response("secret upstream detail", { status: 503 })]);
    const err = await callGeminiChain("k", ["google/a", "google/b"], req, undefined, fast).catch((e) => e as Error);
    expect(err).toBeInstanceOf(GeminiError);
    if (!(err instanceof GeminiError)) throw new Error("Expected GeminiError");
    expect(err.message).toContain("unavailable (HTTP 503)");
    expect(err.message).not.toContain("secret");
  });
});
