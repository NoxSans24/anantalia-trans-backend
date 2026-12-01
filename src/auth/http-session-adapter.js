import { LRUCache } from 'lru-cache';

const DEFAULT_SESSION_CACHE_TTL_MS = 15_000;
const DEFAULT_SESSION_CACHE_MAX = 500;

export function createHttpSessionAdapter({
  sessionService,
  clock = () => new Date(),
  cacheTtlMs = process.env.NODE_ENV === 'test' ? 0 : DEFAULT_SESSION_CACHE_TTL_MS,
  cacheMax = DEFAULT_SESSION_CACHE_MAX,
} = {}) {
  if (typeof sessionService?.validateSession !== 'function'
    || typeof sessionService?.revokeSession !== 'function') {
    throw new TypeError('A session service is required');
  }

  const cookieName = '__session';
  const csrfCookieName = '__csrf';
  const inFlightValidations = new Map();
  const normalizedTtl = Number.isFinite(cacheTtlMs) && cacheTtlMs > 0 ? Math.floor(cacheTtlMs) : 0;
  const sessionCache = normalizedTtl > 0
    ? new LRUCache({ max: Math.max(1, Math.floor(cacheMax)), ttl: normalizedTtl })
    : null;
  let cacheEpoch = 0;

  const cookieOptions = {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 8 * 60 * 60 * 1000, // 8 hours
  };

  function invalidateToken(token) {
    cacheEpoch += 1;
    if (sessionCache && typeof token === 'string' && token.length > 0) {
      sessionCache.delete(token);
    }
  }

  function invalidateUser(userId) {
    cacheEpoch += 1;
    if (!sessionCache || !userId) return;
    for (const [token, entry] of sessionCache.entries()) {
      if (entry?.userId === userId) {
        sessionCache.delete(token);
      }
    }
  }

  function clearCache() {
    cacheEpoch += 1;
    sessionCache?.clear();
  }

  async function validateFromCookie(req) {
    const token = req.cookies?.[cookieName];
    if (typeof token !== 'string' || token.length === 0) return null;

    if (sessionCache) {
      const cached = sessionCache.get(token);
      if (cached) {
        const nowMs = clock().getTime();
        const expiresMs = cached.expiresAt instanceof Date ? cached.expiresAt.getTime() : Date.parse(cached.expiresAt);
        if (!Number.isFinite(expiresMs) || expiresMs > nowMs) {
          return { ...cached };
        }
        sessionCache.delete(token);
      }
    }

    let pending = inFlightValidations.get(token);
    if (!pending) {
      const startedEpoch = cacheEpoch;
      pending = Promise.resolve()
        .then(() => sessionService.validateSession(token))
        .then((result) => {
          if (sessionCache && startedEpoch === cacheEpoch && result?.status === 'SESSION_VALID') {
            const nowMs = clock().getTime();
            const expiresMs = result.expiresAt instanceof Date ? result.expiresAt.getTime() : Date.parse(result.expiresAt);
            const remainingMs = Number.isFinite(expiresMs) ? expiresMs - nowMs : normalizedTtl;
            if (remainingMs > 0) {
              sessionCache.set(
                token,
                {
                  sessionId: result.sessionId,
                  userId: result.userId,
                  expiresAt: result.expiresAt,
                },
                { ttl: Math.min(normalizedTtl, remainingMs) },
              );
            }
          }
          return result;
        })
        .finally(() => {
          inFlightValidations.delete(token);
        });
      inFlightValidations.set(token, pending);
    }
    const result = await pending;
    if (result.status !== 'SESSION_VALID') return null;
    return {
      sessionId: result.sessionId,
      userId: result.userId,
      expiresAt: result.expiresAt,
    };
  }

  function setCookie(res, token) {
    res.cookie(cookieName, token, cookieOptions);
  }

  function clearCookie(res) {
    res.clearCookie(cookieName, {
      httpOnly: true,
      path: '/',
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
    });
  }

  function setCsrfCookie(res, token) {
    res.cookie(csrfCookieName, token, {
      httpOnly: false,
      sameSite: 'lax',
      path: '/',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 60 * 60 * 1000, // 1 hour
    });
  }

  function getCsrfToken(req) {
    return req.cookies?.[csrfCookieName] ?? null;
  }

  return Object.freeze({
    validateFromCookie,
    setCookie,
    clearCookie,
    setCsrfCookie,
    getCsrfToken,
    invalidateToken,
    invalidateUser,
    clearCache,
    cookieName,
    csrfCookieName,
  });
}
