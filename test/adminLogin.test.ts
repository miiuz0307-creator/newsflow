/**
 * Sign-in to the management panel, second step:
 *  - with a device that receives notifications, a 6-digit code is pushed to it
 *  - "זכור אותי" makes that device trusted: password alone for 30 days
 *  - the recovery code (from the server's environment) also works
 *  - wrong codes are limited; guessing passwords alerts the admin's phone
 * Plus the server's hardening (headers, per-address limit) and what search engines see.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { adminModule, verifyAdminDevice } from '../src/api/modules/admin.js';
import { pushModule } from '../src/api/modules/push.js';
import { WindowLimiter } from '../src/api/modules/auth.js';
import { hashPassword } from '../src/auth/password.js';
import { ApiServer } from '../src/api/server.js';
import { MasterKey } from '../src/crypto/keyring.js';
import { PgJobQueue, PgKillSwitchStore } from '../src/db/pgStores.js';
import { AdminPush } from '../src/notify/adminPush.js';
import { vapidKeysFromSecret } from '../src/notify/webPush.js';
import { ConnectionManager } from '../src/wa/connectionManager.js';
import { FakeWaNetwork, fakeTransportFactory } from '../src/wa/fakeNetwork.js';
import { memoryStores } from './helpers.js';
import { decryptPush, fakeDevice } from './pushHelpers.js';
import { createTestDb, pgAvailable, type TestDb } from './pgHelpers.js';

const available = await pgAvailable();
const SECRET = 'customer-token-secret-0123456789abcdef';
const ADMIN_SECRET = 'admin-token-secret-0123456789abcdef-xyz';
const RECOVERY = 'recovery-code-7f3a91-long';
const EMAIL = 'boss@push.co.il', PW = 'Kvish-Arba-Tsafon-2026!';

describe('admin sign-in, second step', { skip: !available && 'local test Postgres not running' }, () => {
  let db: TestDb, api: ApiServer, conns: ConnectionManager, pushSrv: http.Server, pushUrl = '';
  const pushed: { title: string; body: string; tag?: string }[] = [];
  const dev = fakeDevice();
  const call = async (method: string, path: string, body?: unknown, tok?: string) => {
    const r = await fetch(api.url + path, { method, headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await r.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, body: json, text, headers: r.headers };
  };
  const waitPush = async (n: number) => { for (let i = 0; i < 100 && pushed.length < n; i++) await new Promise((r) => setTimeout(r, 20)); };

  before(async () => {
    db = await createTestDb();
    pushSrv = http.createServer((req, res) => { const p: Buffer[] = []; req.on('data', (d) => p.push(d)); req.on('end', () => { pushed.push(JSON.parse(decryptPush(Buffer.concat(p), dev.priv, dev.auth))); res.writeHead(201); res.end(); }); });
    await new Promise<void>((r) => pushSrv.listen(0, '127.0.0.1', r));
    pushUrl = `http://127.0.0.1:${(pushSrv.address() as { port: number }).port}/push/d1`;
    await db.owner.query(`INSERT INTO admins (email, password_hash, totp_secret, role) VALUES ($1, $2, '', 'superadmin')`, [EMAIL, await hashPassword(PW)]);
    const { factory } = memoryStores();
    conns = new ConnectionManager({ transportFactory: fakeTransportFactory(new FakeWaNetwork()), storeFactory: async (t, a) => factory(t, a) });
    api = new ApiServer({
      appPool: db.app, connections: conns, queue: new PgJobQueue(db.worker, db.app), killSwitches: new PgKillSwitchStore(db.worker), tokenSecret: SECRET,
      modules: [
        pushModule(),
        adminModule({ adminPool: db.admin, adminTokenSecret: ADMIN_SECRET, customerTokenSecret: SECRET, masterKeyB64: MasterKey.generateB64(), loginLimiter: new WindowLimiter(1000, 60_000),
          push: new AdminPush(db.admin, vapidKeysFromSecret('v'.repeat(40)), 'mailto:a@b.c', { allowLocalEndpoints: true }),
          manage: { recoveryCode: RECOVERY } }),
      ],
    });
    await api.listen();
  });
  after(async () => { await api?.close(); await conns?.shutdown(); await new Promise<void>((r) => pushSrv?.close(() => r())); await db?.drop(); });

  let deviceToken = '';
  test('no device yet: the recovery code is the second step', async () => {
    const r = await call('POST', '/admin/v1/login', { email: EMAIL, password: PW });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.step, 'code');
    assert.equal(r.body.via, 'recovery');
    assert.equal(r.body.token, undefined, 'no session before the second step');
    assert.equal((await call('POST', '/admin/v1/login/code', { ticket: r.body.ticket, code: '123456' })).body.error.code, 'bad_code');
    const ok = await call('POST', '/admin/v1/login/code', { ticket: r.body.ticket, code: RECOVERY });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.ok(ok.body.token);
    assert.equal(ok.body.device, undefined, 'not remembered: no trusted device');
    assert.equal((await call('POST', '/admin/v1/login/code', { ticket: r.body.ticket, code: RECOVERY })).status, 401, 'a ticket works once');
    // Register this phone for notifications.
    assert.equal((await call('POST', '/admin/v1/push/subscribe', { subscription: { endpoint: pushUrl, keys: dev.keys } }, ok.body.token)).status, 200);
  });

  test('with a phone: the code arrives as a notification; "זכור אותי" trusts this device', async () => {
    const before = pushed.length;
    const r = await call('POST', '/admin/v1/login', { email: EMAIL, password: PW, remember: true });
    assert.equal(r.body.step, 'code');
    assert.equal(r.body.via, 'push');
    await waitPush(before + 1);
    const msg = pushed.find((p) => p.tag === 'admin-login-code')!;
    const code = /(\d{6})/.exec(msg.title)![1]!;
    const ok = await call('POST', '/admin/v1/login/code', { ticket: r.body.ticket, code });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.ok(ok.body.token);
    assert.ok(ok.body.device, 'trusted device token');
    deviceToken = ok.body.device;
    assert.ok(verifyAdminDevice(deviceToken, ADMIN_SECRET));
    assert.equal(verifyAdminDevice(ok.body.token, ADMIN_SECRET), null, 'a session token is not a device token');
    await waitPush(before + 2);
    assert.ok(pushed.some((p) => p.tag === 'admin-login' && /ממכשיר חדש/.test(p.body)), 'sign-in alert');
  });

  test('a trusted device signs in with the password alone; a wrong one does not', async () => {
    const r = await call('POST', '/admin/v1/login', { email: EMAIL, password: PW, device: deviceToken });
    assert.equal(r.status, 200);
    assert.ok(r.body.token);
    const forged = await call('POST', '/admin/v1/login', { email: EMAIL, password: PW, device: deviceToken.slice(0, -2) + 'xx' });
    assert.equal(forged.body.step, 'code');
  });

  test('five wrong codes end the attempt', async () => {
    const r = await call('POST', '/admin/v1/login', { email: EMAIL, password: PW });
    for (let i = 0; i < 4; i++) assert.equal((await call('POST', '/admin/v1/login/code', { ticket: r.body.ticket, code: '000000' })).body.error.code, 'bad_code');
    assert.equal((await call('POST', '/admin/v1/login/code', { ticket: r.body.ticket, code: '000000' })).body.error.code, 'expired');
  });

  test('guessing passwords alerts the phone', async () => {
    const before = pushed.length;
    for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/admin/v1/login', { email: EMAIL, password: 'wrong-password-123' })).status, 401);
    await waitPush(before + 1);
    assert.ok(pushed.slice(before).some((p) => p.tag === 'admin-failed'));
    // A good sign-in resets the count.
    assert.equal((await call('POST', '/admin/v1/login', { email: EMAIL, password: PW, device: deviceToken })).status, 200);
  });

  test('security headers on every answer; search engines see only the home page', async () => {
    const home = await call('GET', '/');
    assert.equal(home.status, 200);
    for (const hname of ['strict-transport-security', 'x-frame-options', 'permissions-policy', 'x-content-type-options']) assert.ok(home.headers.get(hname), hname);
    assert.match(home.text, /<link rel="canonical" href="http:\/\/127\.0\.0\.1:\d+\/">/);
    assert.match(home.text, /application\/ld\+json/);
    assert.match(home.text, /וואטסאפ/);
    const ld = JSON.parse(/<script type="application\/ld\+json" nonce="[^"]+">(.+?)<\/script>/.exec(home.text)![1]!);
    assert.equal(ld['@graph'][1]['@type'], 'FAQPage');
    for (const q of ld['@graph'][1].mainEntity) assert.ok(home.text.includes(`<summary>${q.name}</summary>`), 'every structured question is on the page');
    const robots = await call('GET', '/robots.txt');
    assert.match(robots.text, /Disallow: \/v1\//);
    assert.doesNotMatch(robots.text, /admin/, 'the panel path is not advertised');
    assert.match((await call('GET', '/sitemap.xml')).text, /<loc>http:\/\/127\.0\.0\.1:\d+\/<\/loc>/);
    assert.equal((await call('GET', '/app')).headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal((await call('GET', '/admin')).headers.get('x-robots-tag'), 'noindex');
  });

  test('topic pages for search engines: each served, in the sitemap, linked from home, honest structured data', async () => {
    const { LANDING_PAGES } = await import('../src/api/landing.js');
    assert.ok(LANDING_PAGES.length >= 5);
    const map = (await call('GET', '/sitemap.xml')).text;
    const home = (await call('GET', '/')).text;
    assert.match(home, /מערכת שליחה אוטומטית/);
    for (const p of LANDING_PAGES) {
      const r = await call('GET', `/${p.slug}`);
      assert.equal(r.status, 200, p.slug);
      assert.match(r.headers.get('content-security-policy') ?? '', /script-src 'nonce-/);
      assert.ok(r.text.includes(`<link rel="canonical" href="http://127.0.0.1:`) && r.text.includes(`/${p.slug}">`), 'canonical');
      assert.ok(r.text.includes(`<h1 id="hero-title">${p.h1}</h1>`), 'its own title');
      assert.ok(r.text.includes('id="fan"') && r.text.includes('id="pricing"'), 'the full site: the live demo and the prices are there too');
      assert.ok(!r.text.includes(`<li><a href="/${p.slug}">`), 'no link to itself');
      assert.ok(map.includes(`/${p.slug}</loc>`), `${p.slug} in the sitemap`);
      assert.ok(home.includes(`href="/${p.slug}"`), `${p.slug} linked from home`);
      assert.ok(p.title.length <= 70 && p.description.length <= 170, `${p.slug}: title/description length`);
      const ld = JSON.parse(/<script type="application\/ld\+json" nonce="[^"]+">(.+?)<\/script>/.exec(r.text)![1]!);
      for (const q of ld['@graph'][2].mainEntity) assert.ok(r.text.includes(`<summary>${q.name}</summary>`), 'every structured question is on the page');
      for (const m of r.text.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new Function(m[1]!));
      assert.ok(!r.headers.get('x-robots-tag'), 'indexable');
    }
  });
});

describe('terms, privacy and accessibility pages', () => {
  test('served with the operator details from the environment, linked from every public page, in the sitemap', async () => {
    const { legalHtml, operator, LEGAL_SLUGS } = await import('../src/api/legal.js');
    const env = { BUSINESS_NAME: 'עסק לדוגמה <script>', BUSINESS_ID: 'עוסק מורשה 123456789', CONTACT_EMAIL: 'hello@example.com', CONTACT_PHONE: '050-0000000' };
    const o = operator(env as NodeJS.ProcessEnv);
    assert.equal(o.name, 'עסק לדוגמה script', 'angle brackets are removed');
    for (const slug of LEGAL_SLUGS) {
      const html = legalHtml(slug, 'n', 'https://x.test', env as NodeJS.ProcessEnv)!;
      assert.ok(html.includes('hello@example.com') && html.includes('עסק לדוגמה'), slug);
      assert.ok(!html.includes('<script'), 'no scripts on legal pages');
    }
    assert.match(legalHtml('terms', 'n', 'https://x.test', env as NodeJS.ProcessEnv)!, /300 ₪ לחודש, מחיר סופי/);
    assert.ok(legalHtml('terms', 'n', 'https://x.test', env as NodeJS.ProcessEnv)!.includes('עוסק מורשה 123456789'), 'the terms carry the business number');
    for (const slug of ['privacy', 'accessibility']) assert.ok(!legalHtml(slug, 'n', 'https://x.test', env as NodeJS.ProcessEnv)!.includes('123456789'), `the number is shown only in the terms, not in ${slug}`);
    assert.equal(legalHtml('nope', 'n', 'https://x.test'), null);
    const fallback = operator({} as NodeJS.ProcessEnv);
    assert.equal(fallback.email, '');

    const { factory } = memoryStores();
    const conns = new ConnectionManager({ transportFactory: fakeTransportFactory(new FakeWaNetwork()), storeFactory: async (t, a) => factory(t, a) });
    const api = new ApiServer({ appPool: undefined as never, connections: conns, queue: undefined as never, killSwitches: undefined as never, tokenSecret: SECRET, modules: [pushModule()] });
    await api.listen();
    try {
      const map = await (await fetch(api.url + '/sitemap.xml')).text();
      for (const slug of LEGAL_SLUGS) {
        const r = await fetch(`${api.url}/${slug}`);
        assert.equal(r.status, 200, slug);
        assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'none'/);
        assert.ok(map.includes(`/${slug}</loc>`));
      }
      const { LANDING_PAGES } = await import('../src/api/landing.js');
      for (const path of ['/', '/app/install', ...LANDING_PAGES.map((p) => `/${p.slug}`)]) {
        const html = await (await fetch(api.url + path)).text();
        for (const slug of LEGAL_SLUGS) assert.ok(html.includes(`href="/${slug}"`), `${path} links to /${slug}`);
      }
      const home = await (await fetch(api.url + '/')).text();
      assert.match(home, /אינו קשור ל‑WhatsApp/);
      assert.match(home, /300<span class="cur">₪<\/span><\/b><span>לחודש, מחיר סופי/);
      assert.ok(!home.includes('123456789'), 'no business number on the home page');
    } finally {
      await api.close();
      await conns.shutdown();
    }
  });
});

describe('per-address limit', () => {
  test('too many requests from one address get 429 until the minute ends', async () => {
    const { factory } = memoryStores();
    const conns = new ConnectionManager({ transportFactory: fakeTransportFactory(new FakeWaNetwork()), storeFactory: async (t, a) => factory(t, a) });
    const api = new ApiServer({ appPool: undefined as never, connections: conns, queue: undefined as never, killSwitches: undefined as never, tokenSecret: SECRET, perIpPerMinute: 5, modules: [pushModule()] });
    await api.listen();
    try {
      const codes: number[] = [];
      for (let i = 0; i < 7; i++) codes.push((await fetch(api.url + '/robots.txt')).status);
      assert.deepEqual(codes, [200, 200, 200, 200, 200, 429, 429]);
      const r = await fetch(api.url + '/robots.txt');
      assert.ok(Number(r.headers.get('retry-after')) > 0);
    } finally {
      await api.close();
      await conns.shutdown();
    }
  });
});

describe('customer logos on the home page', () => {
  test('served from public/clients only, shown on the home page with the names', async () => {
    const { clientLogosModule } = await import('../src/api/fonts.js');
    const { factory } = memoryStores();
    const conns = new ConnectionManager({ transportFactory: fakeTransportFactory(new FakeWaNetwork()), storeFactory: async (t, a) => factory(t, a) });
    const api = new ApiServer({ appPool: undefined as never, connections: conns, queue: undefined as never, killSwitches: undefined as never, tokenSecret: SECRET, modules: [pushModule(), clientLogosModule()] });
    await api.listen();
    try {
      for (const f of ['realtime-updates.png', 'hamivzakist.png']) {
        const r = await fetch(`${api.url}/img/clients/${f}`);
        assert.equal(r.status, 200, f);
        assert.equal(r.headers.get('content-type'), 'image/png');
        const buf = Buffer.from(await r.arrayBuffer());
        assert.equal(buf.subarray(1, 4).toString(), 'PNG');
      }
      for (const bad of ['..%2Fpackage.json', 'x.jpg', 'missing.png']) assert.equal((await fetch(`${api.url}/img/clients/${bad}`)).status, 404, bad);
      const home = await (await fetch(api.url + '/')).text();
      for (const s of ['עדכונים בזמן אמת', 'המבזקיסט', '/img/clients/realtime-updates.png', '/img/clients/hamivzakist.png']) assert.ok(home.includes(s), s);
    } finally {
      await api.close();
      await conns.shutdown();
    }
  });
});
