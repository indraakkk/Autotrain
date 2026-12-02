/**
 * Minimal OAuth 2.1 authorization server for a single owner, as the MCP authorization spec expects:
 *
 *   Claude ──GET /.well-known/oauth-protected-resource/mcp──▶ which AS protects /mcp     (RFC 9728)
 *          ──GET /.well-known/oauth-authorization-server─────▶ endpoints                 (RFC 8414)
 *          ──POST /register──────────────────────────────────▶ client_id                 (RFC 7591, DCR)
 *   owner  ──GET/POST /authorize (types the server secret)────▶ code → redirect_uri      (PKCE S256)
 *   Claude ──POST /token (code + verifier | refresh_token)────▶ access + refresh tokens
 *
 * Every artifact (client id, code, token) is an HMAC-signed blob, so nothing is stored and they
 * survive restarts; the signing key is derived from AUTOTRAIN_ACCESS_TOKEN, so rotating that secret
 * revokes everything. In memory: used code/refresh ids (single use) and the sign-in rate limiter.
 */
import { Buffer } from "node:buffer"
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"

export interface OAuthOptions {
  readonly ownerSecret: string
  /** Extra hosts (and their subdomains) allowed as redirect targets, beyond Claude's and loopback. */
  readonly extraRedirectHosts?: ReadonlyArray<string>
  readonly now?: () => number
  readonly accessTtlSec?: number
  readonly refreshTtlSec?: number
  readonly codeTtlSec?: number
}

type Typ = "client" | "code" | "access" | "refresh"

interface Payload {
  readonly typ: Typ
  readonly exp?: number
  readonly jti?: string
  readonly [key: string]: unknown
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url")
const sha256 = (s: string) => createHash("sha256").update(s).digest()
export const pkceChallenge = (verifier: string) => b64url(sha256(verifier))

/** Constant-time string comparison (hashes first so lengths match). */
export const safeEqual = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b))

const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/
const CHALLENGE_RE = /^[A-Za-z0-9\-_]{43,128}$/

/**
 * Where an authorization code may be sent. Registration is open (any MCP client can register), so the
 * redirect target is the real protection against phishing the owner into approving someone else's client:
 * only Claude's own hosts, loopback (CLI clients such as Claude Code), and configured extras.
 */
export const DEFAULT_REDIRECT_HOSTS: ReadonlyArray<string> = ["claude.ai", "claude.com", "anthropic.com"]

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

const hostAllowed = (host: string, allowed: ReadonlyArray<string>) =>
  allowed.some((a) => host === a || host.endsWith(`.${a}`))

export const isAllowedRedirectUri = (raw: string, extraHosts: ReadonlyArray<string> = []): boolean => {
  if (raw.length > 2048) return false
  try {
    const u = new URL(raw)
    if (u.hash !== "" || u.username !== "" || u.password !== "") return false
    if (u.protocol === "http:") return LOOPBACK.has(u.hostname)
    if (u.protocol !== "https:") return false
    return LOOPBACK.has(u.hostname) || hostAllowed(u.hostname, [...DEFAULT_REDIRECT_HOSTS, ...extraHosts])
  } catch {
    return false
  }
}

export interface OAuthError {
  readonly error: string
  readonly error_description: string
}

const fail = (error: string, error_description: string): OAuthError => ({ error, error_description })

