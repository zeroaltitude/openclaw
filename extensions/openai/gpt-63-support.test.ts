import {
  createOpenAICompletionsTransportStreamFn,
  createOpenAIResponsesTransportStreamFn,
} from "@openclaw/ai/transports";
import { calculateCost, type Model } from "openclaw/plugin-sdk/llm";
import { afterEach, expect, it, vi } from "vitest";
import { buildOpenAIProvider } from "./openai-provider.js";
import { resolveModelRoutes } from "./provider-policy-api.js";
import { wrapOpenAIResponsesStream } from "./responses-stream.runtime.js";

const id = "gpt-6.3-astra";
const registry = {
  find: () => undefined,
  getAll: () => [],
  getAvailable: () => [],
  hasConfiguredAuth: () => false,
};

function resolveAstra(providerConfig?: {
  api: "openai-responses" | "openai-chatgpt-responses";
  baseUrl: string;
}) {
  const model = buildOpenAIProvider().resolveDynamicModel?.({
    provider: "openai",
    modelId: id,
    modelRegistry: registry,
    ...(providerConfig ? { providerConfig: { ...providerConfig, models: [] } } : {}),
  });
  if (!model) {
    throw new Error("missing model");
  }
  return model;
}

afterEach(() => vi.restoreAllMocks());

it.each([
  { prompt: 272_000, total: 2.2104 },
  { prompt: 272_001, total: 4.400816 },
])("prices GPT-6.3 Astra at $prompt prompt tokens as one request tier", ({ prompt, total }) => {
  const cost = calculateCost(resolveAstra(), {
    input: prompt - 2_000,
    output: 1_000,
    cacheRead: 1_000,
    cacheWrite: 1_000,
    totalTokens: prompt + 1_000,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  expect(cost.total).toBeCloseTo(total, 10);
});

it.each([
  { fastMode: false, tier: "default", total: 0.0084 },
  { fastMode: true, tier: "priority", total: 0.0168 },
])("sends and prices GPT-6.3 Astra on $tier", async ({ fastMode, tier, total }) => {
  const model = resolveAstra();
  const bodies: Record<string, unknown>[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    bodies.push((await new Request(input, init).json()) as Record<string, unknown>);
    const event = {
      type: "response.completed",
      response: {
        id: "resp_synthetic_pricing",
        model: id,
        status: "completed",
        service_tier: tier,
        output: [],
        usage: { input_tokens: 1_000, output_tokens: 10, total_tokens: 1_010 },
      },
    };
    return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream" },
    });
  });
  const stream = wrapOpenAIResponsesStream({
    provider: "openai",
    modelId: id,
    model,
    nativeWebSearchAllowedByToolPolicy: false,
    extraParams: { fastMode },
    streamFn: createOpenAIResponsesTransportStreamFn(),
  });
  const result = await (
    await stream(
      model,
      {
        systemPrompt: "Synthetic persistent instructions",
        messages: [{ role: "user", content: "Synthetic pricing proof", timestamp: 0 }],
      },
      { apiKey: "synthetic-key" },
    )
  ).result();
  expect(result.stopReason).toBe("stop");
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).not.toHaveProperty("instructions");
  expect(bodies[0]?.input).toMatchObject([
    {
      type: "message",
      role: "developer",
      content: [{ type: "input_text", text: "Synthetic persistent instructions" }],
    },
    { role: "user" },
  ]);
  if (tier === "default") {
    expect(bodies[0]).not.toHaveProperty("service_tier");
  } else {
    expect(bodies[0]).toHaveProperty("service_tier", tier);
  }
  expect(result.usage.cost.total).toBeCloseTo(total, 10);
});

it("offers both API-key and subscription billing routes for GPT-6.3 Astra", () => {
  expect(resolveModelRoutes({ provider: "openai", modelId: id, env: {} })).toMatchObject({
    kind: "routes",
    routes: [
      { api: "openai-responses", authRequirement: "api-key" },
      { api: "openai-chatgpt-responses", authRequirement: "subscription" },
    ],
  });
});

it.each(["openai-responses", "openai-chatgpt-responses"] as const)(
  "resolves GPT-6.3 Astra for %s with its image, reasoning, context and billing contract",
  (api) => {
    const model = resolveAstra({
      api,
      baseUrl:
        api === "openai-responses"
          ? "https://api.openai.com/v1"
          : "https://chatgpt.com/backend-api/codex",
    });
    expect(model).toMatchObject({
      id,
      api,
      input: ["text", "image"],
      reasoning: true,
      contextWindow: 1_050_000,
      contextTokens: 272_000,
      maxTokens: 128_000,
      cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
      compat: {
        cachesInstructions: false,
        supportsTemperature: false,
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        defaultThinkingLevel: "medium",
      },
      thinkingLevelMap: { off: null, minimal: "low" },
    });
  },
);

it.each([true, false])(
  "sends GPT-6.3 Astra with tools=%s without rejected sampling or none effort",
  async (tools) => {
    const resolved = resolveAstra();
    const bodies: Record<string, unknown>[] = [];
    const urls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      urls.push(request.url);
      bodies.push((await request.json()) as Record<string, unknown>);
      return Response.json(
        { error: { message: "synthetic request capture", type: "invalid_request_error" } },
        { status: 400 },
      );
    });
    const model: Model = { ...resolved, api: "openai-completions" };
    const result = await (
      await createOpenAICompletionsTransportStreamFn()(
        model,
        {
          messages: [{ role: "user", content: "Call echo with synthetic value.", timestamp: 0 }],
          tools: tools
            ? [
                {
                  name: "echo",
                  description: "Echo synthetic text",
                  parameters: {
                    type: "object",
                    properties: { value: { type: "string" } },
                    required: ["value"],
                    additionalProperties: false,
                  },
                },
              ]
            : undefined,
        },
        {
          apiKey: "synthetic-key",
          reasoning: "minimal",
          temperature: 0.7,
          cacheRetention: "long",
        },
      )
    ).result();
    expect(result.stopReason).toBe("error");
    expect(urls).toEqual([
      tools ? "https://api.openai.com/v1/responses" : "https://api.openai.com/v1/chat/completions",
    ]);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject(
      tools
        ? { model: id, reasoning: { effort: "low" }, tools: [{ type: "function", name: "echo" }] }
        : { model: id, reasoning_effort: "low" },
    );
    expect(bodies[0]).not.toHaveProperty("temperature");
    expect(bodies[0]).toHaveProperty("prompt_cache_options", { ttl: "30m" });
    expect(bodies[0]).not.toHaveProperty("prompt_cache_retention");
  },
);
