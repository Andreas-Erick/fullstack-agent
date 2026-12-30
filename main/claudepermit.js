// What a Claude Code session's tool call may do: its permission prompts (claudecode.js Session.approve)
// come here with the session's spec and the turn's state, and get Claude Code's own answer back.
// Vault edits are fine, own-code edits need approval, shell commands outside the safe list always ask,
// connectors follow the user's level, anything else outside the allowed folders is denied. Whether the
// session has a running turn at all is the caller's question. test/claudepermit.test.js, claudeguard.test.js.
const fs = require('fs');
const path = require('path');
const store = require('./store');
const github = require('./github');
const approvals = require('./approvals');
const log = require('./logger');
const connectors = require('./connectors');
const turnguard = require('./turnguard');
const { safeCommand } = require('./commandsafety');

const EDIT_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

const allow = (input) => ({ behavior: 'allow', updatedInput: input });
const deny = (message) => ({ behavior: 'deny', message });
/** The user's answer to a question (approvals.gate) as Claude Code's. */
const answered = (r, input) => (r.allow ? allow(input) : deny(`User did not approve: ${r.reason}`));

// Where a path really is: the nearest part that exists, resolved (a Windows short name such as GIT~1, a
// link or a junction becomes what it names), plus the parts that don't exist yet.
function realPath(p) {
  let probe = path.resolve(p);
  const rest = [];
  while (!fs.existsSync(probe)) {
    const up = path.dirname(probe);
    if (up === probe) return path.resolve(p);
    rest.unshift(path.basename(probe));
    probe = up;
  }
  try {
    return path.join(fs.realpathSync.native(probe), ...rest);
  } catch {
    return path.resolve(p);
  }
}

// Vault paths that matter beyond the note itself (relative to the vault, as the OS compares names):
// 'prompt' for what the system prompt reads every turn (memory.js, obsidian.startupContext), 'package'
// for the manifests a command would run (npm scripts, .npmrc). Else ''.
const PROMPT_NOTES = ['profile.md', 'active priorities.md'];
const PROMPT_FOLDERS = ['memory', 'jobs'];
const PACKAGE_FILES = ['package.json', '.npmrc'];
function vaultGuarded(rel) {
  const parts = String(rel || '').split(/[/\\]+/).map((p) => p.toLowerCase().replace(/[. ]+$/, ''));
  const last = String(rel || '').split(/[/\\]+/).pop().toLowerCase().replace(/ +$/, '');
  if (PACKAGE_FILES.includes(last)) return 'package';
  if (parts.length === 1 && PROMPT_NOTES.includes(parts[0])) return 'prompt';
  if (parts.length > 1 && PROMPT_FOLDERS.includes(parts[0])) return 'prompt';
  return '';
}

