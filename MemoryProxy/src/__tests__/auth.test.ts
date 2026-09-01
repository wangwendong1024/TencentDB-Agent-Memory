import { afterEach, describe, expect, it, vi } from "vitest";
import { initAuth, verifyUserKey } from "../auth.js";

afterEach(() => {
  vi.unstubAllGlobals();
  initAuth({ enabled: false, url: "", timeoutMs: 5000, serviceToken: "" });
});

describe("auth service verification", () => {
  it("sends the Core gateway service token without replacing the user key body", async () => {
    const fetchMock = vi.fn(async (_url: string, _options: RequestInit) => new Response(
      JSON.stringify({
        code: 0,
        data: { valid: true, user: { user_id: "usr-test" } },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));
    vi.stubGlobal("fetch", fetchMock);
    initAuth({
      enabled: true,
      url: "http://memory-core:8420",
      timeoutMs: 5000,
      serviceToken: "gateway-test-only",
    });

    const result = await verifyUserKey("user-test-only", "default");

    expect(result).toEqual({ userId: "usr-test", rejected: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0]!;
    expect(url).toBe("http://memory-core:8420/v3/meta/auth/verify");
    expect(options).toMatchObject({
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tdai-service-id": "default",
        authorization: "Bearer gateway-test-only",
      },
      body: JSON.stringify({ user_key: "user-test-only" }),
    });
  });

  it("keeps backward compatibility when serviceToken is empty", async () => {
    const fetchMock = vi.fn(async (_url: string, _options: RequestInit) => new Response(
      JSON.stringify({
        code: 0,
        data: { valid: true, user: { user_id: "usr-test" } },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));
    vi.stubGlobal("fetch", fetchMock);
    initAuth({
      enabled: true,
      url: "http://memory-core:8420",
      timeoutMs: 5000,
      serviceToken: "",
    });

    await verifyUserKey("user-test-only", "default");

    const [, options] = fetchMock.mock.calls[0]!;
    expect((options.headers as Record<string, string>).authorization).toBeUndefined();
  });
});
