// Run with node --test tests/media-stack.test.cjs. Needs sh, curl and jq.
// Runs the real media-stack helper against fake Radarr, Sonarr, Prowlarr, qBittorrent, aria2 and Seerr
// servers on their usual loopback ports, with its files in a temporary folder.
const {test, before, after} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const {spawn, spawnSync} = require('node:child_process');

const SCRIPT = path.resolve('app/src/main/assets/media-stack.sh');
const catalog = JSON.parse(fs.readFileSync('app/src/main/assets/apps.json', 'utf8'));
const script = fs.readFileSync(SCRIPT, 'utf8');

const KEYS = {radarr: 'r'.repeat(32), sonarr: 's'.repeat(32), prowlarr: 'p'.repeat(32), seerr: 'e'.repeat(32)};
const field = (name, value = '') => ({name, value});
// Shaped like the real schema endpoints: a list of providers with their default fields.
const SCHEMAS = {
  proxy: [
    {implementation: 'Http', name: '', tags: [], fields: [field('host'), field('port', 8080)]},
    {implementation: 'FlareSolverr', name: '', tags: [], fields: [field('host', 'http://localhost:8191/'), field('requestTimeout', 60)]},
  ],
  qbt: cat => [
    {implementation: 'Transmission', name: '', fields: [field('host', 'localhost'), field('port', 9091)]},
    {implementation: 'QBittorrent', name: '', enable: false, protocol: 'torrent', priority: 1, tags: [],
      fields: [field('host', 'localhost'), field('port', 8080), field('useSsl', false), field('urlBase'),
        field('username'), field('password'), field(cat, 'default'), field('initialState', 0)]},
    {implementation: 'Aria2', name: '', enable: false, protocol: 'torrent', priority: 1, tags: [],
      fields: [field('host', 'localhost'), field('port', 6800), field('rpcPath', '/rpc'), field('useSsl', false),
        field('secretToken'), field('directory')]},
  ],
  apps: [
    {implementation: 'Radarr', name: '', syncLevel: 'addOnly', tags: [], fields: [field('prowlarrUrl'), field('baseUrl'), field('apiKey'), field('syncCategories', [2000])]},
    {implementation: 'Sonarr', name: '', syncLevel: 'addOnly', tags: [], fields: [field('prowlarrUrl'), field('baseUrl'), field('apiKey'), field('syncCategories', [5000])]},
  ],
};

function arr(app, ver, category, store) {
  return (req, body) => {
    if (req.headers['x-api-key'] !== KEYS[app]) return [401, {}];
    let reqUrl = req.url;
    if (store.urlBase) {
      if (!reqUrl.startsWith(`${store.urlBase}/`)) return [302, {}];
      reqUrl = reqUrl.slice(store.urlBase.length);
    }
    const p = reqUrl.replace(`/api/${ver}`, '');
    const list = p.split('?')[0];
    if (p === '/system/status') return [200, {version: '1'}];
    if (p === '/config/host' && req.method === 'GET') {
      return [200, store.hostConfig ?? {bindAddress: '127.0.0.1', authenticationMethod: 'none', username: '', password: ''}];
    }
    if (p === '/system/restart' && req.method === 'POST') {
      if (store.failRestart) {
        store.failedRestarts = (store.failedRestarts || 0) + 1;
        return [500, {error: 'restart failed'}];
      }
      store.restarts = (store.restarts || 0) + 1;
      if (store.onRestart) store.onRestart();
      return [200, {restarting: true}];
    }
    if (p === '/downloadclient/schema') return [200, SCHEMAS.qbt(category)];
    if (p === '/applications/schema') return [200, SCHEMAS.apps];
    if (p === '/indexerproxy/schema') return [200, SCHEMAS.proxy];
    if (list === '/tag') {
      store['/tag'] ??= [];
      if (req.method === 'GET') return [200, store['/tag']];
      const tag = {id: store['/tag'].length + 7, label: body.label};
      store['/tag'].push(tag);
      return [201, tag];
    }
    if (list === '/indexer' && req.method === 'GET') return [200, store.indexers ?? []];
    if (list === '/indexer/bulk' && req.method === 'PUT') {
      store.bulkCalls = (store.bulkCalls || 0) + 1;
      store.lastBulk = body;
      for (const i of store.indexers ?? []) if (body.ids.includes(i.id) && body.applyTags === 'add') i.tags = [...new Set([...(i.tags || []), ...body.tags])];
      return [202, []];
    }
    if (p === '/qualityprofile') return [200, [{id: 1, name: 'Any'}, {id: 4, name: 'HD-1080p'}]];
    if (['/downloadclient', '/rootfolder', '/applications', '/indexerproxy'].includes(list)) {
      store[list] ??= [];
      if (req.method === 'GET') return [200, store[list]];
      store[list].push({...body, query: p.split('?')[1] || ''});
      return [201, body];
    }
    return [404, {}];
  };
}

let root, servers = [], seerrDown = false, aria2Calls = 0;
const ARIA2_SECRET = 'a'.repeat(32);
const stores = {radarr: {}, sonarr: {}, prowlarr: {}, seerr: {radarr: [], sonarr: []}};

function serve(port, handler) {
  return new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => {
      let data = '';
      req.on('data', c => data += c);
      req.on('end', () => {
        const [status, out] = handler(req, data ? JSON.parse(data) : null);
        res.writeHead(status, {'Content-Type': 'application/json'});
        res.end(JSON.stringify(out));
      });
    });
    s.on('error', reject);
    s.listen(port, '127.0.0.1', () => { servers.push(s); resolve(); });
  });
}

function run(args, ms = 20000) {
  return new Promise(resolve => {
    // Its own process group, so a timeout also stops the helper's background sleeps.
    const child = spawn('sh', [SCRIPT, ...args], {env: {...process.env, MEDIA_STACK_ROOT: root}, detached: true});
    let out = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => out += d);
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, ms);
    child.on('close', code => { clearTimeout(timer); resolve({code, out}); });
  });
}

function install(app, title) {
  fs.mkdirSync(path.join(root, 'opt', title), {recursive: true});
  fs.writeFileSync(path.join(root, 'opt', title, title), '#!/bin/sh\n', {mode: 0o755});
  fs.writeFileSync(path.join(root, 'opt', title, `${title}.dll`), '');
  fs.mkdirSync(path.join(root, 'var/lib', app), {recursive: true});
  fs.writeFileSync(path.join(root, 'var/lib', app, 'config.xml'), `<Config>\n  <Port>1</Port>\n  <ApiKey>${KEYS[app]}</ApiKey>\n</Config>\n`);
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-'));
  for (const bin of ['qbittorrent-nox', 'jellyfin']) {
    fs.mkdirSync(path.join(root, 'usr/bin'), {recursive: true});
    fs.writeFileSync(path.join(root, 'usr/bin', bin), '#!/bin/sh\n', {mode: 0o755});
  }
  install('radarr', 'Radarr');
  install('sonarr', 'Sonarr');
  install('prowlarr', 'Prowlarr');
  await serve(7878, arr('radarr', 'v3', 'movieCategory', stores.radarr));
  await serve(8989, arr('sonarr', 'v3', 'tvCategory', stores.sonarr));
  await serve(9696, arr('prowlarr', 'v1', 'category', stores.prowlarr));
  await serve(8081, req => req.url === '/api/v2/app/version' ? [200, 'v5.2.1'] : [404, {}]);
  // aria2's JSON-RPC: answers only with the secret from its config file.
  await serve(6800, (req, body) => {
    aria2Calls++;
    if (req.url !== '/jsonrpc' || body?.method !== 'aria2.getVersion') return [404, {}];
    if (body.params?.[0] !== `token:${ARIA2_SECRET}`) return [400, {error: {code: 1, message: 'Unauthorized'}}];
    return [200, {id: body.id, jsonrpc: '2.0', result: {version: '1.37.0'}}];
  });
  await serve(5055, (req, body) => {
    if (req.url === '/api/v1/settings/public') return [200, {initialized: true}];
    if (seerrDown) return [500, {message: 'database is locked'}];
    if (req.headers['x-api-key'] !== KEYS.seerr) return [403, {}];
    const kind = req.url.replace('/api/v1/settings/', '');
    if (!(kind in stores.seerr)) return [404, {}];
    if (req.method === 'GET') return [200, stores.seerr[kind]];
    stores.seerr[kind].push(body);
    return [200, body];
  });
});

