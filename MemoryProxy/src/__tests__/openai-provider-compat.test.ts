import { describe, expect, it } from "vitest";
import { rewriteOpenAiBodyForProvider } from "../openai-provider-compat.js";

const MODEL = "THUDM/GLM-Z1-9B-0414";
const TARGET = {
  url: "https://api.siliconflow.cn/v1/chat/completions",
  model: MODEL,
};

function makeBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: MODEL,
    messages: [{ role: "user", content: "probe" }],
    tools: [
      {
        type: "function",
        function: { name: "service_probe", parameters: { type: "object" } },
      },
    ],
    tool_choice: "required",
    ...overrides,
  };
}

describe("SiliconFlow GLM-Z1 tool_choice compatibility", () => {
  it("rewrites one valid function tool to a named choice without mutating input", () => {
    const body = makeBody();
    const snapshot = structuredClone(body);

    const result = rewriteOpenAiBodyForProvider(body, TARGET);

    expect(result.mode).toBe("named");
    expect(result.body).not.toBe(body);
    expect(result.body.tool_choice).toEqual({
      type: "function",
      function: { name: "service_probe" },
    });
    expect(body).toEqual(snapshot);
  });

  it("pins the first valid function when multiple tools are required", () => {
    const body = makeBody({
      tools: [
        { type: "function", function: { name: "first" } },
        { type: "function", function: { name: "second" } },
      ],
    });
    const snapshot = structuredClone(body);

    const result = rewriteOpenAiBodyForProvider(body, TARGET);

    expect(result).toMatchObject({ mode: "named" });
    expect(result.body).not.toBe(body);
    expect(result.body.tool_choice).toEqual({
      type: "function",
      function: { name: "first" },
    });
    expect(body).toEqual(snapshot);
  });

  it("uses auto for one malformed function tool", () => {
    const body = makeBody({ tools: [{ type: "function", function: {} }] });

    const result = rewriteOpenAiBodyForProvider(body, TARGET);

    expect(result.mode).toBe("auto");
    expect(result.body.tool_choice).toBe("auto");
  });

  it("skips malformed entries and pins the next valid function", () => {
    const body = makeBody({
      tools: [
        { type: "function", function: {} },
        { type: "function", function: { name: "second" } },
      ],
    });

    const result = rewriteOpenAiBodyForProvider(body, TARGET);

    expect(result.mode).toBe("named");
    expect(result.body.tool_choice).toEqual({
      type: "function", function: { name: "second" },
    });
  });

  it("does not rewrite another upstream host", () => {
    const body = makeBody();
    const target = { ...TARGET, url: "https://example.com/v1/chat/completions" };

    const result = rewriteOpenAiBodyForProvider(body, target);

    expect(result).toEqual({ body, mode: null });
    expect(result.body).toBe(body);
  });

  it("does not rewrite another final payload model", () => {
    const body = makeBody({ model: "Qwen/Qwen3-8B" });

    const result = rewriteOpenAiBodyForProvider(body, TARGET);

    expect(result).toEqual({ body, mode: null });
    expect(result.body).toBe(body);
  });

  it.each([
    ["no tools", { tools: [] }],
    ["auto", { tool_choice: "auto" }],
    ["none", { tool_choice: "none" }],
    [
      "named",
      {
        tool_choice: {
          type: "function",
          function: { name: "service_probe" },
        },
      },
    ],
  ])("does not rewrite %s requests", (_label, overrides) => {
    const body = makeBody(overrides);

    const result = rewriteOpenAiBodyForProvider(body, TARGET);

    expect(result).toEqual({ body, mode: null });
    expect(result.body).toBe(body);
  });

  it("does not rewrite an invalid upstream URL", () => {
    const body = makeBody();

    const result = rewriteOpenAiBodyForProvider(body, {
      ...TARGET,
      url: "not a url",
    });

    expect(result).toEqual({ body, mode: null });
    expect(result.body).toBe(body);
  });

  it("uses final payload model before target model", () => {
    const body = makeBody();
    const matching = rewriteOpenAiBodyForProvider(body, {
      ...TARGET,
      model: "Qwen/Qwen3-8B",
    });
    expect(matching.mode).toBe("named");

    const overriddenBody = makeBody({ model: "Qwen/Qwen3-8B" });
    const nonMatching = rewriteOpenAiBodyForProvider(overriddenBody, TARGET);
    expect(nonMatching).toEqual({ body: overriddenBody, mode: null });
  });
});
