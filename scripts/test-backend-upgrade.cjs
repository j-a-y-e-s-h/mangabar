// Runs only in a disposable CI runner. VS Code API is stubbed; Java, the
// actual extension server manager, HTTP proxy and database are real.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const Module = require('node:module');
const { buildSync } = require('esbuild');
const { createHash } = require('node:crypto');

const root = path.resolve(__dirname, '..');
const baseline = path.resolve(process.argv[2]);
const releaseJar = path.resolve(process.argv[3]);
const releaseFiles = path.resolve(process.argv[4]);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mangabar-upgrade-'));
const data = path.join(tmp, 'data');
const downloads = path.join(tmp, 'downloads');
const settings = { dataDirectory: data, downloadDirectory: downloads, idleSleepTimeout: 0 };
let prompts = 0;
class Emitter {
  constructor() { this.event = () => ({dispose(){}}); }
  fire() {}
  dispose() {}
}
const mock = {
  EventEmitter: Emitter, ProgressLocation: {Notification: 15},
  workspace: {workspaceFolders: [], getConfiguration: () => ({get: (key, fallback) => settings[key] ?? fallback})},
  window: {
    createOutputChannel: () => ({append: s => process.stdout.write(s), appendLine: console.log, show(){}, dispose(){}}),
    showInformationMessage: async (...args) => { prompts++; return args.includes('Back up and start') ? 'Back up and start' : 'Download & Setup'; },
    showErrorMessage: async message => { console.error(message); },
    withProgress: async (_options, fn) => fn({report(){}}),
  }
};
const originalLoad = Module._load;
Module._load = function(name, ...args) {
  return name === 'vscode' ? mock : originalLoad.call(this, name, ...args);
};
async function getPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
function loadManager(source, label) {
  const file = path.join(tmp, label + '.cjs');
  buildSync({entryPoints:[path.join(source, 'src/serverManager.ts')], outfile:file,
    platform:'node', target:'node20', format:'cjs', bundle:true, external:['vscode']});
  return require(file).ServerManager;
}
async function check(manager) {
  const base = manager.getServerUrl();
  assert.equal(manager.getState(), 'RUNNING');
  const html = await fetch(base + '/', {signal:AbortSignal.timeout(10000)});
  assert.equal(html.status, 200);
  assert.match(await html.text(), /<html|<!doctype|<div id="root">/i);
  const js = await fetch(base + '/__mangabar_enhancer.js', {signal:AbortSignal.timeout(10000)});
  assert.equal(js.status, 200);
  assert.match(await js.text(), /isExcludedFromScrubbing/);
  const gql = await fetch(base + '/api/graphql', {method:'POST', headers:{'Content-Type':'application/json'},
    body:JSON.stringify({query:'{ mangas(condition: { inLibrary: true }) { nodes { id title } } }'}),
    signal:AbortSignal.timeout(15000)});
  assert.equal(gql.status, 200);
  const result = await gql.json();
  assert.ok(!result.errors?.length, JSON.stringify(result.errors));
  assert.ok(Array.isArray(result.data?.mangas?.nodes));
  return result.data.mangas.nodes;
}
async function run() {
  assert.equal(createHash('sha256').update(fs.readFileSync(releaseJar)).digest('hex'),
    'af9feb20af9d7ebe9e30769e6c6ebc7fc7ab1c447388d42e0280b1da5fe07bfd');
  const baselineRoot = path.join(tmp, 'old-extension');
  const candidateRoot = path.join(tmp, 'new-extension');
  for (const dir of [baselineRoot, candidateRoot]) {
    fs.mkdirSync(path.join(dir,'bin'), {recursive:true});
    fs.cpSync(path.join(root,'media'), path.join(dir,'media'), {recursive:true});
  }
  // Reuse the exact published JAR and baseline's shipped hotfix classes, if any.
  fs.copyFileSync(releaseJar, path.join(baselineRoot,'bin','mangabar-server.jar'));
  const oldClasses = path.join(releaseFiles, 'extension', 'bin', 'classes');
  if (fs.existsSync(oldClasses)) fs.cpSync(oldClasses, path.join(baselineRoot,'bin','classes'), {recursive:true});
  assert.ok(fs.existsSync(oldClasses), 'Published baseline hotfix classes missing');
  // Deliberately leave a stale binary and old hotfix classes in the candidate to prove they are not used.
  fs.copyFileSync(releaseJar, path.join(candidateRoot,'bin','mangabar-server.jar'));
  fs.cpSync(oldClasses, path.join(candidateRoot,'bin','classes'), {recursive:true});
  // Candidate fresh setup will download through its actual pinned installer.
  const Old = loadManager(baseline, 'baseline');
  const New = loadManager(root, 'candidate');
  settings.serverPort = await getPort();
  let manager;
  try {
    manager = new Old({extensionPath:baselineRoot});
    assert.ok(await manager.startServer(), 'Baseline startup failed');
    const expected = await check(manager);
    await manager.stopServer();
    assert.equal(manager.getState(), 'STOPPED');
    const marker = path.join(downloads,'upgrade-test-marker.txt');
    fs.writeFileSync(marker,'preserve me');
    manager = new New({extensionPath:candidateRoot});
    const progressEvents = [];
    const originalProgress = manager.setStartupProgress.bind(manager);
    manager.setStartupProgress = (...args) => { progressEvents.push(args); originalProgress(...args); };
    assert.ok(await manager.startServer(), 'Candidate startup failed');
    assert.ok(progressEvents.some(p => p[0] === 1 && p[1] === 'Verifying Server Engine'));
    assert.ok(progressEvents.some(p => p[0] === 2 && p[1] === 'Resolving Java Runtime'));
    assert.ok(progressEvents.some(p => p[0] === 1 && p[4]?.percent === 100 && p[1] === 'Verifying Server Download'));
    assert.deepEqual(await check(manager), expected);
    assert.equal(fs.readFileSync(marker,'utf8'),'preserve me');
    const newJar = path.join(candidateRoot,'bin','mangabar-server-v2.4.2373.jar');
    assert.equal(createHash('sha256').update(fs.readFileSync(newJar)).digest('hex'), 'dd05d523cc785b7acf90c9feac0bc84c53d5fb3af5ab2a33653646e2076e5217');
    assert.equal(createHash('sha256').update(fs.readFileSync(path.join(candidateRoot,'bin','mangabar-server.jar'))).digest('hex'), 'af9feb20af9d7ebe9e30769e6c6ebc7fc7ab1c447388d42e0280b1da5fe07bfd');
    const gqlVersion = await fetch(manager.getServerUrl() + '/api/graphql', {
      method: 'POST', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({query: '{ aboutServer { version } extensionStores { nodes { indexUrl name } } }'}),
      signal: AbortSignal.timeout(15000),
    });
    assert.equal(gqlVersion.status, 200);
    const info = await gqlVersion.json();
    assert.ok(!info.errors?.length, JSON.stringify(info.errors));
    assert.equal(info.data.aboutServer.version.replace(/^v/, ''), '2.4.2373');
    // Store synchronization is asynchronous; require the actual migrated source to load.
    let stores = info.data.extensionStores.nodes;
    for (let attempt = 0; attempt < 30 && !stores.some(s => s.indexUrl.includes('keiyoushi/extensions') && s.indexUrl.endsWith('/index.pb')); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      const res = await fetch(manager.getServerUrl() + '/api/graphql', {
        method: 'POST', headers: {'Content-Type':'application/json'},
        body: JSON.stringify({query:'{ extensionStores { nodes { indexUrl name } } }'}),
        signal: AbortSignal.timeout(10000),
      });
      const data = await res.json();
      assert.ok(!data.errors?.length, JSON.stringify(data.errors));
      stores = data.data.extensionStores.nodes;
    }
    assert.ok(stores.some(s => s.indexUrl.includes('keiyoushi/extensions') && s.indexUrl.endsWith('/index.pb')), 'Updated source store did not load');
    console.log('PASS: backend version and migrated extension store', stores.map(s => s.name));
    const managedCheck = await fetch(manager.getServerUrl() + '/api/graphql', {
      method: 'POST', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({operationName:'CHECK_FOR_SERVER_UPDATES', query:'query CHECK_FOR_SERVER_UPDATES { checkForServerUpdates { channel tag url __typename } }', variables:{}}),
    });
    const managedData = await managedCheck.json();
    assert.equal(managedData.extensions.managedBy, 'MangaBar release channel');
    assert.deepEqual(managedData.data.checkForServerUpdates, []);
    const snapshots = fs.readdirSync(data + '.mangabar-backups').filter(name => name.startsWith('snapshot-'));
    assert.equal(snapshots.length, 1);
    assert.equal(fs.readFileSync(path.join(data + '.mangabar-backups', snapshots[0], 'downloads', 'upgrade-test-marker.txt'), 'utf8'), 'preserve me');
    assert.equal(fs.readFileSync(path.join(data, '.mangabar-engine-version'), 'utf8').trim(), 'v2.4.2373');
    const before = prompts;
    assert.ok(await manager.restartServer(), 'Candidate restart failed');
    assert.deepEqual(await check(manager), expected);
    assert.equal(prompts,before,'Restart asked to download the engine again');
    assert.equal(fs.readFileSync(marker,'utf8'),'preserve me');
    await manager.stopServer();
    manager = new Old({extensionPath:baselineRoot});
    assert.ok(await manager.startServer(), 'Baseline rollback startup failed');
    assert.deepEqual(await check(manager), expected);
    assert.equal(fs.readFileSync(marker,'utf8'),'preserve me');
    console.log('PASS: baseline, fresh candidate, candidate restart, rollback, proxy, library query and data marker.');
  } finally {
    if (manager) await manager.stopServer();
  }
}
run().then(()=>{fs.rmSync(tmp,{recursive:true,force:true}); process.exit(0);},e=>{console.error(e);process.exit(1);});