after(() => {
  for (const s of servers) s.close();
  fs.rmSync(root, {recursive: true, force: true});
});

const fieldOf = (item, name) => item.fields.find(f => f.name === name)?.value;

test('link connects Radarr and Sonarr to qBittorrent and their library folders', async () => {
  const {code, out} = await run(['link']);
  assert.equal(code, 0, out);
  for (const [app, cat, value, folder] of [['radarr', 'movieCategory', 'radarr', '/media/Movies'], ['sonarr', 'tvCategory', 'tv-sonarr', '/media/Shows']]) {
    const [client] = stores[app]['/downloadclient'];
    assert.equal(client.implementation, 'QBittorrent');
    assert.equal(client.name, 'qBittorrent');
    assert.equal(client.enable, true);
    assert.equal(client.query, 'forceSave=true');
    assert.equal(fieldOf(client, 'host'), '127.0.0.1');
    assert.equal(fieldOf(client, 'port'), 8081);
    assert.equal(fieldOf(client, cat), value);
    assert.equal(fieldOf(client, 'initialState'), 0, 'fields the helper does not set keep their defaults');
    assert.deepEqual(stores[app]['/rootfolder'].map(r => r.path), [folder]);
    assert.ok(fs.existsSync(path.join(root, folder)), `${folder} is created`);
  }
});

test('link gives Prowlarr both apps with their API keys and full sync', async () => {
  const apps = stores.prowlarr['/applications'];
  assert.deepEqual(apps.map(a => a.name), ['Radarr', 'Sonarr']);
  for (const [a, port, app] of [[apps[0], 7878, 'radarr'], [apps[1], 8989, 'sonarr']]) {
    assert.equal(a.syncLevel, 'fullSync');
    assert.equal(fieldOf(a, 'prowlarrUrl'), 'http://127.0.0.1:9696');
    assert.equal(fieldOf(a, 'baseUrl'), `http://127.0.0.1:${port}`);
    assert.equal(fieldOf(a, 'apiKey'), KEYS[app]);
  }
  assert.equal(fieldOf(stores.prowlarr['/downloadclient'][0], 'category'), 'prowlarr');
});

test('link adds Movies and Shows libraries to Jellyfin', () => {
  for (const [name, type] of [['Movies', 'movies'], ['Shows', 'tvshows']]) {
    const dir = path.join(root, 'var/lib/jellyfin/root/default', name);
    assert.equal(fs.readFileSync(path.join(dir, `${name}.mblink`), 'utf8'), `/media/${name}`);
    assert.ok(fs.existsSync(path.join(dir, `${type}.collection`)));
    assert.match(fs.readFileSync(path.join(dir, 'options.xml'), 'utf8'), new RegExp(`<Path>/media/${name}</Path>`));
  }
});

test('running link again changes nothing, and removed connections stay removed', async () => {
  stores.radarr['/rootfolder'].length = 0; // the user deleted Radarr's root folder
  stores.prowlarr['/applications'].pop(); // and Sonarr in Prowlarr
  const before = JSON.stringify([stores.radarr, stores.sonarr, stores.prowlarr]);
  fs.rmSync(path.join(root, 'var/lib/jellyfin/root/default/Shows'), {recursive: true});
  const {code} = await run(['link']);
  assert.equal(code, 0);
  assert.equal(JSON.stringify([stores.radarr, stores.sonarr, stores.prowlarr]), before);
  assert.ok(!fs.existsSync(path.join(root, 'var/lib/jellyfin/root/default/Shows')), 'a library removed in Jellyfin is not recreated');
});

test('passes started at the same moment add each connection once', async () => {
  for (const app of ['radarr', 'sonarr', 'prowlarr']) {
    for (const k of Object.keys(stores[app])) stores[app][k].length = 0;
    for (const f of fs.readdirSync(path.join(root, 'var/lib', app))) if (f.startsWith('.homedroid-linked-')) fs.rmSync(path.join(root, 'var/lib', app, f));
  }
  const runs = await Promise.all([run(['link']), run(['link']), run(['link'])]);
  for (const r of runs) assert.equal(r.code, 0, r.out);
  assert.equal(stores.radarr['/downloadclient'].length, 1);
  assert.equal(stores.sonarr['/rootfolder'].length, 1);
  assert.equal(stores.prowlarr['/applications'].length, 2);
});

test('aria2 is left alone until it is installed, then added beside qBittorrent', async () => {
  aria2Calls = 0;
  await run(['link']);
  assert.equal(aria2Calls, 0, 'no aria2c binary, no RPC call');
  for (const app of ['radarr', 'sonarr', 'prowlarr']) {
    assert.deepEqual(stores[app]['/downloadclient'].map(c => c.name), ['qBittorrent']);
  }

  fs.writeFileSync(path.join(root, 'usr/bin/aria2c'), '#!/bin/sh\n', {mode: 0o755});
  fs.mkdirSync(path.join(root, 'var/lib/aria2'), {recursive: true});
  fs.writeFileSync(path.join(root, 'var/lib/aria2/aria2.conf'), `dir=/media/Downloads\nrpc-secret=${ARIA2_SECRET}\n`);
  const {code, out} = await run(['link']);
  assert.equal(code, 0, out);
  for (const app of ['radarr', 'sonarr', 'prowlarr']) {
    const clients = stores[app]['/downloadclient'];
    assert.deepEqual(clients.map(c => c.name), ['qBittorrent', 'aria2'], app);
    const aria2 = clients[1];
    assert.equal(aria2.implementation, 'Aria2');
    assert.equal(aria2.enable, true);
    assert.equal(aria2.query, 'forceSave=true');
    assert.equal(fieldOf(aria2, 'host'), '127.0.0.1');
    assert.equal(fieldOf(aria2, 'port'), 6800);
    assert.equal(fieldOf(aria2, 'rpcPath'), '/rpc');
    assert.equal(fieldOf(aria2, 'secretToken'), ARIA2_SECRET);
    assert.ok(fs.existsSync(path.join(root, 'var/lib', app, '.homedroid-linked-aria2')));
  }

  const before = JSON.stringify([stores.radarr, stores.sonarr, stores.prowlarr]);
  await run(['link']);
  assert.equal(JSON.stringify([stores.radarr, stores.sonarr, stores.prowlarr]), before, 'added once');
});

