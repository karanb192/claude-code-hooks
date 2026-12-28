const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Run before any hook caches its log path. Each test process gets its own home.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cch-suite-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

// A test may change HOME again. Only remove the directory created here.
process.once('exit', () => fs.rmSync(home, { recursive: true, force: true }));
