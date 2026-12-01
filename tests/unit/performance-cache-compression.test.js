import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import express from 'express';
import test from 'node:test';
import { createApp } from '../../src/app.js';
import { createAuthorizationService } from '../../src/auth/authorization-service.js';
import { createHttpSessionAdapter } from '../../src/auth/http-session-adapter.js';
import { createLogger } from '../../src/lib/logger.js';

async function serve(app, check) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    await check(server.address().port);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

function rawHttpGet(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ statusCode: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
  });
}

test('app compresses large JSON responses with gzip when client accepts gzip', async () => {
  const publicFleetRouter = express.Router();
  const payload = {
    items: Array.from({ length: 40 }, (_, i) => ({
      id: `veh-${i + 1}`,
      name: `Toyota Hiace Premio Luxury ${i + 1}`,
      description: 'Armada eksekutif ber-AC penuh dengan konfigurasi captain seat dan ruang bagasi luas.',
    })),
  };
  publicFleetRouter.get('/fleet-sample', (req, res) => res.json(payload));

  const app = createApp({
    prisma: { $queryRaw: async () => [] },
    logger: createLogger(() => {}),
    publicFleetRouter,
  });

  await serve(app, async (port) => {
    const compressed = await rawHttpGet(port, '/api/v1/public/fleet-sample', { 'Accept-Encoding': 'gzip' });
    assert.equal(compressed.statusCode, 200);
    assert.equal(compressed.headers['content-encoding'], 'gzip');
    const decoded = JSON.parse(gunzipSync(compressed.body).toString('utf8'));
    assert.equal(decoded.items.length, 40);
    assert.ok(compressed.body.length < JSON.stringify(payload).length / 2);
  });
});

test('http-session-adapter caches valid sessions, clamps expiry, and immediately invalidates on token/user revocation', async () => {
  let nowMs = Date.parse('2026-12-01T10:00:00.000Z');
  let validateCalls = 0;
  let active = true;
  const sessionService = {
    async validateSession(token) {
      validateCalls += 1;
      if (!active || token === 'bad-token') return { status: 'SESSION_INVALID' };
      return {
        status: 'SESSION_VALID',
        sessionId: 'sess-1',
        userId: 'user-1',
        expiresAt: new Date(nowMs + 60_000),
      };
    },
    async revokeSession() {},
  };

  const adapter = createHttpSessionAdapter({
    sessionService,
    clock: () => new Date(nowMs),
    cacheTtlMs: 15_000,
  });

  // 1. Valid session hits cache on second call
  const req = { cookies: { __session: 'tok-valid' } };
  const first = await adapter.validateFromCookie(req);
  const second = await adapter.validateFromCookie(req);
  assert.equal(first.userId, 'user-1');
  assert.equal(second.sessionId, 'sess-1');
  assert.equal(validateCalls, 1);

  // 2. Invalid session is never cached
  const invalidReq = { cookies: { __session: 'bad-token' } };
  assert.equal(await adapter.validateFromCookie(invalidReq), null);
  assert.equal(await adapter.validateFromCookie(invalidReq), null);
  assert.equal(validateCalls, 3);

  // 3. Immediate invalidation by token
  adapter.invalidateToken('tok-valid');
  await adapter.validateFromCookie(req);
  assert.equal(validateCalls, 4);

  // 4. Immediate invalidation by userId
  active = false;
  adapter.invalidateUser('user-1');
  const afterRevoke = await adapter.validateFromCookie(req);
  assert.equal(afterRevoke, null);
  assert.equal(validateCalls, 5);

  // 5. Clock expiry invalidates cached entry even before LRU TTL
  active = true;
  await adapter.validateFromCookie(req);
  assert.equal(validateCalls, 6);
  nowMs += 120_000;
  await adapter.validateFromCookie(req);
  assert.equal(validateCalls, 7);
});

test('authorization-service caches RBAC permissions safely and invalidates immediately on role updates', async () => {
  let dbCalls = 0;
  let currentCodes = ['DASHBOARD_VIEW', 'BOOKING_READ'];
  const prisma = {
    userRole: {
      async findMany() {
        dbCalls += 1;
        return [{ role: { permissions: currentCodes.map((code) => ({ permission: { code } })) } }];
      },
    },
  };

  const authService = createAuthorizationService({ prisma, cacheTtlMs: 20_000 });

  const perms1 = await authService.getUserPermissions('user-1');
  perms1.add('MUTATED_LOCALLY'); // caller mutation must not poison cache
  const perms2 = await authService.getUserPermissions('user-1');
  assert.equal(dbCalls, 1);
  assert.equal(perms2.has('DASHBOARD_VIEW'), true);
  assert.equal(perms2.has('MUTATED_LOCALLY'), false);

  // Role update invalidates cache immediately
  currentCodes = ['DASHBOARD_VIEW'];
  authService.invalidateUserPermissions('user-1');
  assert.equal(await authService.hasPermission('user-1', 'BOOKING_READ'), false);
  assert.equal(dbCalls, 2);
});