test('the aria2 module is set up like the other torrent client', () => {
  const app = catalog.find(a => a.id === 'aria2');
  assert.equal(app.port, 6800);
  assert.equal(app.storage.shared, 'Media', 'aria2 shares the media library with Jellyfin');
  assert.deepEqual(app.run, ['/usr/local/bin/homedroid-aria2']);
  assert.match(app.install, /^dir=\/media\/Downloads$/m);
  assert.match(app.install, /^rpc-listen-port=6800$/m);
  assert.match(app.install, /^rpc-secret=\$secret$/m);
  assert.match(app.install, /echo "RPC secret: /);
  assert.ok(new RegExp(app.notice.pattern).test('RPC secret: 0123abcd'), 'the notice finds the secret in the log');
  // Jellyfin's Downloads library appears with either torrent client, whichever is installed last.
  for (const id of ['jellyfin', 'qbittorrent', 'aria2']) {
    assert.match(catalog.find(a => a.id === id).install, /\{ \[ -x \/usr\/bin\/qbittorrent-nox \] \|\| \[ -x \/usr\/bin\/aria2c \]; \}/, id);
  }
});

test('the Cloudflare solver is added to Prowlarr only once it answers', async () => {
  const none = await run(['link']);
  assert.equal(none.code, 0, none.out);
  assert.equal(stores.prowlarr['/indexerproxy']?.length ?? 0, 0, 'not answering: nothing to connect');
  assert.ok(!fs.existsSync(path.join(root, 'var/lib/prowlarr/.homedroid-linked-flaresolverr')), 'and not recorded as done');

  await serve(8191, req => req.url === '/health' ? [200, {status: 'ok'}] : [404, {}]);
  const {code, out} = await run(['link']);
  assert.equal(code, 0, out);
  const [proxy] = stores.prowlarr['/indexerproxy'];
  assert.equal(proxy.implementation, 'FlareSolverr');
  assert.equal(proxy.name, 'FlareSolverr');
  assert.equal(fieldOf(proxy, 'host'), 'http://127.0.0.1:8191/');
  assert.equal(fieldOf(proxy, 'requestTimeout'), 60, 'fields the helper does not set keep their defaults');
  assert.equal(proxy.query, 'forceSave=true');
  const [tag] = stores.prowlarr['/tag'];
  assert.equal(tag.label, 'flaresolverr');
  assert.deepEqual(proxy.tags, [tag.id], 'only indexers with the same tag go through it');
});

test('a removed FlareSolverr proxy stays removed, and an existing flaresolverr tag is reused', async () => {
  stores.prowlarr['/indexerproxy'].length = 0;
  await run(['link']);
  assert.equal(stores.prowlarr['/indexerproxy'].length, 0);

  fs.rmSync(path.join(root, 'var/lib/prowlarr/.homedroid-linked-flaresolverr'));
  await run(['link']);
  assert.equal(stores.prowlarr['/indexerproxy'].length, 1);
  assert.equal(stores.prowlarr['/tag'].length, 1, 'the tag is not created twice');
  assert.deepEqual(stores.prowlarr['/indexerproxy'][0].tags, [stores.prowlarr['/tag'][0].id]);
});

test('every indexer gets the flaresolverr tag once, keeping its other tags, and a removed tag stays removed', async () => {
  const p = stores.prowlarr, tag = p['/tag'][0].id;
  p.indexers = [{id: 1, name: 'A', tags: []}, {id: 2, name: 'B', tags: [5]}, {id: 3, name: 'C'}];
  p.bulkCalls = 0;
  const {code, out} = await run(['link']);
  assert.equal(code, 0, out);
  assert.equal(p.bulkCalls, 1, 'one call for all of them');
  assert.deepEqual({ids: p.lastBulk.ids, tags: p.lastBulk.tags, applyTags: p.lastBulk.applyTags}, {ids: [1, 2, 3], tags: [tag], applyTags: 'add'});
  assert.deepEqual(p.indexers.map(i => i.tags), [[tag], [5, tag], [tag]], 'tags the indexer already had are kept');

  await run(['link']);
  assert.equal(p.bulkCalls, 1, 'nothing more to do on the next pass');

  p.indexers[0].tags = []; // the user takes the tag off indexer 1 ...
  p.indexers.push({id: 4, name: 'D', tags: []}); // ... and adds a new indexer
  await run(['link']);
  assert.equal(p.bulkCalls, 2);
  assert.deepEqual(p.lastBulk.ids, [4], 'only the new indexer is tagged');
  assert.deepEqual(p.indexers[0].tags, [], 'a tag the user removed is not put back');
  assert.match(fs.readFileSync(path.join(root, 'var/lib/prowlarr/.homedroid-tagged-indexers'), 'utf8'), /^1\n2\n3\n4\n$/);
});

test('the quick tag pass tags a new indexer on its own, and Prowlarr runs it every few seconds', async () => {
  const p = stores.prowlarr;
  const calls = p.bulkCalls;
  p.indexers.push({id: 9, name: 'New', tags: []});
  const {code, out} = await run(['tag']);
  assert.equal(code, 0, out);
  assert.equal(p.bulkCalls, calls + 1);
  assert.deepEqual(p.lastBulk.ids, [9]);
  assert.deepEqual(p.indexers.at(-1).tags, [p['/tag'][0].id]);
  assert.equal(p['/applications']?.length ?? 0, 2, 'the quick pass changes nothing else');
  assert.match(script, /if \[ "\$app" = prowlarr \]; then \( wait_up "\$app" && while :; do tag_pass; sleep 15; done \) & fi/, 'Prowlarr starts the quick pass');
  p.indexers.length = 0;
});

test('indexers are not tagged when the proxy is gone', async () => {
  const p = stores.prowlarr;
  const calls = p.bulkCalls;
  p['/indexerproxy'].length = 0; // the user deleted the proxy
  p.indexers.push({id: 5, name: 'E', tags: []});
  await run(['link']);
  assert.equal(p.bulkCalls, calls);
  assert.deepEqual(p.indexers.at(-1).tags, []);
  p['/indexerproxy'].push({name: 'FlareSolverr'}); // put it back for the tests that follow
  p.indexers.length = 0;
});

test('a Seerr error is not taken for "already connected"', async () => {
  fs.mkdirSync(path.join(root, 'var/lib/seerr'), {recursive: true});
  fs.writeFileSync(path.join(root, 'var/lib/seerr/settings.json'), JSON.stringify({main: {apiKey: KEYS.seerr}}));
  seerrDown = true;
  await run(['seerr-link'], 1500);
  seerrDown = false;
  assert.ok(!fs.existsSync(path.join(root, 'var/lib/seerr/.homedroid-linked-radarr')));
  assert.equal(stores.seerr.radarr.length, 0);
});

test('Seerr gets Radarr and Sonarr with the HD-1080p profile once set up', async () => {
  fs.mkdirSync(path.join(root, 'var/lib/seerr'), {recursive: true});
  fs.writeFileSync(path.join(root, 'var/lib/seerr/settings.json'), JSON.stringify({main: {apiKey: KEYS.seerr}}));
  // seerr-link keeps running after it is done; stop it once both are added.
  const done = run(['seerr-link'], 5000);
  for (let i = 0; i < 100 && stores.seerr.sonarr.length === 0; i++) await new Promise(r => setTimeout(r, 100));
  const [radarr] = stores.seerr.radarr, [sonarr] = stores.seerr.sonarr;
  assert.equal(radarr.hostname, '127.0.0.1');
  assert.equal(radarr.port, 7878);
  assert.equal(radarr.apiKey, KEYS.radarr);
  assert.equal(radarr.activeProfileId, 4);
  assert.equal(radarr.activeProfileName, 'HD-1080p');
  assert.equal(radarr.activeDirectory, '/media/Movies');
  assert.equal(sonarr.port, 8989);
  assert.equal(sonarr.activeDirectory, '/media/Shows');
  assert.equal(sonarr.isDefault, true);
  assert.ok(fs.existsSync(path.join(root, 'var/lib/seerr/.homedroid-linked-radarr')));
  await done;
});

test('keys lists every API key', async () => {
  const {out} = await run(['keys']);
  for (const k of Object.values(KEYS)) assert.match(out, new RegExp(k));
});

test('every CPU an app is offered on has a pinned build', () => {
  const builds = [...script.matchAll(/^ {2}(\w+)\/(\w+)\)\s+v=[\d.]+; echo "(\S+) ([0-9a-f]{64})"/gm)];
  const arch = {arm64: 'aarch64', arm: 'armv7', amd64: 'x86_64'};
  for (const id of ['prowlarr', 'radarr', 'sonarr']) {
    const app = catalog.find(a => a.id === id);
    const arches = app.arches?.length ? app.arches : Object.keys(arch);
    for (const a of arches) assert.ok(builds.some(b => b[1] === id && b[2] === arch[a]), `${id} on ${a}`);
    assert.deepEqual(app.run, ['/usr/local/lib/homedroid/media-stack', 'run', id]);
    assert.equal(app.storage.shared, 'Media', `${id} shares the media library with Jellyfin and qBittorrent`);
  }
  for (const b of builds) assert.match(b[3], /^https:\/\/github\.com\/(Prowlarr|Radarr|Sonarr)\//);
});

test('app ports are unique and match the helper', () => {
  const ports = catalog.map(a => a.port);
  assert.equal(new Set(ports).size, ports.length);
  for (const [id, port] of [['prowlarr', 9696], ['radarr', 7878], ['sonarr', 8989], ['seerr', 5055], ['aria2', 6800]]) {
    assert.equal(catalog.find(a => a.id === id).port, port);
  }
});

test('the Cloudflare solver is an in-app module on the port the helper connects Prowlarr to', () => {
  assert.ok(!catalog.some(a => a.id === 'flaresolverr'), 'no second browser is installed in Alpine');
  assert.ok(script.includes('FLARE=http://127.0.0.1:8191'));
  const solverCore = fs.readFileSync('app/src/main/java/dev/homedroid/SolverCore.kt', 'utf8');
  assert.match(solverCore, /const val PORT = 8191/);
  const solver = fs.readFileSync('app/src/main/java/dev/homedroid/Solver.kt', 'utf8');
  assert.match(solver, /bindAddress = InetAddress\.getLoopbackAddress\(\)/, 'it listens on loopback only');
  assert.match(solver, /cf-connecting-ip/, 'tunnel traffic is refused');
  const dashboard = fs.readFileSync('app/src/main/java/dev/homedroid/Dashboard.kt', 'utf8');
  assert.match(dashboard, /put\("id", "solver"\)/);
  assert.match(dashboard, /if \(name == "solver"\) return Response\.json/, 'the Logs button has something to show');
  assert.match(solver, /note\("\$\{job\.method\} \$\{hostOf\(job\.url\)\}/, 'every request is logged, not only errors');
  assert.ok(!catalog.some(a => a.port === 8191), 'no app uses the solver port');
});

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function buildRestrictedBinDir(dir, include = []) {
  fs.mkdirSync(dir, {recursive: true});
  const cmds = ['sh', 'awk', 'curl', 'jq', 'flock', 'tr', 'grep', 'mv', 'rm', 'cat', 'head', 'sleep', 'mkdir', 'sed', 'touch', ...include];
  const pathDirs = (process.env.PATH || '').split(':').filter(Boolean);
  for (const cmd of cmds) {
    const found = pathDirs.map(d => path.join(d, cmd)).find(p => fs.existsSync(p));
    assert.ok(found, `required test binary ${cmd} on PATH`);
    fs.symlinkSync(found, path.join(dir, cmd));
  }
  return dir;
}

function createArrDb(dbPath, {users = 0} = {}) {
  const rows = [];
  for (let i = 1; i <= users; i++) {
    rows.push(`INSERT INTO Users (Identifier, Username, Password, Salt, Iterations) VALUES ('id-${i}', 'user${i}', 'hash${i}', 'salt${i}', 10000);`);
  }
  const sql = [
    'CREATE TABLE Users (Id INTEGER PRIMARY KEY, Identifier TEXT, Username TEXT, Password TEXT, Salt TEXT, Iterations INTEGER);',
    'CREATE TABLE Movies (Id INTEGER PRIMARY KEY, Title TEXT);',
    "INSERT INTO Movies (Title) VALUES ('Inception');",
    ...rows,
  ].join('\n');
  const res = spawnSync('sqlite3', [dbPath], {input: sql, encoding: 'utf8'});
  assert.equal(res.status, 0, `sqlite3 failed: ${res.stderr}`);
  return sha256File(dbPath);
}

function setupAppRoot(tmp, app, title, {xml, binaryScript = '#!/bin/sh\nsleep 30\n'} = {}) {
  const m = script.match(new RegExp(`^ {2}${app}/x86_64\\)\\s+v=[\\d.]+; echo "\\S+ ([0-9a-f]{64})"`, 'm'));
  assert.ok(m, `pinned x86_64 build for ${app}`);
  const optDir = path.join(tmp, 'opt', title);
  fs.mkdirSync(optDir, {recursive: true});
  fs.writeFileSync(path.join(optDir, '.homedroid-build'), m[1]);
  fs.writeFileSync(path.join(optDir, `${title}.dll`), '');
  fs.writeFileSync(path.join(optDir, title), binaryScript, {mode: 0o755});
  const varDir = path.join(tmp, 'var/lib', app);
  fs.mkdirSync(varDir, {recursive: true});
  if (xml !== undefined) {
    fs.writeFileSync(path.join(varDir, 'config.xml'), xml, {mode: 0o600});
  }
  return {optDir, varDir, configPath: path.join(varDir, 'config.xml'), markerPath: path.join(varDir, '.homedroid-lan-after-auth')};
}

function runWithEnv(args, env, ms = 15000) {
  return new Promise(resolve => {
    const child = spawn('sh', [SCRIPT, ...args], {env, detached: true});
    let out = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => out += d);
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, ms);
    child.on('close', code => { clearTimeout(timer); resolve({code, out}); });
  });
}

function spawnDetached(args, env) {
  const child = spawn('sh', [SCRIPT, ...args], {env, detached: true});
  let out = '';
  child.stdout.on('data', d => out += d);
  child.stderr.on('data', d => out += d);
  const closed = new Promise(resolve => child.on('close', code => resolve(code)));
  return {
    child,
    getOut: () => out,
    killAndWait: async () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      await closed;
    },
  };
}

