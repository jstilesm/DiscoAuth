// Who is logged in, from batchmate.id's OpenID Connect userinfo endpoint.
//
// batchmate.id advertises the standard OIDC scopes (openid, profile, email) and a userinfo
// endpoint in https://batchmate.id/.well-known/openid-configuration. We ask for `openid profile`
// at login and name queue jobs by `preferred_username`, falling back to `name`. Which claims
// batchmate fills in isn't documented, so both are treated as optional.

const USERINFO_URL = "https://batchmate.id/oauth/userinfo";

export interface BatchmateUser {
  /** For display, e.g. "Ada Lovelace". */
  name: string;
  /** plotq's job owner: `^[A-Za-z0-9_-]+$`. */
  plotqUser: string;
}

/** Squeezes any string into plotq's allowed user characters. */
export function toPlotqUser(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
}

/**
 * Resolves null when the token can't read userinfo - most often a session that logged in before
 * the app asked for the `profile` scope, which a fresh login fixes.
 */
export async function fetchBatchmateUser(
  accessToken: string,
  log?: { warn: (obj: object, msg: string) => void },
): Promise<BatchmateUser | null> {
  let claims: Record<string, unknown>;
  try {
    const res = await fetch(USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      log?.warn({ status: res.status }, "batchmate userinfo refused");
      return null;
    }
    claims = (await res.json()) as Record<string, unknown>;
  } catch (err) {
    log?.warn({ err }, "batchmate userinfo failed");
    return null;
  }

  const str = (key: string) =>
    typeof claims[key] === "string" && (claims[key] as string).trim()
      ? (claims[key] as string).trim()
      : undefined;
  // The batchmate username, else the display name. Neither -> the PLOTQ_USER fallback.
  const handle = str("preferred_username") ?? str("name");
  const plotqUser = handle ? toPlotqUser(handle) : "";
  if (!plotqUser) {
    // Keys only - never log the values.
    log?.warn({ claims: Object.keys(claims) }, "batchmate userinfo had no usable name");
    return null;
  }

  return { name: str("name") ?? handle!, plotqUser };
}
