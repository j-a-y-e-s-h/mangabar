import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { newerStableRelease, isStandaloneServerUpdateQuery, createUpgradeSnapshot, needsUpgradeSnapshot, recordEngineVersion } from '../src/managedUpdates.ts';

const release = {tag_name:'v0.2.5', draft:false, prerelease:false, assets:[{name:'mangabar-0.2.5.vsix',size:123}]};
test('only newer stable published VSIX releases notify', () => {
  assert.equal(newerStableRelease('0.2.4',release),'0.2.5');
  for (const item of [{...release,draft:true},{...release,prerelease:true},{...release,assets:[]},{...release,tag_name:'v0.2.5-beta'}]) assert.equal(newerStableRelease('0.2.4',item),null);
  assert.equal(newerStableRelease('0.2.5',release),null);
  assert.equal(newerStableRelease('0.3.0',release),null);
});
test('only standalone upstream update check is redirected', () => {
  const query = 'query CHECK_FOR_SERVER_UPDATES { checkForServerUpdates { channel tag url __typename } }';
  assert.equal(isStandaloneServerUpdateQuery(JSON.stringify({query,operationName:'CHECK_FOR_SERVER_UPDATES',variables:{}})),true);
  for (const other of ['{ aboutServer { version } }','{checkForServerUpdates{channel tag url} aboutServer{version}}','mutation { updateWebUI { __typename } }']) assert.equal(isStandaloneServerUpdateQuery(JSON.stringify({query:other})),false);
  assert.equal(isStandaloneServerUpdateQuery(JSON.stringify([{query}])),false);
  assert.equal(isStandaloneServerUpdateQuery('broken JSON'),false);
});
test('snapshots preserve existing data and separate downloads, and marker prevents duplicate backups', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'mangabar-snapshot-test-'));
  try {
    const data = path.join(root,'data'), downloads = path.join(root,'downloads');
    await fs.mkdir(data); await fs.mkdir(downloads);
    await fs.writeFile(path.join(data,'server.conf'),'original');
    await fs.writeFile(path.join(downloads,'page.txt'),'chapter');
    assert.equal(await needsUpgradeSnapshot(data,'v2.4.2373'),true);
    const snapshot = await createUpgradeSnapshot(data,downloads);
    assert.equal(await fs.readFile(path.join(snapshot,'data','server.conf'),'utf8'),'original');
    assert.equal(await fs.readFile(path.join(snapshot,'downloads','page.txt'),'utf8'),'chapter');
    await recordEngineVersion(data,'v2.4.2373');
    assert.equal(await needsUpgradeSnapshot(data,'v2.4.2373'),false);
    assert.equal(await needsUpgradeSnapshot(data,'v2.4.9999'),true);
    await assert.rejects(createUpgradeSnapshot(data,root),/contains/);
    assert.equal(await fs.readFile(path.join(data,'server.conf'),'utf8'),'original');
  } finally { await fs.rm(root,{recursive:true,force:true}); }
});