async function waitFor(fn, ms = 8000, msg = 'condition timed out') {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.ok(fn(), typeof msg === 'function' ? msg() : msg);
}

test('first-install config.xml binds 127.0.0.1 and sets AuthenticationMethod to None', async () => {
  assert.match(script, /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
  assert.match(script, /<AuthenticationMethod>None<\/AuthenticationMethod>/);
  assert.match(script, /<AuthenticationRequired>Enabled<\/AuthenticationRequired>/);
  assert.doesNotMatch(script, /<BindAddress>\*<\/BindAddress>/);
  assert.doesNotMatch(script, /<AuthenticationMethod>(Forms|Basic)<\/AuthenticationMethod>/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-install-'));
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(binDir, {recursive: true});
  fs.writeFileSync(
    path.join(binDir, 'apk'),
    '#!/bin/sh\nif [ "$1" = "--print-arch" ]; then echo x86_64; fi\nexit 0\n',
    {mode: 0o755}
  );
  try {
    for (const [id, title, port] of [['prowlarr', 'Prowlarr', 9696], ['radarr', 'Radarr', 7878], ['sonarr', 'Sonarr', 8989]]) {
      const m = script.match(new RegExp(`^ {2}${id}/x86_64\\)\\s+v=[\\d.]+; echo "\\S+ ([0-9a-f]{64})"`, 'm'));
      assert.ok(m, `pinned x86_64 build for ${id}`);
      const optDir = path.join(tmp, 'opt', title);
      fs.mkdirSync(optDir, {recursive: true});
      fs.writeFileSync(path.join(optDir, '.homedroid-build'), m[1]);
      const res = await runWithEnv(['install', id], {...process.env, MEDIA_STACK_ROOT: tmp, PATH: `${binDir}:${process.env.PATH}`});
      assert.equal(res.code, 0, `${id} install failed: ${res.out}`);
      const configPath = path.join(tmp, 'var/lib', id, 'config.xml');
      const xml = fs.readFileSync(configPath, 'utf8');
      assert.match(xml, /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
      assert.match(xml, new RegExp(`<Port>${port}</Port>`));
      assert.match(xml, /<AuthenticationMethod>None<\/AuthenticationMethod>/);
      assert.match(xml, /<AuthenticationRequired>Enabled<\/AuthenticationRequired>/);
      assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(path.join(tmp, 'var/lib', id, '.homedroid-lan-after-auth'), 'utf8').trim(), '*');
    }
  } finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});

test('media-stack run locks down an unconfigured wildcard bind before launching the app binary', async () => {
  const apiKey = '0123456789abcdef0123456789abcdef';
  for (const [name, xmlIn] of [
    ['explicit wildcard', `<Config>\n  <BindAddress>*</BindAddress>\n  <Port>7878</Port>\n  <UrlBase>/movies</UrlBase>\n  <ApiKey>${apiKey}</ApiKey>\n  <AuthenticationMethod>None</AuthenticationMethod>\n</Config>\n`],
    ['missing BindAddress', `<Config>\n  <Port>7878</Port>\n  <UrlBase>/movies</UrlBase>\n  <ApiKey>${apiKey}</ApiKey>\n  <AuthenticationMethod>None</AuthenticationMethod>\n</Config>\n`],
  ]) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-lockdown-'));
    let proc;
    try {
      const seenPath = path.join(tmp, 'seen-at-launch.xml');
      const {markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {
        xml: xmlIn,
        binaryScript: `#!/bin/sh\ncp "$MEDIA_STACK_ROOT/var/lib/radarr/config.xml" "${seenPath}"\nexit 0\n`,
      });
      proc = spawnDetached(['run', 'radarr'], {
        ...process.env,
        MEDIA_STACK_ROOT: tmp,
        MEDIA_STACK_AUTH_POLL: '0.1',
      });
      await waitFor(() => fs.existsSync(seenPath), 5000, () => proc.getOut());
      const seen = fs.readFileSync(seenPath, 'utf8');
      assert.match(seen, /<BindAddress>127\.0\.0\.1<\/BindAddress>/, name);
      assert.match(seen, new RegExp(`<ApiKey>${apiKey}</ApiKey>`), name);
      assert.match(seen, /<UrlBase>\/movies<\/UrlBase>/, name);
      assert.equal(fs.readFileSync(markerPath, 'utf8').trim(), '*', name);
    } finally {
      if (proc) await proc.killAndWait();
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }
});

test('media-stack run promotes BindAddress to LAN after Forms or Oidc setup, while keeping External and manual BindAddress safe', async () => {
  const fastEnv = tmp => ({
    ...process.env,
    MEDIA_STACK_ROOT: tmp,
    MEDIA_STACK_AUTH_POLL: '0.1',
    MEDIA_STACK_RESTART_DELAY: '0',
    MEDIA_STACK_RESTART_WAIT: '0',
  });

  // 1. Forms (Radarr hashed password)
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-promote-forms-'));
    const prev = {hostConfig: stores.radarr.hostConfig, restarts: stores.radarr.restarts, onRestart: stores.radarr.onRestart};
    let proc;
    try {
      const {configPath, markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {
        xml: `<Config>\n  <BindAddress>127.0.0.1</BindAddress>\n  <Port>7878</Port>\n  <ApiKey>${KEYS.radarr}</ApiKey>\n  <AuthenticationMethod>None</AuthenticationMethod>\n</Config>\n`,
      });
      fs.writeFileSync(markerPath, '*\n', {mode: 0o600});
      stores.radarr.restarts = 0;
      stores.radarr.onRestart = null;
      stores.radarr.hostConfig = {bindAddress: '127.0.0.1', authenticationMethod: 'none', username: '', password: ''};

      proc = spawnDetached(['run', 'radarr'], fastEnv(tmp));
      await new Promise(r => setTimeout(r, 250));
      assert.match(fs.readFileSync(configPath, 'utf8'), /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
      assert.equal(stores.radarr.restarts, 0);

      // Forms selected without user credentials yet must not promote.
      stores.radarr.hostConfig = {bindAddress: '127.0.0.1', authenticationMethod: 'forms', username: '', password: ''};
      await new Promise(r => setTimeout(r, 250));
      assert.match(fs.readFileSync(configPath, 'utf8'), /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
      assert.equal(stores.radarr.restarts, 0);

      // User completes setup modal.
      fs.writeFileSync(configPath, `<Config>\n  <BindAddress>127.0.0.1</BindAddress>\n  <Port>7878</Port>\n  <ApiKey>${KEYS.radarr}</ApiKey>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n</Config>\n`, {mode: 0o600});
      stores.radarr.hostConfig = {bindAddress: '127.0.0.1', authenticationMethod: 'forms', username: 'admin', password: 'pbkdf2hash=='};
      await waitFor(
        () => (stores.radarr.restarts || 0) >= 1 && !fs.existsSync(markerPath) && proc.getOut().includes('Homedroid media stack: Radarr login is set and now reachable on your network.'),
        8000,
        () => proc.getOut()
      );

      const finalXml = fs.readFileSync(configPath, 'utf8');
      assert.match(finalXml, /<BindAddress>\*<\/BindAddress>/);
      assert.match(finalXml, new RegExp(`<ApiKey>${KEYS.radarr}</ApiKey>`));
      assert.equal(stores.radarr.restarts, 1);
    } finally {
      if (proc) await proc.killAndWait();
      Object.assign(stores.radarr, prev);
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }

  // 2. Sonarr v5 PrivateValue ("********") password placeholder
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-promote-sonarr-'));
    const prev = {hostConfig: stores.sonarr.hostConfig, restarts: stores.sonarr.restarts, onRestart: stores.sonarr.onRestart};
    let proc;
    try {
      const {varDir, configPath, markerPath} = setupAppRoot(tmp, 'sonarr', 'Sonarr', {
        xml: `<Config>\n  <BindAddress>127.0.0.1</BindAddress>\n  <Port>8989</Port>\n  <ApiKey>${KEYS.sonarr}</ApiKey>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n</Config>\n`,
      });
      createArrDb(path.join(varDir, 'sonarr.db'), {users: 1});
      fs.writeFileSync(markerPath, '*\n', {mode: 0o600});
      stores.sonarr.restarts = 0;
      stores.sonarr.onRestart = null;
      stores.sonarr.hostConfig = {bindAddress: '127.0.0.1', authenticationMethod: 'forms', username: 'admin', password: '********'};

      proc = spawnDetached(['run', 'sonarr'], fastEnv(tmp));
      await waitFor(
        () => (stores.sonarr.restarts || 0) >= 1 && !fs.existsSync(markerPath) && proc.getOut().includes('Sonarr login is set and now reachable on your network.'),
        8000,
        () => proc.getOut()
      );
      assert.match(fs.readFileSync(configPath, 'utf8'), /<BindAddress>\*<\/BindAddress>/);
      assert.equal(stores.sonarr.restarts, 1);
    } finally {
      if (proc) await proc.killAndWait();
      Object.assign(stores.sonarr, prev);
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }

  // 3. OIDC promotes to LAN
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-promote-oidc-'));
    const prev = {hostConfig: stores.radarr.hostConfig, restarts: stores.radarr.restarts, onRestart: stores.radarr.onRestart};
    let proc;
    try {
      const {configPath, markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {
        xml: `<Config>\n  <BindAddress>127.0.0.1</BindAddress>\n  <Port>7878</Port>\n  <ApiKey>${KEYS.radarr}</ApiKey>\n  <AuthenticationMethod>Oidc</AuthenticationMethod>\n</Config>\n`,
      });
      fs.writeFileSync(markerPath, '*\n', {mode: 0o600});
      stores.radarr.restarts = 0;
      stores.radarr.onRestart = null;
      stores.radarr.hostConfig = {bindAddress: '127.0.0.1', authenticationMethod: 'oidc', username: '', password: ''};

      proc = spawnDetached(['run', 'radarr'], fastEnv(tmp));
      await waitFor(
        () => (stores.radarr.restarts || 0) >= 1 && !fs.existsSync(markerPath) && proc.getOut().includes('Radarr login is set and now reachable on your network.'),
        8000,
        () => proc.getOut()
      );
      assert.match(fs.readFileSync(configPath, 'utf8'), /<BindAddress>\*<\/BindAddress>/);
      assert.equal(stores.radarr.restarts, 1);
    } finally {
      if (proc) await proc.killAndWait();
      Object.assign(stores.radarr, prev);
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }

  // 4. External auth must remain on 127.0.0.1 and not restart
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-external-'));
    const prev = {hostConfig: stores.radarr.hostConfig, restarts: stores.radarr.restarts, onRestart: stores.radarr.onRestart};
    let proc;
    try {
      const {configPath, markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {
        xml: `<Config>\n  <BindAddress>127.0.0.1</BindAddress>\n  <Port>7878</Port>\n  <ApiKey>${KEYS.radarr}</ApiKey>\n  <AuthenticationMethod>External</AuthenticationMethod>\n</Config>\n`,
      });
      fs.writeFileSync(markerPath, '*\n', {mode: 0o600});
      stores.radarr.restarts = 0;
      stores.radarr.onRestart = null;
      stores.radarr.hostConfig = {bindAddress: '127.0.0.1', authenticationMethod: 'external', username: '', password: ''};

      proc = spawnDetached(['run', 'radarr'], fastEnv(tmp));
      await waitFor(
        () => !fs.existsSync(markerPath) && proc.getOut().includes('External auth, so it stays on 127.0.0.1'),
        8000,
        () => proc.getOut()
      );
      assert.match(fs.readFileSync(configPath, 'utf8'), /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
      assert.equal(stores.radarr.restarts, 0);
    } finally {
      if (proc) await proc.killAndWait();
      Object.assign(stores.radarr, prev);
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }

  // 5. Manual BindAddress set by user must be respected
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-manual-bind-'));
    const prev = {hostConfig: stores.radarr.hostConfig, restarts: stores.radarr.restarts, onRestart: stores.radarr.onRestart};
    let proc;
    try {
      const {varDir, configPath, markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {
        xml: `<Config>\n  <BindAddress>192.168.1.50</BindAddress>\n  <Port>7878</Port>\n  <ApiKey>${KEYS.radarr}</ApiKey>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n</Config>\n`,
      });
      createArrDb(path.join(varDir, 'radarr.db'), {users: 1});
      fs.writeFileSync(markerPath, '*\n', {mode: 0o600});
      stores.radarr.restarts = 0;
      stores.radarr.onRestart = null;
      stores.radarr.hostConfig = {bindAddress: '192.168.1.50', authenticationMethod: 'forms', username: 'admin', password: 'hash'};

      proc = spawnDetached(['run', 'radarr'], fastEnv(tmp));
      await waitFor(() => !fs.existsSync(markerPath), 8000, () => proc.getOut());
      assert.match(fs.readFileSync(configPath, 'utf8'), /<BindAddress>192\.168\.1\.50<\/BindAddress>/);
      assert.equal(stores.radarr.restarts, 0);
    } finally {
      if (proc) await proc.killAndWait();
      Object.assign(stores.radarr, prev);
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }

  // 6. Failed restart keeps LAN promotion pending, reverts BindAddress to 127.0.0.1, and retries cleanly
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-retry-restart-'));
    const prev = {
      hostConfig: stores.radarr.hostConfig,
      restarts: stores.radarr.restarts,
      failedRestarts: stores.radarr.failedRestarts,
      failRestart: stores.radarr.failRestart,
      onRestart: stores.radarr.onRestart,
    };
    let proc;
    try {
      const {varDir, configPath, markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {
        xml: `<Config>\n  <BindAddress>127.0.0.1</BindAddress>\n  <Port>7878</Port>\n  <ApiKey>${KEYS.radarr}</ApiKey>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n</Config>\n`,
      });
      createArrDb(path.join(varDir, 'radarr.db'), {users: 1});
      fs.writeFileSync(markerPath, '*\n', {mode: 0o600});
      stores.radarr.restarts = 0;
      stores.radarr.failedRestarts = 0;
      stores.radarr.failRestart = true;
      stores.radarr.onRestart = null;
      stores.radarr.hostConfig = {bindAddress: '127.0.0.1', authenticationMethod: 'forms', username: 'admin', password: 'hash'};

      proc = spawnDetached(['run', 'radarr'], fastEnv(tmp));
      await waitFor(() => (stores.radarr.failedRestarts || 0) >= 1, 8000, () => proc.getOut());
      await new Promise(r => setTimeout(r, 80));
      assert.ok(fs.existsSync(markerPath), 'marker must stay pending when restart fails');
      assert.match(fs.readFileSync(configPath, 'utf8'), /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
      assert.doesNotMatch(proc.getOut(), /now reachable on your network/);

      stores.radarr.failRestart = false;
      await waitFor(
        () => (stores.radarr.restarts || 0) >= 1 && !fs.existsSync(markerPath) && proc.getOut().includes('now reachable on your network.'),
        8000,
        () => proc.getOut()
      );
      assert.match(fs.readFileSync(configPath, 'utf8'), /<BindAddress>\*<\/BindAddress>/);
    } finally {
      if (proc) await proc.killAndWait();
      Object.assign(stores.radarr, prev);
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }
});

test('offline recovery unlocks locked-out installs on 127.0.0.1 while preserving accounts, DB, and fail-safes', async () => {
  // Unique API key ensures up() gets HTTP 401 from the shared fake server, exercising pure offline recovery.
  const offlineKey = '1'.repeat(32);

  // A. Locked-out wildcard install with 0 users -> recovers via `recover` and `install`
  for (const via of ['recover', 'install']) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `media-stack-offline-${via}-`));
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, {recursive: true});
    fs.writeFileSync(path.join(binDir, 'apk'), '#!/bin/sh\nif [ "$1" = "--print-arch" ]; then echo x86_64; fi\nexit 0\n', {mode: 0o755});
    try {
      const xml = `<Config>\n  <BindAddress>*</BindAddress>\n  <Port>7878</Port>\n  <UrlBase>/radarr</UrlBase>\n  <ApiKey>${offlineKey}</ApiKey>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n  <AuthenticationEnabled>True</AuthenticationEnabled>\n</Config>\n`;
      const {varDir, configPath, markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {xml});
      const dbPath = path.join(varDir, 'radarr.db');
      const dbHash = createArrDb(dbPath, {users: 0});

      const res = await runWithEnv([via, 'radarr'], {...process.env, MEDIA_STACK_ROOT: tmp, PATH: `${binDir}:${process.env.PATH}`});
      assert.equal(res.code, 0, res.out);
      const outXml = fs.readFileSync(configPath, 'utf8');
      assert.match(outXml, /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
      assert.match(outXml, /<AuthenticationMethod>None<\/AuthenticationMethod>/);
      assert.match(outXml, /<AuthenticationEnabled>False<\/AuthenticationEnabled>/);
      assert.match(outXml, new RegExp(`<ApiKey>${offlineKey}</ApiKey>`));
      assert.match(outXml, /<UrlBase>\/radarr<\/UrlBase>/);
      assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(markerPath, 'utf8').trim(), '*');
      assert.equal(sha256File(dbPath), dbHash);
    } finally {
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }

  // B. Locked-out install already bound to 127.0.0.1 -> stays local without creating marker
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-offline-local-'));
    try {
      const xml = `<Config>\n  <BindAddress>127.0.0.1</BindAddress>\n  <Port>7878</Port>\n  <ApiKey>${offlineKey}</ApiKey>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n</Config>\n`;
      const {varDir, configPath, markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {xml});
      const dbHash = createArrDb(path.join(varDir, 'radarr.db'), {users: 0});

      const res = await runWithEnv(['recover', 'radarr'], {...process.env, MEDIA_STACK_ROOT: tmp});
      assert.equal(res.code, 0, res.out);
      const outXml = fs.readFileSync(configPath, 'utf8');
      assert.match(outXml, /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
      assert.match(outXml, /<AuthenticationMethod>None<\/AuthenticationMethod>/);
      assert.ok(!fs.existsSync(markerPath));
      assert.equal(sha256File(path.join(varDir, 'radarr.db')), dbHash);
    } finally {
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }

  // C. Existing install WITH a configured user -> untouched by both `recover` and `install`
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-offline-existing-user-'));
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, {recursive: true});
    fs.writeFileSync(path.join(binDir, 'apk'), '#!/bin/sh\nif [ "$1" = "--print-arch" ]; then echo x86_64; fi\nexit 0\n', {mode: 0o755});
    try {
      const xml = `<Config>\n  <BindAddress>*</BindAddress>\n  <Port>7878</Port>\n  <ApiKey>${offlineKey}</ApiKey>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n</Config>\n`;
      const {varDir, configPath, markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {xml});
      const dbHash = createArrDb(path.join(varDir, 'radarr.db'), {users: 1});

      for (const cmd of ['recover', 'install']) {
        const res = await runWithEnv([cmd, 'radarr'], {...process.env, MEDIA_STACK_ROOT: tmp, PATH: `${binDir}:${process.env.PATH}`});
        assert.equal(res.code, 0, res.out);
        assert.equal(fs.readFileSync(configPath, 'utf8'), xml, `${cmd} must not modify configured install`);
        assert.ok(!fs.existsSync(markerPath));
        assert.equal(sha256File(path.join(varDir, 'radarr.db')), dbHash);
      }
    } finally {
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }

  // D. Fail-safe guards when DB exists: missing sqlite3, non-empty -wal, PostgresHost, or PostgresMainDbConnectionString
  for (const mode of ['no-sqlite3', 'dirty-wal', 'postgres-host', 'postgres-conn']) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `media-stack-failsafe-${mode}-`));
    try {
      const extraXml = mode === 'postgres-host'
        ? '  <PostgresHost>127.0.0.1</PostgresHost>\n'
        : mode === 'postgres-conn'
          ? '  <PostgresMainDbConnectionString>Host=127.0.0.1;Database=radarr</PostgresMainDbConnectionString>\n'
          : '';
      const xml = `<Config>\n  <BindAddress>*</BindAddress>\n  <Port>7878</Port>\n${extraXml}  <ApiKey>${offlineKey}</ApiKey>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n</Config>\n`;
      const {varDir, configPath, markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {xml});
      createArrDb(path.join(varDir, 'radarr.db'), {users: 0});
      if (mode === 'dirty-wal') fs.writeFileSync(path.join(varDir, 'radarr.db-wal'), 'pending-wal-data');

      const env = {...process.env, MEDIA_STACK_ROOT: tmp};
      if (mode === 'no-sqlite3') env.PATH = buildRestrictedBinDir(path.join(tmp, 'restricted-bin'));

      const res = await runWithEnv(['recover', 'radarr'], env);
      assert.equal(res.code, 0, `${mode}: ${res.out}`);
      assert.equal(fs.readFileSync(configPath, 'utf8'), xml, `${mode} must fail safe without changing config.xml`);
      assert.ok(!fs.existsSync(markerPath));
    } finally {
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }

  // E. XML comments before real tags must not fool xml_get or xml_set
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-xml-comments-'));
    try {
      const xml = `<Config>\n  <!-- <BindAddress>*</BindAddress> <AuthenticationMethod>Forms</AuthenticationMethod> -->\n  <BindAddress>*</BindAddress>\n  <Port>7878</Port>\n  <ApiKey>${offlineKey}</ApiKey>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n</Config>\n`;
      const {varDir, configPath, markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {xml});
      createArrDb(path.join(varDir, 'radarr.db'), {users: 0});

      const res = await runWithEnv(['recover', 'radarr'], {...process.env, MEDIA_STACK_ROOT: tmp});
      assert.equal(res.code, 0, res.out);
      const outXml = fs.readFileSync(configPath, 'utf8');
      assert.match(outXml, /<!-- <BindAddress>\*<\/BindAddress> <AuthenticationMethod>Forms<\/AuthenticationMethod> -->/);
      assert.match(outXml, /\n {2}<BindAddress>127\.0\.0\.1<\/BindAddress>/);
      assert.match(outXml, /\n {2}<AuthenticationMethod>None<\/AuthenticationMethod>/);
      assert.equal(fs.readFileSync(markerPath, 'utf8').trim(), '*');
    } finally {
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }
});

test('runtime online recovery unlocks locked-out installs even without sqlite3, while leaving existing users untouched', async () => {
  // A. Locked-out install running on server without sqlite3 in PATH (and non-empty UrlBase) -> recovers via API, restarts, then promotes after user setup
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-online-recover-'));
    const prev = {hostConfig: stores.radarr.hostConfig, restarts: stores.radarr.restarts, onRestart: stores.radarr.onRestart, urlBase: stores.radarr.urlBase};
    let proc;
    try {
      const restrictedPath = buildRestrictedBinDir(path.join(tmp, 'restricted-bin'));
      const lockedXml = `<Config>\n  <BindAddress>*</BindAddress>\n  <Port>7878</Port>\n  <UrlBase>/radarr</UrlBase>\n  <ApiKey>${KEYS.radarr}</ApiKey>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n</Config>\n`;
      const {varDir, configPath, markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {xml: lockedXml});
      const dbPath = path.join(varDir, 'radarr.db');
      const dbHash = createArrDb(dbPath, {users: 0});

      stores.radarr.restarts = 0;
      stores.radarr.urlBase = '/radarr';
      stores.radarr.hostConfig = {bindAddress: '*', authenticationMethod: 'forms', username: '', password: ''};
      // Simulate Kestrel reloading config.xml on /system/restart.
      stores.radarr.onRestart = () => {
        const cur = fs.readFileSync(configPath, 'utf8');
        const bind = cur.match(/<BindAddress>([^<]+)<\/BindAddress>/)?.[1] || '*';
        const am = (cur.match(/<AuthenticationMethod>([^<]+)<\/AuthenticationMethod>/)?.[1] || 'None').toLowerCase();
        stores.radarr.hostConfig = {
          ...stores.radarr.hostConfig,
          bindAddress: bind,
          authenticationMethod: am,
        };
      };

      proc = spawnDetached(['run', 'radarr'], {
        ...process.env,
        PATH: restrictedPath,
        MEDIA_STACK_ROOT: tmp,
        MEDIA_STACK_AUTH_POLL: '0.1',
        MEDIA_STACK_RESTART_DELAY: '0',
        MEDIA_STACK_RESTART_WAIT: '0',
      });

      await waitFor(
        () => (stores.radarr.restarts || 0) >= 1 && stores.radarr.hostConfig.authenticationMethod === 'none' && proc.getOut().includes('Homedroid media stack: recovered Radarr on this phone (http://127.0.0.1:7878)'),
        8000,
        () => proc.getOut()
      );
      const recoveredXml = fs.readFileSync(configPath, 'utf8');
      assert.match(recoveredXml, /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
      assert.match(recoveredXml, /<AuthenticationMethod>None<\/AuthenticationMethod>/);
      assert.match(recoveredXml, /<UrlBase>\/radarr<\/UrlBase>/);
      assert.match(recoveredXml, new RegExp(`<ApiKey>${KEYS.radarr}</ApiKey>`));
      assert.equal(fs.readFileSync(markerPath, 'utf8').trim(), '*');
      assert.equal(sha256File(dbPath), dbHash);

      // Simulate user creating credentials in the first-run modal.
      fs.writeFileSync(configPath, `<Config>\n  <BindAddress>127.0.0.1</BindAddress>\n  <Port>7878</Port>\n  <UrlBase>/radarr</UrlBase>\n  <ApiKey>${KEYS.radarr}</ApiKey>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n</Config>\n`, {mode: 0o600});
      stores.radarr.hostConfig = {bindAddress: '127.0.0.1', authenticationMethod: 'forms', username: 'alice', password: 'hashed'};

      await waitFor(
        () => (stores.radarr.restarts || 0) >= 2 && !fs.existsSync(markerPath) && proc.getOut().includes('Radarr login is set and now reachable on your network.'),
        8000,
        () => proc.getOut()
      );
      const promotedXml = fs.readFileSync(configPath, 'utf8');
      assert.match(promotedXml, /<BindAddress>\*<\/BindAddress>/);
      assert.match(promotedXml, /<AuthenticationMethod>Forms<\/AuthenticationMethod>/);
      assert.match(promotedXml, new RegExp(`<ApiKey>${KEYS.radarr}</ApiKey>`));
      assert.equal(sha256File(dbPath), dbHash);
    } finally {
      if (proc) await proc.killAndWait();
      Object.assign(stores.radarr, prev);
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }

  // B. Configured account online -> untouched by both `recover` and `run`
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-online-configured-'));
    const prev = {hostConfig: stores.radarr.hostConfig, restarts: stores.radarr.restarts, onRestart: stores.radarr.onRestart};
    let proc;
    try {
      const restrictedPath = buildRestrictedBinDir(path.join(tmp, 'restricted-bin'));
      const xml = `<Config>\n  <BindAddress>*</BindAddress>\n  <Port>7878</Port>\n  <ApiKey>${KEYS.radarr}</ApiKey>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n</Config>\n`;
      const {varDir, configPath, markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {xml});
      const dbPath = path.join(varDir, 'radarr.db');
      const dbHash = createArrDb(dbPath, {users: 1});

      stores.radarr.restarts = 0;
      stores.radarr.onRestart = null;
      stores.radarr.hostConfig = {bindAddress: '*', authenticationMethod: 'forms', username: 'alice', password: 'hashed'};

      const rec = await runWithEnv(['recover', 'radarr'], {
        ...process.env,
        PATH: restrictedPath,
        MEDIA_STACK_ROOT: tmp,
      });
      assert.equal(rec.code, 0, rec.out);
      assert.equal(fs.readFileSync(configPath, 'utf8'), xml);
      assert.equal(stores.radarr.restarts, 0);

      proc = spawnDetached(['run', 'radarr'], {
        ...process.env,
        PATH: restrictedPath,
        MEDIA_STACK_ROOT: tmp,
        MEDIA_STACK_AUTH_POLL: '0.1',
        MEDIA_STACK_RESTART_DELAY: '0',
        MEDIA_STACK_RESTART_WAIT: '0',
      });
      await waitFor(() => proc.getOut().includes('Homedroid connects Radarr to the other media apps for you.'), 8000, () => proc.getOut());
      await new Promise(r => setTimeout(r, 300));
      assert.equal(fs.readFileSync(configPath, 'utf8'), xml);
      assert.ok(!fs.existsSync(markerPath));
      assert.equal(sha256File(dbPath), dbHash);
      assert.equal(stores.radarr.restarts, 0);
    } finally {
      if (proc) await proc.killAndWait();
      Object.assign(stores.radarr, prev);
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }
});

test('xml_set replaces multiline and duplicate XML tags cleanly and online recovery surfaces restart failure', async () => {
  // A. Multiline + duplicate BindAddress during offline recovery leaves exactly one 127.0.0.1 entry
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-xml-multiline-'));
    try {
      const offlineKey = 'e'.repeat(32);
      const xml = [
        '<Config>',
        '  <BindAddress>',
        '    *',
        '  </BindAddress>',
        '  <Port>7878</Port>',
        `  <ApiKey>${offlineKey}</ApiKey>`,
        '  <AuthenticationMethod>',
        '    Forms',
        '  </AuthenticationMethod>',
        '  <BindAddress>*</BindAddress>',
        '</Config>',
        '',
      ].join('\n');
      const {varDir, configPath, markerPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {xml});
      createArrDb(path.join(varDir, 'radarr.db'), {users: 0});

      const res = await runWithEnv(['recover', 'radarr'], {...process.env, MEDIA_STACK_ROOT: tmp});
      assert.equal(res.code, 0, res.out);
      const outXml = fs.readFileSync(configPath, 'utf8');
      assert.equal((outXml.match(/<BindAddress>/g) || []).length, 1);
      assert.equal((outXml.match(/<AuthenticationMethod>/g) || []).length, 1);
      assert.match(outXml, /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
      assert.match(outXml, /<AuthenticationMethod>None<\/AuthenticationMethod>/);
      assert.doesNotMatch(outXml, /<BindAddress>[\s\S]*\*[\s\S]*<\/BindAddress>/);
      assert.equal(fs.readFileSync(markerPath, 'utf8').trim(), '*');
    } finally {
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }

  // B. Online recovery where POST /system/restart fails must report failure instead of false recovery
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'media-stack-recover-fail-restart-'));
    const prev = {
      hostConfig: stores.radarr.hostConfig,
      restarts: stores.radarr.restarts,
      onRestart: stores.radarr.onRestart,
      failRestart: stores.radarr.failRestart,
    };
    try {
      const restrictedPath = buildRestrictedBinDir(path.join(tmp, 'restricted-bin'));
      const xml = `<Config>\n  <BindAddress>*</BindAddress>\n  <Port>7878</Port>\n  <ApiKey>${KEYS.radarr}</ApiKey>\n  <AuthenticationMethod>Forms</AuthenticationMethod>\n</Config>\n`;
      const {varDir, configPath} = setupAppRoot(tmp, 'radarr', 'Radarr', {xml});
      createArrDb(path.join(varDir, 'radarr.db'), {users: 0});

      stores.radarr.restarts = 0;
      stores.radarr.onRestart = null;
      stores.radarr.failRestart = true;
      stores.radarr.hostConfig = {bindAddress: '*', authenticationMethod: 'forms', username: '', password: ''};

      const res = await runWithEnv(['recover', 'radarr'], {
        ...process.env,
        PATH: restrictedPath,
        MEDIA_STACK_ROOT: tmp,
      });
      assert.notEqual(res.code, 0, 'failed /system/restart must exit non-zero');
      assert.match(res.out, /needs a service restart/);
      assert.doesNotMatch(res.out, /recovered Radarr on this phone/);
      assert.match(fs.readFileSync(configPath, 'utf8'), /<BindAddress>127\.0\.0\.1<\/BindAddress>/);
    } finally {
      Object.assign(stores.radarr, prev);
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  }
});
