import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  guardWebhookSignature,
  readVerifiedWebhookBody,
} from "../../src/bridge/verify-signature.js";
import { createWebhookHandler } from "../../src/bridge/worker.js";

const secret = "bounded-body-test-secret";
const limit = 1024 * 1024;

function streamedRequest(
  chunks: readonly Uint8Array[],
  signature: string | null,
  length?: string,
): { request: Request; pull: ReturnType<typeof vi.fn>; cancel: ReturnType<typeof vi.fn> } {
  let index = 0;
  const cancel = vi.fn();
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    const chunk = chunks[index++];
    if (chunk) controller.enqueue(chunk);
    else controller.close();
  });
  const headers = new Headers({ "X-GitHub-Event": "pull_request_review_thread" });
  if (signature !== null) headers.set("X-Hub-Signature-256", signature);
  if (length !== undefined) headers.set("Content-Length", length);
  const request = new Request("https://example.test", {
    method: "POST",
    headers,
    body: new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
    duplex: "half",
  });
  return { request, pull, cancel };
}

function sign(bytes: Uint8Array): string {
  return `sha256=${createHmac("sha256", secret).update(bytes).digest("hex")}`;
}

describe("bounded webhook bodies", () => {
  it("rejects an absent secret without reading a stream", async () => {
    const { request, pull } = streamedRequest([new Uint8Array(1)], sign(new Uint8Array(1)));
    const response = await readVerifiedWebhookBody(request, undefined);
    expect(response).toBeInstanceOf(Response);
    expect(pull).not.toHaveBeenCalled();
  });

  it("fails closed for unreadable streams", async () => {
    const { request } = streamedRequest([], sign(new Uint8Array()));
    await request.text();
    const response = await readVerifiedWebhookBody(request, secret);
    expect(response).toBeInstanceOf(Response);
    if (response instanceof Response) expect(response.status).toBe(401);
  });

  it("returns an empty 401 when the body-preserving guard cannot clone consumed bytes", async () => {
    const bytes = new Uint8Array(1);
    const { request } = streamedRequest([bytes], sign(bytes));
    await request.arrayBuffer();

    const response = await guardWebhookSignature(request, secret);

    expect(response?.status).toBe(401);
    expect(await response?.text()).toBe("");
  });

  it("authenticates an empty body and skips empty chunks", async () => {
    const header = sign(new Uint8Array());
    const request = new Request("https://example.test", {
      method: "POST",
      headers: { "X-Hub-Signature-256": header },
    });
    expect(await readVerifiedWebhookBody(request, secret)).toEqual(new ArrayBuffer(0));
    const streamed = streamedRequest([new Uint8Array()], header);
    expect(await readVerifiedWebhookBody(streamed.request, secret)).toEqual(new ArrayBuffer(0));
  });

  it.each([null, "bad", `sha256=${"g".repeat(64)}`])(
    "rejects header %j without pulling the stream",
    async (signature) => {
      const { request, pull } = streamedRequest([new Uint8Array(limit + 1)], signature);
      expect((await guardWebhookSignature(request, secret))?.status).toBe(401);
      expect(pull).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "1", String(limit + 100)])(
    "caps actual bytes regardless of length %j and never dispatches",
    async (length) => {
      const dispatch = vi.fn();
      const handler = createWebhookHandler({ webhookSecret: secret, dispatch });
      const { request, cancel, pull } = streamedRequest(
        [new Uint8Array(limit), new Uint8Array(1), new Uint8Array(1)],
        `sha256=${"0".repeat(64)}`,
        length,
      );
      const response = await handler(request);
      expect(response.status).toBe(413);
      expect(await response.text()).toBe("");
      expect(cancel).toHaveBeenCalledOnce();
      expect(pull).toHaveBeenCalledTimes(2);
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it("returns 413 from the body-preserving guard when the clone exceeds the cap", async () => {
    const { request } = streamedRequest(
      [new Uint8Array(limit), new Uint8Array(1)],
      `sha256=${"ab".repeat(32)}`,
    );

    const response = await guardWebhookSignature(request, secret);

    expect(response?.status).toBe(413);
    expect(await response?.text()).toBe("");
  }, 20_000);

  it("accepts exactly the cap and preserves bytes for guard callers", async () => {
    const bytes = new Uint8Array(limit);
    const { request } = streamedRequest([bytes], sign(bytes));
    expect(await guardWebhookSignature(request, secret)).toBeNull();
    expect(new Uint8Array(await request.arrayBuffer())).toEqual(bytes);
  }, 20_000);

  it("parses the authenticated bytes without rereading the Request", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ action: "created" }));
    const chunks = Array.from(bytes, (byte) => Uint8Array.of(byte));
    const { request } = streamedRequest(chunks, sign(bytes), "1");
    const text = vi.spyOn(request, "text").mockRejectedValue(new Error("second read"));
    const dispatch = vi.fn();
    const handler = createWebhookHandler({ webhookSecret: secret, dispatch });
    expect((await handler(request)).status).toBe(200);
    expect(text).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
