type Category = keyof typeof types;
interface Tester {kind:'tester';id:string;alias:string;focus:string}
interface Ticket extends Record<string,unknown> {
  kind:Exclude<Category,'tester'>;id:string;status:string;testerId:string;updated:number;
  history:object[];severity?:string;bounty?:string;moves?:string[];
}
interface Board {
  network:string;scope:string;revision:number;testers:Tester[];findings:Ticket[];grants:Ticket[];upgrades:Ticket[];
}
// These are the allowable wire fields across the different operations.
// Each operation verifies the exact subset before accepting the local record.
export interface CommunityRequest {
  op:Category|'review'|'revise';network:string;revision:number;id:string;alias:string;focus:string;
  title:string;details:string;amountOTH:number;height:number;milestone:string;version:string;rollback:string;
  severity:string;bounty:string;status:string;testerId:string;reviewerId:string;note:string;
}
import { DatabaseSync } from 'node:sqlite';

const scope = 'Single-host test log. Aliases are unverified. No payment, vote, deployment or external report.';
const severity = ['low', 'medium', 'high', 'critical'];
const bounties = ['pending', 'candidate', 'ineligible'];
const types = { tester: 'testers', finding: 'findings', grant: 'grants', upgrade: 'upgrades' } as const;
const moves:Record<"proposal"|"finding",Record<string,string[]>> = {
  finding: {
    reported: ['triaged', 'declined'],
    triaged: ['retest', 'declined'],
    retest: ['resolved', 'triaged'],
    resolved: ['triaged'],
    declined: ['triaged'],
  },
  proposal: {
    draft: ['review'],
    review: ['changes', 'recommended', 'declined'],
    recommended: ['changes'],
    declined: ['changes'],
    changes: [],
  },
};

function requireValue(value:unknown, message:string):asserts value {
  if (!value) throw Error(message);
}
function clean(value:string, label:string, max:number, min = 1, multiline = false) {
  requireValue(typeof value === 'string' && value.isWellFormed() && value.length <= max * 2,
    'Invalid ' + label);
  const result = value.replace(/\r\n?/g, '\n').trim();
  const test = multiline ? result.replaceAll('\n', '') : result;
  requireValue(result.length >= min && result.length <= max && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(test),
    'Use ' + min + ' to ' + max + ' plain characters for ' + label);
  return result;
}
function oneOf(value:string, options:string[]) {
  requireValue(options.includes(value), 'Choose one of ' + options.join(', '));
  return value;
}
function exact(input:object, extra:string[]) {
  const keys = ['op', 'network', 'revision', ...extra];
  requireValue(Object.keys(input).length === keys.length && keys.every(k => Object.hasOwn(input, k)),
    'Unexpected or missing community fields');
}
function proposal(kind:Category, data:CommunityRequest) {
  const base = {
    title: clean(data.title, 'title', 90, 3),
    details: clean(data.details, 'details', 1400, 5, true),
  };
  if (kind === 'grant') {
    requireValue(Number.isSafeInteger(data.amountOTH) && data.amountOTH > 0 && data.amountOTH <= 1000,
      'Use a whole test amount between 1 and 1,000 OTH');
    return { ...base, amountOTH: data.amountOTH, milestone: clean(data.milestone, 'milestone', 180, 3) };
  }
  requireValue(typeof data.version === 'string' && /^(0|[1-9]\d{0,4})(\.(0|[1-9]\d{0,4})){2}$/.test(data.version),
    'Use a three-part version such as 0.5.0');
  requireValue(Number.isSafeInteger(data.height) && data.height > 0, 'Enter a positive target height');
  return { ...base, version: data.version, height: data.height, rollback: clean(data.rollback, 'rollback plan', 320, 5, true) };
}
const proposalFields = (kind:Category) => ['title', 'details', ...(kind === 'grant' ? ['amountOTH', 'milestone'] : ['version', 'height', 'rollback'])];

