import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";

export type StockStreamTicketClaims = {
  v: 1;
  sub: string;
  symbols: string[];
  intervalMs: number;
  nonce: string;
  exp: number;
};

function getSecret(): string {
  const secret = process.env.STOCK_STREAM_TICKET_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret || secret.length < 32) {
    throw new Error("Stock stream ticket signing secret is not configured.");
  }
  return secret;
}

function sign(payload: string): Buffer {
  return createHmac("sha256", getSecret()).update(payload).digest();
}

export function issueStockStreamTicket(
  userId: string,
  symbols: string[],
  intervalMs: number,
  now = Date.now(),
): string {
  const claims: StockStreamTicketClaims = {
    v: 1,
    sub: userId,
    symbols,
    intervalMs,
    nonce: randomUUID(),
    exp: Math.floor(now / 1000) + 60,
  };
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${sign(payload).toString("base64url")}`;
}

export function verifyStockStreamTicket(
  ticket: string,
  now = Date.now(),
): StockStreamTicketClaims | null {
  if (typeof ticket !== "string" || ticket.length > 2048) return null;
  const parts = ticket.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;

  let supplied: Buffer;
  try {
    supplied = Buffer.from(parts[1], "base64url");
  } catch {
    return null;
  }
  const expected = sign(parts[0]);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return null;

  try {
    const claims = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Partial<StockStreamTicketClaims>;
    if (
      claims.v !== 1 ||
      typeof claims.sub !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(claims.sub) ||
      !Array.isArray(claims.symbols) ||
      claims.symbols.length < 1 ||
      claims.symbols.length > 10 ||
      !claims.symbols.every((symbol) => typeof symbol === "string" && /^[A-Z0-9.^_-]{1,24}$/.test(symbol)) ||
      typeof claims.intervalMs !== "number" ||
      !Number.isInteger(claims.intervalMs) ||
      claims.intervalMs < 10_000 ||
      claims.intervalMs > 30_000 ||
      typeof claims.nonce !== "string" ||
      !/^[0-9a-f-]{36}$/i.test(claims.nonce) ||
      typeof claims.exp !== "number" ||
      !Number.isInteger(claims.exp) ||
      claims.exp <= Math.floor(now / 1000) ||
      claims.exp > Math.floor(now / 1000) + 60
    ) {
      return null;
    }
    return claims as StockStreamTicketClaims;
  } catch {
    return null;
  }
}
