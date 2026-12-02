import { afterEach, describe, expect, it, vi } from "vitest";
import { RiseAuthRuntime } from "@/auth/runtime";
import type { AuthSession } from "@/auth/session";
import { PhoenixHttpClient } from "@/index";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PhoenixHttpClient AbortSignal support", () => {
  it("aborts immediately without invoking fetch when signal is already aborted", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    const client = new PhoenixHttpClient({
      apiUrl: "https://example.com",
    });
    const controller = new AbortController();
    controller.abort();

    await expect(
      client.fetch("GET", "/v1/exchange", { signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("cancels an in-flight request when caller signal aborts", async () => {
    let resolveStarted: (() => void) | null = null;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const fetchSpy = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          resolveStarted?.();
          init?.signal?.addEventListener(
            "abort",
            () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            },
            { once: true }
          );
        })
    );
    vi.stubGlobal("fetch", fetchSpy);

    const client = new PhoenixHttpClient({
      apiUrl: "https://example.com",
    });
    const controller = new AbortController();
    const request = client.fetch("GET", "/v1/exchange", {
      signal: controller.signal,
    });

    await started;
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("cancels during a 429 retry wait without issuing a second attempt", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "rate_limited" }), {
          status: 429,
          headers: { "retry-after": "30" },
        })
    );
    vi.stubGlobal("fetch", fetchSpy);

    const client = new PhoenixHttpClient({
      apiUrl: "https://example.com",
      rateLimitRetry: { maxRetries: 2, maxTotalWaitMs: 60_000 },
    });
    const controller = new AbortController();
    const request = client.fetch("GET", "/v1/exchange", {
      signal: controller.signal,
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();

    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

const session: AuthSession = {
  sessionId: "sid-1",
  accessToken: "access-1",
  refreshToken: "refresh-1",
  popKeyBytes: new Uint8Array(32),
  accessJti: "jti-1",
  expiresAt: Date.now() + 5 * 60_000,
  refreshExpiresAt: Date.now() + 60 * 60_000,
  counter: 0n,
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const okResponse = () =>
  new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("PhoenixHttpClient AbortSignal support across request stages", () => {
  it("cancels body reading when the caller aborts after response headers arrive", async () => {
    const encoder = new TextEncoder();
    const finalChunk = deferred<void>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        const fetchSignal = init?.signal;
        const body = new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(encoder.encode('{"items":['));
            fetchSignal?.addEventListener(
              "abort",
              () => stream.error(fetchSignal.reason),
              { once: true }
            );
            void finalChunk.promise.then(() => {
              if (fetchSignal?.aborted) return;
              stream.enqueue(encoder.encode("]}"));
              stream.close();
            });
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      })
    );

    const client = new PhoenixHttpClient({ apiUrl: "https://example.com" });
    const controller = new AbortController();
    const response = await client.fetch("GET", "/v1/exchange", {
      signal: controller.signal,
    });
    const bodyRead = response.json();

    controller.abort();
    finalChunk.resolve();

    await expect(bodyRead).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects a pre-aborted required-auth request before looking up the session", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const maybeGetSession = vi.spyOn(
      RiseAuthRuntime.prototype,
      "maybeGetSession"
    );

    const client = new PhoenixHttpClient({
      apiUrl: "https://example.com",
      auth: true,
    });
    const controller = new AbortController();
    controller.abort();

    await expect(
      client.fetch("GET", "/v1/protected", {
        auth: "required",
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(maybeGetSession).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("stops waiting on a pending session lookup when the caller aborts", async () => {
    const fetchSpy = vi.fn(async () => okResponse());
    vi.stubGlobal("fetch", fetchSpy);
    const sessionLookup = deferred<AuthSession | null>();
    vi.spyOn(RiseAuthRuntime.prototype, "maybeGetSession").mockReturnValue(
      sessionLookup.promise
    );

    const client = new PhoenixHttpClient({
      apiUrl: "https://example.com",
      auth: true,
    });
    const controller = new AbortController();
    const request = client.fetch("GET", "/v1/protected", {
      auth: "required",
      signal: controller.signal,
    });

    controller.abort();

    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    sessionLookup.resolve(session);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("stops waiting on pending extra headers when the caller aborts", async () => {
    const fetchSpy = vi.fn(async () => okResponse());
    vi.stubGlobal("fetch", fetchSpy);
    const extraHeaders = deferred<Record<string, string>>();

    const client = new PhoenixHttpClient({
      apiUrl: "https://example.com",
      extraHeaders: () => extraHeaders.promise,
    });
    const controller = new AbortController();
    const request = client.fetch("GET", "/v1/exchange", {
      signal: controller.signal,
    });

    controller.abort();

    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    extraHeaders.resolve({ "x-extra": "1" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("skips 401 session recovery when the caller aborted before the response arrived", async () => {
    const controller = new AbortController();
    const fetchSpy = vi.fn(async () => {
      controller.abort();
      return new Response(JSON.stringify({ error: "access_token_expired" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchSpy);
    vi.spyOn(RiseAuthRuntime.prototype, "maybeGetSession").mockResolvedValue(
      session
    );
    const recover = vi
      .spyOn(RiseAuthRuntime.prototype, "recoverAfterUnauthorized")
      .mockResolvedValue({ ...session, accessToken: "access-2" });

    const client = new PhoenixHttpClient({
      apiUrl: "https://example.com",
      auth: true,
    });

    await expect(
      client.fetch("GET", "/v1/protected", {
        auth: "required",
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(recover).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("stops waiting on 401 session recovery when the caller aborts", async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: "access_token_expired" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        })
    );
    vi.stubGlobal("fetch", fetchSpy);
    vi.spyOn(RiseAuthRuntime.prototype, "maybeGetSession").mockResolvedValue(
      session
    );
    const recovery = deferred<AuthSession | null>();
    const recoveryStarted = deferred<void>();
    vi.spyOn(
      RiseAuthRuntime.prototype,
      "recoverAfterUnauthorized"
    ).mockImplementation(() => {
      recoveryStarted.resolve();
      return recovery.promise;
    });

    const client = new PhoenixHttpClient({
      apiUrl: "https://example.com",
      auth: true,
    });
    const controller = new AbortController();
    const request = client.fetch("GET", "/v1/protected", {
      auth: "required",
      signal: controller.signal,
    });

    await recoveryStarted.promise;
    controller.abort();

    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    recovery.resolve({ ...session, accessToken: "access-2" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