function change(board:Board, data:CommunityRequest, time:number) {
  const { op } = data;
  const tester = (id:string) => requireValue(board.testers.some(t => t.id === id), 'Select a tester from this local log');
  if (op === 'review' || op === 'revise') {
    const item = [...board.findings, ...board.grants, ...board.upgrades].find(i => i.id === data.id);
    requireValue(item, 'Unknown local ticket or draft');
    const finding = item.kind === 'finding';
    requireValue(item.history.length < 40, 'This record has reached 40 updates');
    let entry;
    if (op === 'revise') {
      requireValue(!finding && ['draft', 'changes'].includes(item.status), 'Only editable proposals can be revised');
      exact(data, ['id', ...proposalFields(item.kind)]);
      const next = proposal(item.kind, data);
      requireValue(Object.entries(next).some(([k,v]) => item[k] !== v), 'Change at least one field before saving');
      const prior = Object.fromEntries(proposalFields(item.kind).map(k => [k, item[k]]));
      Object.assign(item, next, { status: 'draft' });
      entry = { by: item.testerId, note: 'Draft revised', prior };
    } else {
      exact(data, ['id', 'reviewerId', 'status', 'note', ...(finding ? ['severity', 'bounty'] : [])]);
      tester(data.reviewerId);
      requireValue(data.reviewerId !== item.testerId, 'Choose an alias other than the author for review');
      const allowed = moves[finding ? 'finding' : 'proposal'][item.status];
      requireValue(allowed.includes(data.status), 'Invalid review step');
      entry = { by: data.reviewerId, note: clean(data.note, 'review note', 420, 3, true) };
      if (finding) {
        item.severity = oneOf(data.severity, severity);
        item.bounty = oneOf(data.bounty, bounties);
        Object.assign(entry, {severity: item.severity, bounty: item.bounty});
        requireValue(data.status !== 'declined' || item.bounty === 'ineligible', 'Declined reports must be ineligible');
      }
      item.status = data.status;
    }
    item.updated = time;
    item.history.push({ ...entry, status: item.status, at: time });
    return item;
  }

  requireValue(typeof op === 'string' && Object.hasOwn(types, op), 'Unknown local operation');
  const rows = board[types[op]];
  requireValue(rows.length < (op === 'tester' ? 80 : 200), 'Local category is full. Export the report for review.');
  const id = op[0].toUpperCase() + '-' + String(rows.length + 1).padStart(3, '0');
  const base = { id, kind: op, created: time, updated: time };
  if (op === 'tester') {
    exact(data, ['alias', 'focus']);
    const alias = clean(data.alias, 'alias', 32, 2);
    requireValue(/^[a-zA-Z0-9][a-zA-Z0-9._ -]*$/.test(alias), 'Use letters, numbers, spaces, dots, hyphens or underscores');
    requireValue(!board.testers.some(t => t.alias.toLowerCase() === alias.toLowerCase()), 'This tester alias already exists');
    return { ...base, alias, focus: oneOf(data.focus, ['wallet', 'network', 'contracts', 'apps', 'review']) };
  }
  tester(data.testerId);
  const entry = { ...base, testerId: data.testerId, history: [] };
  if (op === 'finding') {
    exact(data, ['testerId', 'title', 'details', 'severity']);
    return { ...entry, title: clean(data.title, 'title', 90, 3), details: clean(data.details, 'details', 1400, 5, true),
      severity: oneOf(data.severity, severity), status: 'reported', bounty: 'pending' };
  }
  exact(data, ['testerId', ...proposalFields(op)]);
  return { ...entry, ...proposal(op, data), status: 'draft' };
}

export function openCommunity(file:string, network:string) {
  requireValue(typeof network === 'string' && /^[a-f0-9]{64}$/.test(network), 'Invalid network identifier');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=2500; CREATE TABLE IF NOT EXISTS community_records(' +
      'network TEXT NOT NULL, id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,' +
      'PRIMARY KEY(network,id), UNIQUE(network,revision)) STRICT');
    const rows = db.prepare('SELECT revision,body FROM community_records WHERE network=? ORDER BY revision DESC');
    const save = db.prepare('INSERT INTO community_records VALUES(?,?,?,?) ON CONFLICT(network,id) DO UPDATE SET ' +
      'revision=excluded.revision,body=excluded.body');
    function list() {
      const result:Board = { network, scope, revision: 0, testers: [], findings: [], grants: [], upgrades: [] };
      for (const row of rows.all(network)) {
        if (typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 1 || typeof row.body !== 'string')
          throw Error('Invalid community record');
        if (!result.revision) result.revision = row.revision;
        const item:Tester|Ticket = JSON.parse(row.body);
        if (item.kind !== 'tester') item.moves = moves[item.kind === 'finding' ? 'finding' : 'proposal'][item.status].slice();
        if (item.kind === 'tester') result.testers.push(item);
        else result[types[item.kind]].push(item);
      }
      return result;
    }
    function mutate(data:CommunityRequest) {
      requireValue(data && Object.getPrototypeOf(data) === Object.prototype && data.network === network,
        'Local network changed. Reload the page.');
      db.exec('BEGIN IMMEDIATE');
      try {
        const board = list();
        requireValue(data.revision === board.revision, 'Another local change was saved. Refresh this log and retry.');
        const item:ReturnType<typeof change> & {moves?:string[]} = change(board, data, Date.now());
        delete item.moves;
        save.run(network, item.id, board.revision + 1, JSON.stringify(item));
        const updated = list();
        db.exec('COMMIT');
        return updated;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
    return { list, mutate, close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}
