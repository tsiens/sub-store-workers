const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { transformSync, buildSync } = require('esbuild');

// Execute the real adapters with isolated storage and no network/KV side effects.
function loadModule(file, dependencies) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
    const { code } = transformSync(source, { format: 'cjs', loader: 'js' });
    const module = { exports: {} };
    new Function('require', 'module', 'exports', code)(specifier => {
        assert.ok(Object.hasOwn(dependencies, specifier), `Unexpected import: ${specifier}`);
        return dependencies[specifier];
    }, module, module.exports);
    return module.exports;
}

function fixture(tokens) {
    const state = { tokens: structuredClone(tokens) };
    const writes = [];
    const store = {
        read: key => state[key],
        write: (value, key) => { state[key] = value; writes.push(key); },
        initFromKV: async () => {},
        persistCache: async () => {},
        error: () => {},
    };
    const constants = { TOKENS_KEY: 'tokens', SUBS_KEY: 'subs', FILES_KEY: 'files',
        COLLECTIONS_KEY: 'collections', SETTINGS_KEY: 'settings' };
    const tokenApi = loadModule('../src/restful/token.js', {
        '@/core/app': store,
        '@/constants': constants,
        '@/vendor/open-api': {},
        '@/restful/response': {},
        '@/restful/errors': {},
        '@/utils/database': {},
        '@/utils/create-item-position': {},
        '@/utils/archive': {},
        '@/utils/age': {},
        ms: require('ms'),
        nanoid: require('nanoid'),
    });
    return { state, writes, store, constants, tokenApi };
}

const share = (overrides = {}) => ({ token: 'test-token', type: 'sub', name: 'demo',
    mode: 'count', count: 1, usedCount: 0, ...overrides });
const request = (overrides = {}) => ({ query: { token: 'test-token' },
    params: { name: 'demo' }, ...overrides });

test('Workers token adapter exports every current upstream token API', () => {
    function exportsOf(file) {
        const result = buildSync({ entryPoints: [path.join(__dirname, file)],
            bundle: false, write: false, metafile: true, format: 'esm', logLevel: 'silent' });
        return Object.values(result.metafile.outputs)[0].exports;
    }
    const workersExports = exportsOf('../src/restful/token.js');
    for (const name of exportsOf('../../Sub-Store/backend/src/restful/token.js')) {
        assert.ok(workersExports.includes(name), `Missing upstream token export: ${name}`);
    }
});

test('one request consumes a count token only once, including its final use', () => {
    const f = fixture([share()]);
    const req = request();
    const consumed = f.tokenApi.consumeShareTokenForRequest(req, 'sub');
    assert.equal(consumed.usedCount, 1);
    assert.equal(f.tokenApi.consumeShareTokenForRequest(req, 'sub'), consumed);
    assert.equal(req.subStoreShareToken, consumed);
    assert.deepEqual(f.writes, ['tokens']);
    assert.equal(f.tokenApi.consumeShareTokenForRequest(request(), 'sub'), null);
});

test('independent requests each consume their own share use', () => {
    const f = fixture([share({ count: 2 })]);
    assert.equal(f.tokenApi.consumeShareTokenForRequest(request(), 'sub').usedCount, 1);
    assert.equal(f.tokenApi.consumeShareTokenForRequest(request(), 'sub').usedCount, 2);
    assert.equal(f.tokenApi.consumeShareTokenForRequest(request(), 'sub'), null);
    assert.equal(f.writes.length, 2);
});

test('the route reuses a share token already consumed by entry authentication', () => {
    const f = fixture([share()]);
    const token = f.tokenApi.consumeShareToken({ token: 'test-token', pathname: '/share/sub/demo' });
    const req = request({ subStoreShareToken: token });
    assert.equal(f.tokenApi.consumeShareTokenForRequest(req, 'sub'), token);
    assert.equal(f.writes.length, 1);
});

for (const field of ['token', 'type', 'name']) {
    test(`a cached share token for a different ${field} is not reused`, () => {
        const f = fixture([share()]);
        const cached = share({ [field]: 'other' });
        const req = request({ subStoreShareToken: cached });
        const consumed = f.tokenApi.consumeShareTokenForRequest(req, 'sub');
        assert.notEqual(consumed, cached);
        assert.equal(consumed.usedCount, 1);
        assert.equal(req.subStoreShareToken, consumed);
        assert.equal(f.writes.length, 1);
    });
}

