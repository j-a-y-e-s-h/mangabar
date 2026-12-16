import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

for (const file of ['sidebarProvider.ts', 'readerPanel.ts']) {
  test(file + ' uses the same percentage in download text and progress bar', async () => {
    const source = await readFile(new URL('../src/' + file, import.meta.url), 'utf8');
    assert.ok(source.includes('width: ${dl?.percent ?? percent}%'));
    assert.ok(source.includes('p.downloadInfo?.percent ?? p.percent'));
    assert.ok(source.includes("track.setAttribute('aria-valuenow', String(value))"));
    assert.ok(source.indexOf('<span>Server Engine Binary</span>') < source.indexOf('<span>Java Runtime</span>'));
    assert.ok(!source.includes('Future starts will be instant'));
  });
}