export const makeOAuth = (options: OAuthOptions) => {
  const key = createHmac("sha256", options.ownerSecret).update("autotrain-oauth-v1").digest()
  const now = () => Math.floor((options.now ?? Date.now)() / 1000)
  const accessTtl = options.accessTtlSec ?? 3600
  const refreshTtl = options.refreshTtlSec ?? 90 * 24 * 3600
  const codeTtl = options.codeTtlSec ?? 300
  const used = new Map<string, number>() // jti → expiry (single-use codes and rotated refresh tokens)

  const sign = (payload: Payload): string => {
    const body = b64url(JSON.stringify(payload))
    return `at1.${body}.${b64url(createHmac("sha256", key).update(body).digest())}`
  }

  const verify = (token: string, typ: Typ): Payload | undefined => {
    const [v, body, mac] = token.split(".")
    if (v !== "at1" || body === undefined || mac === undefined || token.length > 8192) return undefined
    const expected = createHmac("sha256", key).update(body).digest()
    const given = Buffer.from(mac, "base64url")
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined
    try {
      const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Payload
      if (p.typ !== typ) return undefined
      if (p.exp !== undefined && p.exp <= now()) return undefined
      return p
    } catch {
      return undefined
    }
  }

  const markUsed = (jti: string, exp: number): boolean => {
    const t = now()
    for (const [k, e] of used) if (e <= t) used.delete(k)
    if (used.has(jti)) return false
    used.set(jti, exp)
    return true
  }

  const jti = () => b64url(randomBytes(16))
  const clientHash = (clientId: string) => b64url(sha256(clientId)).slice(0, 22)

  // --- metadata ----------------------------------------------------------------

  const protectedResource = (issuer: string) => ({
    resource: `${issuer}/mcp`,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    scopes_supported: ["autotrain"],
    resource_name: "Autotrain"
  })

  const authorizationServer = (issuer: string) => ({
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["autotrain"]
  })

  // --- dynamic client registration ---------------------------------------------

  const register = (body: unknown): { readonly status: number; readonly json: unknown } => {
    const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>
    const uris = b["redirect_uris"]
    const extra = options.extraRedirectHosts ?? []
    if (
      !Array.isArray(uris) || uris.length === 0 || uris.length > 10 ||
      !uris.every((u) => typeof u === "string" && isAllowedRedirectUri(u, extra))
    ) {
      return {
        status: 400,
        json: fail(
          "invalid_redirect_uri",
          "redirect_uris must be 1–10 URLs on Claude's hosts or loopback (set AUTOTRAIN_ALLOWED_REDIRECT_HOSTS to allow other MCP clients)"
        )
      }
    }
    const rawName = b["client_name"]
    const name = typeof rawName === "string" ? rawName.slice(0, 120) : "MCP client"
    const issuedAt = now()
    const clientId = sign({ typ: "client", redirect_uris: uris as Array<string>, name, iat: issuedAt })
    return {
      status: 201,
      json: {
        client_id: clientId,
        client_id_issued_at: issuedAt,
        client_name: name,
        redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none"
      }
    }
  }

  // --- authorization -----------------------------------------------------------

  interface AuthorizeParams {
    readonly clientId: string
    readonly clientName: string
    readonly redirectUri: string
    readonly codeChallenge: string
    readonly state: string | undefined
    readonly resource: string
  }

  /**
   * Validates an authorization request. `fatal` errors must be shown to the user (the redirect
   * target is not trusted); `redirect` errors go back to the client's redirect_uri.
   */
  const checkAuthorize = (
    p: URLSearchParams,
    issuer: string
  ):
    | { readonly ok: AuthorizeParams }
    | { readonly fatal: string }
    | { readonly redirect: { readonly uri: string; readonly error: OAuthError; readonly state: string | undefined } } => {
    const clientId = p.get("client_id") ?? ""
    const client = verify(clientId, "client")
    if (!client) return { fatal: "Unknown client. Remove the connector in Claude and add it again." }
    const redirectUri = p.get("redirect_uri") ?? ""
    const allowed = client["redirect_uris"] as ReadonlyArray<string>
    if (!allowed.includes(redirectUri)) return { fatal: "redirect_uri does not match the registered client." }
    const state = p.get("state") ?? undefined
    const back = (error: OAuthError) => ({ redirect: { uri: redirectUri, error, state } })
    if (p.get("response_type") !== "code") return back(fail("unsupported_response_type", "response_type must be code"))
    const challenge = p.get("code_challenge") ?? ""
    if (p.get("code_challenge_method") !== "S256" || !CHALLENGE_RE.test(challenge)) {
      return back(fail("invalid_request", "PKCE with code_challenge_method=S256 is required"))
    }
    const resource = p.get("resource") ?? `${issuer}/mcp`
    if (resource !== `${issuer}/mcp`) return back(fail("invalid_target", `resource must be ${issuer}/mcp`))
    return { ok: { clientId, clientName: String(client["name"] ?? "MCP client"), redirectUri, codeChallenge: challenge, state, resource } }
  }

  const issueCode = (a: AuthorizeParams, issuer: string): string => {
    const code = sign({
      typ: "code",
      cid: clientHash(a.clientId),
      ruri: a.redirectUri,
      cc: a.codeChallenge,
      aud: a.resource,
      exp: now() + codeTtl,
      jti: jti()
    })
    const u = new URL(a.redirectUri)
    u.searchParams.set("code", code)
    if (a.state !== undefined) u.searchParams.set("state", a.state)
    u.searchParams.set("iss", issuer)
    return u.toString()
  }

  // --- token -------------------------------------------------------------------

  const tokens = (cid: string, aud: string) => {
    const t = now()
    return {
      access_token: sign({ typ: "access", aud, exp: t + accessTtl, jti: jti() }),
      token_type: "Bearer",
      expires_in: accessTtl,
      refresh_token: sign({ typ: "refresh", cid, aud, exp: t + refreshTtl, jti: jti() }),
      scope: "autotrain"
    }
  }

  const token = (p: URLSearchParams): { readonly status: number; readonly json: unknown } => {
    const grant = p.get("grant_type")
    if (grant === "authorization_code") {
      const code = verify(p.get("code") ?? "", "code")
      if (!code) return { status: 400, json: fail("invalid_grant", "code is invalid or expired") }
      const clientId = p.get("client_id") ?? ""
      if (code["cid"] !== clientHash(clientId)) return { status: 400, json: fail("invalid_grant", "code was issued to another client") }
      if (code["ruri"] !== p.get("redirect_uri")) return { status: 400, json: fail("invalid_grant", "redirect_uri mismatch") }
      const verifier = p.get("code_verifier") ?? ""
      if (!VERIFIER_RE.test(verifier) || pkceChallenge(verifier) !== code["cc"]) {
        return { status: 400, json: fail("invalid_grant", "PKCE verification failed") }
      }
      if (!markUsed(String(code.jti), Number(code.exp))) return { status: 400, json: fail("invalid_grant", "code already used") }
      return { status: 200, json: tokens(String(code["cid"]), String(code["aud"])) }
    }
    if (grant === "refresh_token") {
      const refresh = verify(p.get("refresh_token") ?? "", "refresh")
      if (!refresh) return { status: 400, json: fail("invalid_grant", "refresh_token is invalid or expired") }
      const clientId = p.get("client_id")
      if (clientId !== null && refresh["cid"] !== clientHash(clientId)) {
        return { status: 400, json: fail("invalid_grant", "refresh_token was issued to another client") }
      }
      if (!markUsed(String(refresh.jti), Number(refresh.exp))) return { status: 400, json: fail("invalid_grant", "refresh_token already used") }
      return { status: 200, json: tokens(String(refresh["cid"]), String(refresh["aud"])) }
    }
    return { status: 400, json: fail("unsupported_grant_type", "grant_type must be authorization_code or refresh_token") }
  }

  /** True when `bearer` is a live access token for this resource. */
  const verifyAccess = (bearer: string, resource: string): boolean => {
    const p = verify(bearer, "access")
    return p !== undefined && p["aud"] === resource
  }

  return { protectedResource, authorizationServer, register, checkAuthorize, issueCode, token, verifyAccess }
}

export type OAuth = ReturnType<typeof makeOAuth>

/** Sliding-window limiter for owner sign-in attempts, per client IP. */
export const makeRateLimiter = (limit: number, windowMs: number, now: () => number = Date.now) => {
  const hits = new Map<string, Array<number>>()
  return (ip: string): boolean => {
    const t = now()
    const recent = (hits.get(ip) ?? []).filter((x) => t - x < windowMs)
    if (recent.length >= limit) {
      hits.set(ip, recent)
      return false
    }
    recent.push(t)
    hits.set(ip, recent)
    if (hits.size > 10_000) hits.clear()
    return true
  }
}
