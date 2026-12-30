// What a Claude Code session's tool call may do (main/claudepermit.js decide), asked with a plain spec and
// turn: which tool leads to which question or refusal. The whole path with the real gate, the taint and
// Claude Code's own lines is test/claudeguard.test.js.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { stub, load, tmpDir, quietLog } = require('./helpers');

const tmp = tmpDir('siren-permit-');
const vault = path.join(tmp, 'vault');
const app = path.join(tmp, 'app');
const ws = path.join(tmp, 'workspace');
const repos = path.join(tmp, 'repos');
const clone = path.join(repos, 'owner', 'name');
for (const d of [vault, app, ws, clone]) fs.mkdirSync(d, { recursive: true });
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const asked = [];
let yes = true;
const answer = () => (yes ? { allow: true } : { allow: false, reason: 'not now' });
let branchError = null;
stub({
  './store': { getSettings: async () => ({ claudeCode: { connectors: true }, safety: { taintGuard: true } }), setSettings: async () => {} },
  './obsidian': { IGNORE: ['.obsidian', '.trash', 'node_modules', '.git'] },
  './github': {
    repoOf: (file) => (path.relative(repos, file).split(path.sep).length > 1 ? 'owner/name' : null),
    localPath: () => clone,
    requireWorkBranch: async () => {
      if (branchError) throw branchError;
      return { branch: 'work' };
    },
  },
  './approvals': {
    gate: async (_turn, kind) => (asked.push(kind), answer()),
    askOutbound: async (_turn, url) => (asked.push(`web ${url}`), answer()),
  },
  './logger': quietLog,
  './datadir': { attachmentsFolder: () => path.join(tmp, 'attachments') },
});
const { decide } = load('main/claudepermit.js');

const SPEC = { cwd: ws, codeRoot: app, vault, repos, readRoots: [app, vault, repos, ws], connectors: true, extensions: {}, builtins: ['WebFetch'], allowSelfModify: true };
const ask = (tool, input, { spec = {}, turn = {} } = {}) => decide({ tool, input }, { convId: 'c1', spec: { ...SPEC, ...spec }, turn });

const SEARCH = 'mcp__claude_ai_Gmail__search_threads';
// [what, tool, input, what is asked, context]: allowed after a yes, refused with the reason after a no.
const ASKS = [
  ['its own code', 'Edit', { file_path: path.join(app, 'main', 'a.js') }, 'self_modify'],
  ['a file in a clone', 'Write', { file_path: path.join(clone, 'src', 'a.js') }, 'repo_change'],
  ['a command off the safe list', 'Bash', { command: 'npm install x' }, 'command'],
  ['a check while self-change is off', 'Bash', { command: 'npm test' }, 'command', { spec: { allowSelfModify: false } }],
  ['a connector', SEARCH, {}, 'connector'],
  ['an extension with connectors off', 'mcp__rea__find', {}, 'connector', { spec: { connectors: false, extensions: { rea: {} } } }],
  ['a web page', 'WebFetch', { url: 'https://a.example/' }, 'web https://a.example/'],
  ['a memory after outside content', 'Write', { file_path: path.join(vault, 'Memory', 'm.md') }, 'settings', { turn: { tainted: true } }],
];
// [what, tool, input, context]: allowed without a question.
const RUNS = [
  ['a note', 'Write', { file_path: path.join(vault, 'Notes', 'a.md') }],
  ['a memory in a clean turn', 'Write', { file_path: path.join(vault, 'Memory', 'm.md') }],
  ['one of the app’s checks', 'Bash', { command: 'npm test' }],
  ['a file in the workspace', 'Read', { file_path: path.join(ws, 'a.txt') }],
  ['a file attached in this chat', 'Read', { file_path: path.join(tmp, 'attachments', 'c1', 'a.pdf') }],
];
// [what, tool, input, the refusal, context]: refused without a question.
const REFUSED = [
  ['the vault’s .git', 'Write', { file_path: path.join(vault, '.git', 'config') }, /are not edited from here/],
  ['a colon in a note’s name', 'Write', { file_path: path.join(vault, '10:30.md') }, /can’t contain “:”/],
  ['a clone’s .git', 'Write', { file_path: path.join(clone, '.GIT', 'config') }, /^\.git must not be modified/],
  ['beside the clones', 'Write', { file_path: path.join(repos, 'x.txt') }, /inside a cloned repository/],
  ['its own code, switched off', 'Edit', { file_path: path.join(app, 'a.js') }, /^Self-modification is disabled/, { spec: { allowSelfModify: false } }],
  ['its own node_modules', 'Edit', { file_path: path.join(app, 'node_modules', 'x.js') }, /must not be modified/],
  ['the workspace', 'NotebookEdit', { notebook_path: path.join(ws, 'a.ipynb') }, /^Writing outside your code folder/],
  ['a connector, switched off', SEARCH, {}, /^Connectors are turned off/, { spec: { connectors: false } }],
  ['a file elsewhere', 'Read', { file_path: path.join(tmp, 'secret.txt') }, /outside the folders you may use/],
  ['another chat’s attachment', 'Read', { file_path: path.join(tmp, 'attachments', 'c2', 'a.pdf') }, /outside the folders you may use/],
  ['a web page with web search off', 'WebFetch', { url: 'https://a.example/' }, /^Tool WebFetch is not available here/, { spec: { builtins: [] } }],
  ['a tool nobody gave it', 'Task', {}, /^Tool Task is not available here/],
];

