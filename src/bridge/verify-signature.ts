const SIGNATURE_PATTERN = /^sha256=[a-fA-F0-9]{64}$/;

/** Verify GitHub's signature over the original, unparsed request bytes. */
export async function verifyWebhookSignature(
  rawBody: ArrayBuffer,
  signature: string | null,
  secret: string | undefined,
): Promise<boolean> {
  if (!secret || !signature || !SIGNATURE_PATTERN.test(signature)) {
    return false;
  }

  const digest = new Uint8Array(32);
  for (let index = 0; index < digest.length; index++) {
    digest[index] = Number.parseInt(signature.slice(7 + index * 2, 9 + index * 2), 16);
  }

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    // Delegate cryptographic comparison to Web Crypto, not JavaScript equality.
    return await crypto.subtle.verify("HMAC", key, digest, rawBody);
  } catch {
    return false;
  }
}

export const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;

/** Consume and authenticate at most 1 MiB, returning exact bytes or an empty rejection. */
export async function readVerifiedWebhookBody(
  request: Request,
  secret: string | undefined,
): Promise<ArrayBuffer | Response> {
  const signature = request.headers.get("X-Hub-Signature-256");
  if (!secret || !signature || !SIGNATURE_PATTERN.test(signature)) {
    return new Response(null, { status: 401 });
  }

  try {
    let buffer = new Uint8Array(0);
    let size = 0;
    const reader = request.body?.getReader();
    if (reader) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value.byteLength > MAX_WEBHOOK_BODY_BYTES - size) {
            // Cancellation of a cloned stream can wait for its unread sibling.
            void reader.cancel().catch(() => {});
            return new Response(null, { status: 413 });
          }
          if (size + value.byteLength > buffer.byteLength) {
            const capacity = Math.min(
              MAX_WEBHOOK_BODY_BYTES,
              Math.max(size + value.byteLength, buffer.byteLength * 2),
            );
            const expanded = new Uint8Array(capacity);
            expanded.set(buffer);
            buffer = expanded;
          }
          buffer.set(value, size);
          size += value.byteLength;
        }
      } finally {
        reader.releaseLock();
      }
    }
    const bytes = buffer.slice(0, size);
    if (await verifyWebhookSignature(bytes.buffer, signature, secret)) return bytes.buffer;
  } catch {
    // Unreadable bodies must not bypass authentication.
  }
  return new Response(null, { status: 401 });
}

/** Return an empty 401/413 on rejection, or null while preserving the request body. */
export async function guardWebhookSignature(
  request: Request,
  secret: string | undefined,
): Promise<Response | null> {
  try {
    const signature = request.headers.get("X-Hub-Signature-256");
    if (!secret || !signature || !SIGNATURE_PATTERN.test(signature)) {
      return new Response(null, { status: 401 });
    }
    const result = await readVerifiedWebhookBody(request.clone(), secret);
    return result instanceof Response ? result : null;
  } catch {
    // Unreadable bodies must not bypass authentication.
  }
  return new Response(null, { status: 401 });
}
