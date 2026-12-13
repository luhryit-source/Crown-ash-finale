// Uploads often land in the repo root, but server.js serves public/.
// Before the server starts, copy any root index.html / shim.js into public/.
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..'), pub = path.join(root, 'public');
fs.mkdirSync(pub, { recursive: true });
for (const f of ['index.html', 'shim.js']) {
  const src = path.join(root, f);
  if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(pub, f)); console.log('synced ' + f + ' -> public/'); }
}