test('what asks: allowed after a yes, refused with the user’s reason after a no', async () => {
  for (const [what, tool, input, kind, ctx = {}] of ASKS) {
    for (yes of [true, false]) {
      asked.length = 0;
      const r = await ask(tool, input, { ...ctx, turn: { ...ctx.turn } });
      assert.deepStrictEqual(asked, [kind], what);
      assert.deepStrictEqual(r, yes ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'User did not approve: not now' }, what);
    }
  }
});

test('what runs and what is refused, both without a question', async () => {
  asked.length = 0;
  yes = true;
  for (const [what, tool, input, ctx] of RUNS) assert.deepStrictEqual(await ask(tool, input, ctx), { behavior: 'allow', updatedInput: input }, what);
  for (const [what, tool, input, message, ctx] of REFUSED) {
    const r = await ask(tool, input, ctx);
    assert.strictEqual(r.behavior, 'deny', what);
    assert.match(r.message, message, what);
  }
  branchError = new Error('Create a work branch first.');
  assert.deepStrictEqual(await ask('Write', { file_path: path.join(clone, 'a.js') }), { behavior: 'deny', message: 'Create a work branch first.' });
  branchError = null;
  assert.deepStrictEqual(asked, []);
});

test('a dangling link in the vault or a clone leads out: it is not a file that isn’t there yet', async (t) => {
  asked.length = 0;
  yes = true;
  const link = (at) => {
    fs.symlinkSync(path.join(tmp, 'not-yet'), at, 'junction');
    t.after(() => fs.rmSync(at, { force: true, recursive: false }));
    return at;
  };
  const inVault = link(path.join(vault, 'dangling'));
  const inClone = link(path.join(clone, 'dangling'));
  for (const rest of [[], ['a.md'], ['new', 'a.md']]) {
    assert.deepStrictEqual(await ask('Write', { file_path: path.join(inVault, ...rest) }), { behavior: 'deny', message: 'That path leads out of the vault.' });
    assert.deepStrictEqual(await ask('Write', { file_path: path.join(inClone, ...rest) }), { behavior: 'deny', message: 'That path leads out of owner/name.' });
  }
  assert.deepStrictEqual(asked, [], 'refused before any question');
  // A folder that simply isn't there yet stays fine, also in a vault that has not been made.
  assert.strictEqual((await ask('Write', { file_path: path.join(vault, 'New', 'deep', 'a.md') })).behavior, 'allow');
  const fresh = path.join(tmp, 'new-vault');
  assert.strictEqual((await ask('Write', { file_path: path.join(fresh, 'a.md') }, { spec: { vault: fresh } })).behavior, 'allow');
});

test('a yes to a connector covers that service for the rest of the turn; an approved read taints it', async () => {
  asked.length = 0;
  yes = true;
  const turn = {};
  await ask(SEARCH, {}, { turn });
  await ask(SEARCH, { q: 'x' }, { turn });
  assert.deepStrictEqual(asked, ['connector']);
  await ask(SEARCH, {}, { turn: {} });
  assert.deepStrictEqual(asked, ['connector', 'connector'], 'another turn asks again');
  await ask('Read', { file_path: path.join(ws, 'a.txt') }, { turn });
  assert.strictEqual(turn.tainted, true);
});
