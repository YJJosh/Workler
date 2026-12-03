'use strict';
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { makeTempDir } = require('./helpers');
const { checkOfficialNode, recordedNodeSha256 } = require('../scripts/build-binary.cjs');

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const TARGETS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'windows-x64'];

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

test('the binary build records one sha256 of the official Node.js executable for every release target', () => {
  const recorded = fs.readFileSync(path.join(SCRIPTS, 'binary-node-sha256'), 'utf8');
  const hashes = TARGETS.map((target) => recordedNodeSha256(target, recorded));
  assert.strictEqual(new Set(hashes).size, TARGETS.length);
  const workflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'binaries.yml'), 'utf8');
  const built = [...workflow.matchAll(/target: ([a-z0-9-]+),/g)].map((match) => match[1]);
  assert.deepStrictEqual(built.sort(), [...TARGETS].sort());
});

test('the binary build refuses a Node.js executable that is not the recorded official one', (t) => {
  const node = path.join(makeTempDir(t), 'node');
  fs.writeFileSync(node, 'official');
  const recorded = `# a comment\n${sha256('other')}  linux-arm64\n${sha256('official')}  linux-x64\n`;
  checkOfficialNode(node, 'linux-x64', recorded);
  checkOfficialNode(node, 'linux-x64', recorded.replace(/\n/g, '\r\n'));

  fs.writeFileSync(node, 'official, with one more byte');
  assert.throws(() => checkOfficialNode(node, 'linux-x64', recorded), /is not the official Node\.js .* for linux-x64: sha256 [0-9a-f]{64}, expected [0-9a-f]{64}/);
  fs.writeFileSync(node, 'official');
  assert.throws(() => checkOfficialNode(node, 'linux-arm64', recorded), /is not the official Node\.js/);
});

test('the binary build reads only an exact, single, well-formed sha256 entry for its target', () => {
  const hash = sha256('official');
  const refused = {
    'no entry': '',
    'another target': `${hash}  darwin-x64\n`,
    'a longer target name': `${hash}  linux-x64-musl\n${hash}  xlinux-x64\n`,
    'two entries': `${hash}  linux-x64\n${hash}  linux-x64\n`,
    'a commented-out entry': `# ${hash}  linux-x64\n`,
    'a short hash': `${hash.slice(1)}  linux-x64\n`,
    'an uppercase hash': `${hash.toUpperCase()}  linux-x64\n`,
    'an empty hash': `  linux-x64\n`,
  };
  for (const [name, text] of Object.entries(refused)) {
    assert.throws(() => recordedNodeSha256('linux-x64', text), /needs exactly one sha256 for linux-x64/, name);
  }
  assert.strictEqual(recordedNodeSha256('linux-x64', `${hash}  linux-x64\n`), hash);
});