function inside(root, file) {
  if (!root || !file) return false;
  const rel = path.relative(path.resolve(root), path.resolve(file));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * One permission prompt: `{ tool, input }` under the session's `spec` (claudecode.sessionSpec), its
 * conversation and the turn's state (approvals.newTurn). Returns `{ behavior: 'allow', updatedInput }` or
 * `{ behavior: 'deny', message }`.
 */
async function decide({ tool, input = {} }, { convId, spec, turn }) {
  if (EDIT_TOOLS.includes(tool)) return decideEdit(tool, input, spec, turn);
  if (tool === 'Bash') return decideCommand(input, spec, turn);
  if (connectors.isConnectorTool(tool)) return decideConnector(tool, input, spec, turn);
  if (tool === 'Read' || tool === 'Glob' || tool === 'Grep') return decideRead(tool, input, spec, turn, convId);
  // Only when the session was given it (web search on): a new host after outside content asks.
  if (tool === 'WebFetch' && (spec.builtins || []).includes('WebFetch')) {
    const r = await approvals.askOutbound(turn, input.url);
    return answered(r, input);
  }
  return deny(`Tool ${tool} is not available here.`);
}

async function decideEdit(tool, input, spec, turn) {
  const { codeRoot, vault, repos, allowSelfModify } = spec;
  const file = input.file_path || input.notebook_path || '';
  if (vault && inside(vault, file)) {
    // The vault's own machinery (.git: vaultgit runs git there; .obsidian: Obsidian loads its plugins
    // from it; .trash, node_modules) is never written from a session, as the app's own vault tools
    // refuse it. Compared where the file really is, so GIT~1 is .git and a link can't lead out.
    const rel = path.relative(realPath(vault), realPath(file));
    if (rel.startsWith('..') || path.isAbsolute(rel)) return deny('That path leads out of the vault.');
    // A colon names an NTFS stream (".git::$INDEX_ALLOCATION" is .git itself); no note name has one.
    if (rel.includes(':')) return deny('A vault path can’t contain “:” (Obsidian doesn’t allow it in a note’s name either).');
    if (require('./files').hasReservedPart(rel, require('./obsidian').IGNORE)) return deny('The vault’s .git, .obsidian, .trash and node_modules folders are not edited from here.');
    // After outside content, a note the prompt reads in later turns (memories, Profile, Active
    // Priorities, Jobs) or a package manifest a command would run asks, each one: else a page's
    // words would come back as the user's own data in a clean turn.
    const guarded = vaultGuarded(rel);
    if (guarded) {
      const preview = String(input.new_string ?? input.content ?? '').slice(0, 600);
      const r = await turnguard.guardWrite(turn, guarded === 'prompt' ? `Write a note your assistant reads every time (${rel.split(path.sep).join('/')})` : `Write a package file (${rel.split(path.sep).join('/')})`, `${tool} ${rel.split(path.sep).join('/')}${preview ? `\n\n${preview}` : ''}`, { gate: approvals.gate });
      if (!r.allow) return deny(`User did not approve: ${r.reason}`);
    }
    return allow(input);
  }
  if (repos && inside(repos, file)) return decideRepoEdit(tool, file, input, turn);
  if (inside(codeRoot, file)) {
    if (!allowSelfModify) return deny('Self-modification is disabled in Settings.');
    const rel = path.relative(codeRoot, file).split(path.sep).join('/');
    // Any part, compared as the OS does (".GIT/hooks" is .git/hooks on Windows).
    if (require('./files').hasReservedPart(rel, ['node_modules', '.git'])) return deny('node_modules/ and .git/ must not be modified.');
    const preview = String(input.new_string ?? input.content ?? '').slice(0, 600);
    const r = await approvals.gate(turn, 'self_modify', `Change its own code (${rel})`, `${tool} ${rel}${preview ? `\n\n${preview}` : ''}`);
    return answered(r, input);
  }
  return deny('Writing outside your code folder and your vault is not allowed.');
}

// Edits inside a cloned GitHub repo: only on a work branch, never in .git, approved like
// github_change_file (per the permission mode).
async function decideRepoEdit(tool, file, input, turn) {
  const repo = github.repoOf(file);
  if (!repo) return deny('Edit files inside a cloned repository (owner/name folder).');
  // Compared where the file really is: a link or junction committed in the clone can't lead out of it.
  const real = path.relative(realPath(github.localPath(repo)), realPath(file));
  if (!real || real.startsWith('..') || path.isAbsolute(real)) return deny(`That path leads out of ${repo}.`);
  if (real.includes(':')) return deny('A file path in a repository can’t contain “:”.');
  const rel = path.relative(github.localPath(repo), file).split(path.sep).join('/');
  if (require('./files').hasReservedPart(rel, ['.git']) || require('./files').hasReservedPart(real, ['.git'])) return deny('.git must not be modified.');
  let branch;
  try {
    ({ branch } = await github.requireWorkBranch(repo));
  } catch (err) {
    return deny(err.message);
  }
  const preview = String(input.new_string ?? input.content ?? '').slice(0, 600);
  const r = await approvals.gate(turn, 'repo_change', `Change files in ${repo} (branch ${branch})`, `${tool} ${rel}${preview ? `\n\n${preview}` : ''}`);
  return answered(r, input);
}

async function decideCommand(input, spec, turn) {
  // The app's own checks and plain git views, word for word (commandsafety.js); anything else asks.
  if (spec.allowSelfModify && safeCommand(input.command)) return allow(input);
  const r = await approvals.gate(turn, 'command', 'Run a command on your computer', String(input.command || ''));
  return answered(r, input);
}

async function decideConnector(tool, input, spec, turn) {
  if (!spec.connectors && !(connectors.toolServer(tool) in (spec.extensions || {}))) return deny('Connectors are turned off in Settings.');
  // Connectors act in the user's accounts (send, post, create, delete), so they ask even in auto
  // mode; one yes covers that connector for the rest of the turn, except that after outside content
  // deleting or reaching other people needs a yes given after it (below). The user's level for the
  // service (connectors.levelOf: allow reading / all but deleting / everything) is read live, so a
  // change applies at once, even mid-turn, and taking a permission back never waits for a restart.
  const server = connectors.toolServer(tool);
  const s = await store.getSettings();
  const level = connectors.levelOf(s.claudeCode, server);
  const tainted = turnguard.guarded(turn, s); // with the taint guard on
  // After outside content (a calendar invitation's or a shared task's text can ask for anything),
  // deleting or reaching other people needs a yes given after it: neither the level nor an earlier yes
  // in the turn covers it. One dialog per service for deleting and one for reaching people, with the
  // warning: a yes to one never covers the other.
  const why = tainted ? connectors.taintedAsk(tool, input) : null;
  const askKey = why ? `${server}#${why}` : server;
  if (why ? turn?.connectorsApprovedTainted?.has(askKey) : turn?.connectorsApproved?.has(server)) return allow(input);
  if (!why && connectors.permits(level, tool)) return allow(input);
  if (why && connectors.permits(level, tool)) log.info('connector asked after outside content', { server, why });
  // Parallel calls to one service (several searches at once) ask once: the others wait for that
  // answer instead of each opening a dialog. A delete or an invitation after outside content never
  // follows another call's yes.
  const asking = turn?.connectorAsking?.get(askKey);
  if (asking) {
    const first = await asking;
    if (first.allow) return allow(input);
    return deny(`User did not approve: ${first.reason}`);
  }
  const { service, action } = connectors.describeTool(tool);
  const choices = tainted ? [] : connectors.rememberChoices(tool); // never "from now on" from a turn that read outside content
  const question = approvals.gate(turn, 'connector', `Use ${service}: ${action}`, JSON.stringify(input, null, 2).slice(0, 1500), { remember: choices });
  if (turn) (turn.connectorAsking ||= new Map()).set(askKey, question);
  let r;
  try {
    r = await question;
  } finally {
    turn?.connectorAsking?.delete(askKey);
  }
  if (r.allow && turn) {
    (turn.connectorsApproved ||= new Set()).add(server);
    // A yes to a delete covers the service's next deletes for the rest of the turn, a yes to an
    // invitation its next invitations; a yes to anything else covers neither (its dialog said nothing
    // about deleting or inviting).
    if (why) (turn.connectorsApprovedTainted ||= new Set()).add(askKey);
  }
  // "Always allow…" in the dialog (the user's click or spoken "always"): only a level offered for this tool.
  if (r.allow && choices.some((c) => c.level === r.remember)) {
    await store.setSettings({ claudeCode: connectors.levelPatch((await store.getSettings()).claudeCode, server, r.remember) });
    log.info('connector level set from approval', { server, level: r.remember });
  }
  return answered(r, input);
}

function decideRead(tool, input, spec, turn, convId) {
  // Only the folders the user allowed (workspace + added ones), the vault, its own code and repos.
  const target = turnguard.readTarget(input, spec.cwd);
  // Files the user attached in this conversation (main/attachments.js): its own copies only, read as outside content.
  const attached = /^[a-z0-9_-]+$/i.test(convId || '') && path.join(require('./datadir').attachmentsFolder(), convId);
  if (attached && inside(attached, target)) {
    turnguard.noteApprovedRead(turn, tool, input);
    return allow(input);
  }
  if (!(spec.readRoots || []).some((r) => inside(r, target))) {
    log.info('read outside allowed folders denied', { tool, target });
    return deny(`${target} is outside the folders you may use (${(spec.readRoots || []).join(', ')}). Only the user can allow another folder (Settings → Documents → Add folder); ask them instead of looking elsewhere.`);
  }
  // Only reads outside the session's own folders come here (the CLI allows those itself): marked now.
  turnguard.noteApprovedRead(turn, tool, input);
  return allow(input);
}

module.exports = { decide };
