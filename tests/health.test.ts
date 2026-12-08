import { afterEach, describe, expect, it } from 'vitest';
import { FakeProvider } from '../src/providers';
import { createTestApp, type TestApp } from './helpers/app';

const apps: TestApp[] = [];

afterEach(async () => {
  while (apps.length > 0) {
    await apps.pop()?.close();
  }
});

describe('GET /health y GET /readyz', () => {
  it('GET /health responde 200 {ok:true} sin token', async () => {
    const ctx = await createTestApp();
    apps.push(ctx);

    const res = await ctx.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it('GET /readyz responde 200 {ok:true} cuando el proveedor esta listo', async () => {
    const ctx = await createTestApp();
    apps.push(ctx);

    const res = await ctx.app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it('GET /readyz responde 503 {ok:false} cuando el proveedor no esta listo', async () => {
    const provider = new FakeProvider();
    provider.isReady = async () => false;

    const ctx = await createTestApp({ provider });
    apps.push(ctx);

    const res = await ctx.app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ ok: false });
  });
});
