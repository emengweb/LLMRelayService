import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { ensureProviderConfigsLoaded } from './config';
import { averageUsage, dynamicView, listPrices, previewRule, saveRule } from './price-engine';
import { bindChannel, previewSource, savePriceSettings, syncPrice } from './price-sync';
import { clearRenewal } from './renewal';
import { numberIn, text } from './price-store';

export function registerPriceRoutes(app: Hono<any>, authenticated: (c: Context) => boolean) {
  const root = '/__console/api/prices';
  app.use(root + '/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!authenticated(c)) return c.json({ error: 'unauthorized' }, 401);
    if (c.req.method !== 'GET') {
      const origin = c.req.header('origin');
      if (
        (origin && new URL(c.req.url).host !== URL.parse(origin)?.host) ||
        c.req.header('sec-fetch-site') === 'cross-site' ||
        c.req.header('content-type')?.split(';')[0] !== 'application/json'
      )
        return c.json({ error: 'Same-origin JSON required' }, 403);
    }
    await next();
  });
  app.use(root + '/*', bodyLimit({ maxSize: 4 * 1024 * 1024 + 8192 }));
  app.get(root + '/:action', async (c) => {
    await ensureProviderConfigsLoaded();
    switch (c.req.param('action')) {
      case 'list': {
        const minutes = Number(c.req.query('windowMin') ?? 1440);
        if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440)
          return c.json({ error: 'Invalid window' }, 400);
        return c.json(await listPrices(minutes));
      }
      case 'usage':
        return c.json(await averageUsage(c.req.query('model') ?? ''));
      case 'dynamic':
        return c.json(await dynamicView(Number(c.req.query('id'))));
      default:
        return c.json({ error: 'Unknown action' }, 404);
    }
  });
  app.post(root + '/:action', async (c) => {
    try {
      const body = await c.req.json();
      await ensureProviderConfigsLoaded();
      const channel = () => text(body.channel);
      switch (c.req.param('action')) {
        case 'preview':
          return c.json(await previewSource(channel(), body.kind, text(body.url, 2048), body.raw));
        case 'settings':
          return c.json(await savePriceSettings(body));
        case 'bind':
          return c.json(await bindChannel(channel(), body.binding, body.token));
        case 'sync':
          return c.json(await syncPrice(channel()));
        case 'clear':
          clearRenewal(channel());
          return c.json({ ok: true });
        case 'rank':
          return c.json(await previewRule(body.rule));
        case 'dynamic':
          return c.json(await saveRule(numberIn(body.id, 1, Number.MAX_SAFE_INTEGER), body.rule));
        default:
          return c.json({ error: 'Unknown action' }, 404);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : '';
      return c.json(
        {
          error:
            /^(Invalid |Expected |Unknown |Price |No |Use |Preview |Select |Save |Automatic |Configuration |At least |Too many )/.test(
              message,
            ) && message.length < 160
              ? message
              : 'Unable to process price settings or source. Check the format, group and address.',
        },
        400,
      );
    }
  });
}
