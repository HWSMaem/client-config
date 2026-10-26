import { createRemoteJWKSet, jwtVerify } from "jose";

// Only this configured URL supplies keys. Token-controlled jku/jwk URLs are never used.
export function createJwtAuthenticator({ issuer, jwksUrl, audience, azp }) {
  const keys = createRemoteJWKSet(new URL(jwksUrl), { timeoutDuration: 5000 });
  return async (token) => {
    if (Buffer.byteLength(token) > 16384) return null;
    let claims;
    try {
      ({ payload: claims } = await jwtVerify(token, keys, {
        issuer, audience, algorithms: ["RS256"], requiredClaims: ["iss", "sub", "exp"],
      }));
    } catch (error) {
      if (/^ERR_(JWT_|JWS_|JOSE_ALG_NOT_ALLOWED|JOSE_NOT_SUPPORTED|JWKS_NO_MATCHING_KEY)/.test(error.code || ""))
        return null;
      throw error; // HTTP adapter maps JWKS transport/format failures to 503.
    }
    const text = (v) => typeof v === "string" && v.length > 0 && v.trim() === v;
    const roles = claims.realm_access?.roles ?? [];
    const groups = claims.groups ?? [];
    if (!text(claims.sub) || (azp && claims.azp !== azp) ||
        !Number.isSafeInteger(claims.exp) ||
        !Array.isArray(roles) || !roles.every(text) ||
        !Array.isArray(groups) || !groups.every((g) => text(g) && !g.endsWith("/"))) return null;
    return { subject: claims.sub, realmRoles: [...new Set(roles)],
      groups: [...new Set(groups.map((g) => g.split("/").at(-1)))] };
  };
}
