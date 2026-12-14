import { backend } from "@/lib/api";

type Context = { params: Promise<{ path: string[] }> };

const MAX_JSON_BODY = 256 * 1024;
const MAX_UPLOAD_BODY = 5 * 1024 * 1024 + 64 * 1024;

async function readLimited(request: Request, limit: number) {
  if (Number(request.headers.get("content-length")) > limit) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new Blob(chunks as BlobPart[]).arrayBuffer();
}

async function proxy(request: Request, { params }: Context) {
  const path = (await params).path.map(encodeURIComponent).join("/");
  const url = new URL(request.url);
  const isCatalog =
    /^(health|categories|states|schemes(?:\/[a-z0-9-]+)?|voice\/capabilities)$/.test(
      path
    );
  const isProfile =
    path === "eligibility/check" && request.method === "POST";
  const isVoicePost =
    /^voice\/(converse|speak|transcribe)$/.test(path) &&
    request.method === "POST";

  if (!(isCatalog && request.method === "GET") && !isProfile && !isVoicePost) {
    return Response.json({ detail: "Endpoint not found." }, { status: 404 });
  }

  try {
    const isMultipart = path === "voice/transcribe";
    const headers: Record<string, string> = {};
    const customGeminiKey = request.headers.get("x-gemini-key");
    if (customGeminiKey && path.startsWith("voice/")) {
      headers["x-gemini-key"] = customGeminiKey;
    }
    // Vercel sets x-real-ip itself; elsewhere a visitor could forge it.
    const visitor = process.env.VERCEL ? request.headers.get("x-real-ip") : null;
    const proxySecret = process.env.PROXY_SHARED_SECRET?.trim();
    if (visitor && proxySecret && path.startsWith("voice/")) {
      headers["x-client-ip"] = visitor;
      headers["x-proxy-secret"] = proxySecret;
    }
    let body: BodyInit | undefined;

    if (isProfile || isVoicePost) {
      const payload = await readLimited(
        request,
        isMultipart ? MAX_UPLOAD_BODY : MAX_JSON_BODY
      );
      if (!payload) {
        return Response.json(
          { detail: "The request is too large." },
          { status: 413 }
        );
      }
      body = payload;
      const contentType = isMultipart
        ? request.headers.get("content-type")
        : "application/json";
      if (contentType) headers["Content-Type"] = contentType;
    }

    const timeoutMs = isVoicePost ? 30000 : 10000;
    const response = await fetch(backend() + "/api/" + path + url.search, {
      method: request.method,
      body,
      headers: Object.keys(headers).length ? headers : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });

    return new Response(response.body, {
      status: response.status,
      headers: {
        "Content-Type":
          response.headers.get("content-type") || "application/json",
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return Response.json(
      { detail: "The scheme service is unavailable. Please try again." },
      { status: 503 }
    );
  }
}

export { proxy as GET, proxy as POST };
