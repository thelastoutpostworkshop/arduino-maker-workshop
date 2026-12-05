import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { findProfilePlatformIndexes } from '../profileIndexes';

const url = 'https://vendor.example.org/package_vendor_index.json';
const platform = { id: 'vendor:arch', version: '1.2.3' };
const output = (board = platform, build = board) => JSON.stringify({ success: true, builder_result: { board_platform: board, build_platform: build } });
const index = (name = 'vendor', architecture = 'arch', version = '1.2.3') => ({ packages: [{ name, platforms: [{ architecture, version }] }] });

function fixture(t: TestContext) {
    const parent = fs.realpathSync.native(os.tmpdir());
    const root = fs.mkdtempSync(path.join(parent, 'amw-profile-indexes-'));
    t.after(() => {
        assert.equal(path.dirname(root), parent);
        assert.ok(path.basename(root).startsWith('amw-profile-indexes-'));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const controller = new AbortController();
    const config = (urls: unknown = [url]) => ({ config: { directories: { data: root }, board_manager: { additional_urls: urls } } });
    const save = (name = 'package_vendor_index.json', value: unknown = index()) => {
        const file = path.join(root, name);
        fs.writeFileSync(file, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
        return file;
    };
    return { root, controller, config, save,
        run: (compile = output(), value: unknown = config()) => findProfilePlatformIndexes(compile, value, controller.signal) };
}

test('profile index evidence matches configured URL and exact resolved package, architecture and version', async t => {
    const f = fixture(t);
    f.save();
    assert.deepEqual(await f.run(), [{ ...platform, indexUrl: url }]);
    assert.deepEqual(await f.run(output(), f.config().config), [{ ...platform, indexUrl: url }]);
    assert.deepEqual(await f.run(output({ ...platform, version: '1.2.4' })), []);
    assert.deepEqual(await f.run(output({ ...platform, id: 'vendor:other' })), []);
    assert.deepEqual(await f.run(output({ ...platform, id: 'other:arch' })), []);
    assert.deepEqual(await f.run(output({ id: 'arduino:avr', version: '1.8.6' }), {}), []);
});

test('profile index evidence ignores missing or unrelated caches and never uses archive metadata', async t => {
    const f = fixture(t);
    assert.deepEqual(await f.run(), []);
    f.save('package_vendor_index.json', { packages: [{ name: 'tools-only', tools: [] }, { name: 'other', platforms: [{ architecture: 'arch', version: '1.2.3', url }] }] });
    assert.deepEqual(await f.run(), []);
    f.save('unconfigured.json', index());
    assert.deepEqual(await f.run(), []);
    assert.deepEqual(await f.run(output(), f.config([])), []);
});

test('profile index evidence includes distinct board and build packages from unique caches', async t => {
    const f = fixture(t);
    f.save();
    f.save('package_build_index.json', index('build', 'arch', '2.0.0'));
    assert.deepEqual(await f.run(output(platform, { id: 'build:arch', version: '2.0.0' }),
        f.config([url, 'https://build.example.org/package_build_index.json'])), [
        { ...platform, indexUrl: url }, { id: 'build:arch', version: '2.0.0', indexUrl: 'https://build.example.org/package_build_index.json' },
    ]);
});

test('profile index evidence rejects ambiguous origins, cache basename collisions and duplicate entries', async t => {
    const f = fixture(t);
    f.save();
    f.save('another.json', index());
    await assert.rejects(f.run(output(), f.config([url, 'https://other.example.org/another.json'])), { code: 'INCOMPLETE_PROFILE' });
    await assert.rejects(f.run(output(), f.config([url, 'https://other.example.org/package_vendor_index.json'])), { code: 'INCOMPLETE_PROFILE' });
    assert.deepEqual(await f.run(output(), f.config([url, url])), [{ ...platform, indexUrl: url }]);
    f.save('package_vendor_index.json', { packages: [...index().packages, ...index().packages] });
    await assert.rejects(f.run(), { code: 'INCOMPLETE_PROFILE' });
});

test('profile index evidence accepts configured private HTTP indexes without making network requests', async t => {
    const f = fixture(t);
    f.save();
    for (const candidate of ['http://localhost/package_vendor_index.json', 'http://127.0.0.1/package_vendor_index.json',
        'http://10.0.0.1/package_vendor_index.json', 'http://[::1]/package_vendor_index.json']) {
        assert.deepEqual(await f.run(output(), f.config([candidate])), [{ ...platform, indexUrl: candidate }]);
    }
});

test('profile index evidence rejects credential-bearing and unsafe configured URLs', async t => {
    const f = fixture(t);
    for (const candidate of ['file:///tmp/index.json', 'https://user:password@example.org/index.json',
        'https://example.org/index.json?token=secret', 'https://example.org/%2fescape.json',
        'https://example.org/%5cescape.json', 'https://example.org/', 'https://example.org/index.json\n']) {
        await assert.rejects(f.run(output(), f.config([candidate])), { code: 'INCOMPLETE_PROFILE' });
    }
    await assert.rejects(f.run(output(), f.config(Array(33).fill(url))), { code: 'INCOMPLETE_PROFILE' });
    await assert.rejects(f.run(output(), f.config('not-an-array')), { code: 'INCOMPLETE_PROFILE' });
    await assert.rejects(f.run(output(), { directories: { data: 'relative' } }), { code: 'INCOMPLETE_PROFILE' });
});

test('profile index evidence rejects malformed, oversized and linked cache files', async t => {
    const f = fixture(t);
    for (const content of ['{', Buffer.from([0xc3, 0x28]), '{}', '{"packages":{}}',
        { packages: [{ name: 'vendor', platforms: [{ architecture: 'arch' }] }] }]) {
        f.save('package_vendor_index.json', content);
        await assert.rejects(f.run(), { code: 'INCOMPLETE_PROFILE' });
    }
    const file = f.save();
    fs.truncateSync(file, 16 * 1024 * 1024 + 1);
    await assert.rejects(f.run(), { code: 'INCOMPLETE_PROFILE' });
    f.save();
    fs.linkSync(file, path.join(f.root, 'linked.json'));
    await assert.rejects(f.run(), { code: 'INCOMPLETE_PROFILE' });
});

test('profile index evidence rejects linked data directories and a cache changed during open', async t => {
    const f = fixture(t);
    const actual = path.join(f.root, 'actual');
    const linked = path.join(f.root, 'linked');
    fs.mkdirSync(actual);
    fs.symlinkSync(actual, linked, process.platform === 'win32' ? 'junction' : 'dir');
    const config = f.config();
    config.config.directories.data = linked;
    await assert.rejects(f.run(output(), config), { code: 'INCOMPLETE_PROFILE' });
    const file = f.save();
    const open = fs.promises.open.bind(fs.promises);
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof fs.promises.open>) => {
        const handle = await open(...args);
        if (args[0] === file) { fs.appendFileSync(file, ' '); }
        return handle;
    });
    await assert.rejects(f.run(), { code: 'INCOMPLETE_PROFILE' });
});

test('profile index evidence reports cancellation before and during reads', async t => {
    const f = fixture(t);
    f.controller.abort();
    await assert.rejects(f.run(), { code: 'CANCELED' });
    const current = fixture(t);
    const file = current.save();
    const open = fs.promises.open.bind(fs.promises);
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof fs.promises.open>) => {
        const handle = await open(...args);
        if (args[0] === file) { current.controller.abort(); }
        return handle;
    });
    await assert.rejects(current.run(), { code: 'CANCELED' });
});

test('profile index evidence requires consistent successful compile identities', async t => {
    const f = fixture(t);
    for (const value of ['not JSON', '{}', JSON.stringify({ success: false }), output(platform, { ...platform, version: '2.0.0' }),
        output({ ...platform, id: '../escape' }), output({ ...platform, version: 'latest' })]) {
        await assert.rejects(f.run(value), { code: 'INCOMPLETE_PROFILE' });
    }
});
