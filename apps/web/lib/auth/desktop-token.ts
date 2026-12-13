import { createHmac, timingSafeEqual } from "node:crypto";

export interface DesktopTokenPayload {
  userId: string;
  email: string;
  name: string;
  iat: number;
  exp: number;
}

const TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

function getSigningSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET?.trim();
  if (!secret) {
    throw new Error("BETTER_AUTH_SECRET is not configured");
  }
  return secret;
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function signSegment(payloadB64: string, secret: string): string {
  return createHmac("sha256", secret).update(payloadB64).digest("base64url");
}

export function signDesktopToken(user: {
  id: string;
  email: string;
  name?: string | null;
}): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: DesktopTokenPayload = {
    userId: user.id,
    email: user.email,
    name: user.name?.trim() || user.email.split("@")[0] || "User",
    iat: now,
    exp: now + TOKEN_TTL_SECONDS,
  };
  const encoded = base64UrlEncode(JSON.stringify(payload));
  const sig = signSegment(encoded, getSigningSecret());
  return `ent_${encoded}.${sig}`;
}

export function verifyDesktopToken(
  rawToken: string | null | undefined,
): DesktopTokenPayload | null {
  if (!rawToken || !rawToken.startsWith("ent_")) return null;
  const body = rawToken.slice(4);
  const dotIdx = body.indexOf(".");
  if (dotIdx <= 0) return null;

  const encoded = body.slice(0, dotIdx);
  const providedSig = body.slice(dotIdx + 1);
  if (!encoded || !providedSig) return null;

  let expectedSig: string;
  try {
    expectedSig = signSegment(encoded, getSigningSecret());
  } catch {
    return null;
  }

  const a = Buffer.from(providedSig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8"),
    ) as DesktopTokenPayload;
    if (
      !parsed?.userId ||
      !parsed?.email ||
      typeof parsed.exp !== "number" ||
      parsed.exp < Math.floor(Date.now() / 1000)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function requireDesktopAuth(req: Request): DesktopTokenPayload | null {
  const auth = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return verifyDesktopToken(match?.[1]);
}
