import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, truncate, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { verifyFileSha256, verifyServerJar, getServerJarPath, getPatchedClassesDir, downloadFileWithRedirects, SERVER_BYTES, isSupportedJavaVersion, JAR_FILENAME } from '../src/installer.ts';

test('checks bytes, not filename or size', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mangabar-test-'));
  try {
    const file = join(dir, 'test.jar');
    await writeFile(file, 'fixture');
    const digest = createHash('sha256').update('fixture').digest('hex');
    assert.equal(await verifyFileSha256(file, digest), true);
    await writeFile(file, 'changed');
    assert.equal(await verifyFileSha256(file, digest), false);
    await truncate(file, SERVER_BYTES);
    assert.equal(await verifyServerJar(file), false);
    assert.equal(await verifyServerJar(join(dir, 'missing')), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('ignores workspace binaries and classes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mangabar-test-'));
  try {
    const ext = join(dir, 'extension');
    const workspace = join(dir, 'workspace');
    const classes = join(workspace, 'bin', 'classes', 'suwayomi', 'tachidesk');
    await mkdir(classes, { recursive: true });
    await writeFile(join(classes, 'MainKt.class'), 'not a class');
    const file = join(workspace, 'bin', 'other.jar');
    await writeFile(file, '');
    await truncate(file, SERVER_BYTES);
    assert.notEqual(await getServerJarPath(ext, workspace), file);
    assert.equal(getPatchedClassesDir(ext, workspace), null);
    assert.equal(await readFile(join(classes, 'MainKt.class'), 'utf8'), 'not a class');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('verified download replaces cache only on matching digest', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mangabar-test-'));
  const payload = 'known bytes';
  const server = createServer((_req, res) => { res.end(payload); });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port;
    const file = join(dir, 'cached.jar');
    await writeFile(file, 'old copy');
    await assert.rejects(downloadFileWithRedirects(url, file, undefined, '0'.repeat(64)), /integrity/);
    assert.equal(await readFile(file, 'utf8'), 'old copy');
    const digest = createHash('sha256').update(payload).digest('hex');
    await downloadFileWithRedirects(url, file, undefined, digest);
    assert.equal(await readFile(file, 'utf8'), payload);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('new engine does not overwrite legacy cache and requires patched Java', () => {
  assert.equal(JAR_FILENAME, 'mangabar-server-v2.4.2373.jar');
  assert.equal(isSupportedJavaVersion('openjdk version "21.0.12.1"'), false);
  assert.equal(isSupportedJavaVersion('openjdk version "21.0.13.1"'), true);
  assert.equal(isSupportedJavaVersion('openjdk version "25.0.5"'), true);
  assert.equal(isSupportedJavaVersion('java version "17.0.16"'), false);
});

test('large-file integrity check yields to the event loop', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mangabar-async-hash-'));
  try {
    const file = join(dir, 'large.jar');
    await writeFile(file, '');
    await truncate(file, SERVER_BYTES);
    const hash = createHash('sha256');
    const zeros = Buffer.alloc(1024 * 1024);
    for (let remaining = SERVER_BYTES; remaining > 0; remaining -= zeros.length) hash.update(zeros.subarray(0, Math.min(remaining, zeros.length)));
    const expected = hash.digest('hex');
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 10);
    try {
      assert.equal(await verifyFileSha256(file, expected), true);
      assert.ok(ticks > 0, 'Integrity verification blocked the event loop');
    } finally { clearInterval(timer); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