test('missing, expired and exhausted tokens fail without writes or caching', () => {
    for (const tokens of [[], [share({ exp: Date.now() - 1000 })],
        [share({ usedCount: 1 })], [share({ count: 0 })]]) {
        const f = fixture(tokens);
        const req = request();
        assert.equal(f.tokenApi.consumeShareTokenForRequest(req, 'sub'), null);
        assert.equal(req.subStoreShareToken, undefined);
        assert.equal(f.writes.length, 0);
    }
    const f = fixture([share()]);
    assert.equal(f.tokenApi.consumeShareTokenForRequest({}, 'sub'), null);
    assert.equal(f.writes.length, 0);
});

test('duration and non-expiring tokens are cached without incrementing usage', () => {
    for (const token of [share({ mode: 'duration', exp: Date.now() + 60000 }),
        { token: 'test-token', type: 'sub', name: 'demo' }]) {
        const f = fixture([token]);
        const req = request();
        const consumed = f.tokenApi.consumeShareTokenForRequest(req, 'sub');
        assert.deepEqual(consumed, token);
        assert.equal(req.subStoreShareToken, consumed);
        assert.equal(f.writes.length, 0);
    }
});

function workerFixture(tokens) {
    const f = fixture(tokens);
    const { default: express } = loadModule('../src/vendor/express.js', { './open-api': {} });
    const { resolveShareAgeConfig } = loadModule('../../Sub-Store/backend/src/restful/age-output.js', {
        '@/utils/age': { AGE_PUBLIC_KEY: 'age-public-key' },
    });
    const route = app => {
        for (const type of ['sub', 'col', 'file']) {
            app.get(`/share/${type}/:name`, (req, res) => {
                const consumed = f.tokenApi.consumeShareTokenForRequest(req, type);
                res.status(consumed ? 200 : 404).json({ usedCount: consumed?.usedCount,
                    age: resolveShareAgeConfig({ req, type, name: req.params.name,
                        findShareToken: f.tokenApi.findShareToken }) });
            });
        }
    };
    const dependencies = {
        '../package.json': { version: 'test' },
        '../../Sub-Store/backend/package.json': { version: 'test' },
        '@/core/app': f.store,
        '@/vendor/express': express,
        '@/utils/migration': () => {},
        '@/constants': f.constants,
        '@/utils/database': {},
    };
    const source = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8');
    // Route bodies are isolated; the entry, router, token API and age resolver are real.
    for (const [, specifier] of source.matchAll(/^import .+ from '(@\/restful\/[^']+)';$/gm)) {
        dependencies[specifier] = () => {};
    }
    dependencies['@/restful/token'] = f.tokenApi;
    dependencies['@/restful/download'] = route;
    const { default: worker } = loadModule('../src/index.js', dependencies);
    return { ...f, fetch: async (pathname, options) => {
        const pending = [];
        const response = await worker.fetch(new Request(`https://example.invalid${pathname}`, options),
            { SUB_STORE_DATA: { get() {}, put() {} }, SUB_STORE_FRONTEND_BACKEND_PATH: '/test-backend' },
            { waitUntil: promise => pending.push(promise) });
        await Promise.all(pending);
        return response;
    } };
}

for (const type of ['sub', 'col', 'file']) {
    test(`Workers /share/${type} carries the final-use token and age key into routing`, async () => {
        const f = workerFixture([share({ type, name: 'demo name', 'age-public-key': 'test-age-key' })]);
        const pathname = `/share/${type}/demo%20name?token=test-token`;
        const response = await f.fetch(pathname);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { usedCount: 1, age: { 'age-public-key': 'test-age-key' } });
        assert.equal(f.state.tokens[0].usedCount, 1);
        assert.deepEqual(f.writes, ['tokens']);
        assert.equal((await f.fetch(pathname)).status, 404);
        assert.equal(f.writes.length, 1);
    });
}

test('Workers share authentication still rejects missing tokens and non-GET requests', async () => {
    const f = workerFixture([share()]);
    assert.equal((await f.fetch('/share/sub/demo')).status, 403);
    assert.equal((await f.fetch('/share/sub/demo?token=test-token', { method: 'POST' })).status, 405);
    assert.equal(f.writes.length, 0);
});

test('client query parameters and headers cannot inject an authenticated token', async () => {
    const { default: express } = loadModule('../src/vendor/express.js', { './open-api': {} });
    const app = express({ substore: {} });
    app.get('/test', (req, res) => {
        assert.equal(req.subStoreShareToken, undefined);
        res.send('ok');
    });
    const response = await app.handleRequest(new Request(
        'https://example.invalid/test?shareToken=forged&subStoreShareToken=forged',
        { headers: { 'subStoreShareToken': 'forged' } }));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'ok');
});
