import type {CommunityRequest} from '../backend/services/community.mjs';
// The wire tests exercise partial requests, including intentionally invalid fields.
import {fixtureValue} from '../tools/fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempDisposableSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openCommunity} from '../services/community.mjs';

const network = 'a'.repeat(64);
const writer = (db:ReturnType<typeof openCommunity>) => (fields:object) => db.mutate({network,revision:db.list().revision,...fields} as CommunityRequest);
const tester = {op:'tester',alias:'Orbit 01',focus:'wallet'};
const finding = {op:'finding',testerId:'T-001',title:'Display test',details:'Test memo <sample> on narrow screens',severity:'high'};
function fixture(t: import('node:test').TestContext) {
  const db = openCommunity(':memory:',network);
  t.after(() => db.close());
  const put = writer(db);
  put(tester);
  put({...tester,alias:'Orbit 02',focus:'review'});
  return {db,put};
}

test('fresh board, durable restart, network isolation and stale writer rejection', () => {
  const dir = mkdtempDisposableSync(join(process.env.OTH_TEST_TMP || tmpdir(),'oth-community-'));
  const path = join(dir.path,'records.sqlite');
  let db:Awaited<ReturnType<typeof openCommunity>>|undefined, other:Awaited<ReturnType<typeof openCommunity>>|undefined;
  try {
    db = openCommunity(path,network);
    other = openCommunity(path,network);
    assert.equal(db.list().revision,0);
    const first = writer(db)(tester);
    assert.throws(() => fixtureValue(other).mutate({network,revision:0,...tester} as CommunityRequest),/Refresh/);
    db.close();
    db = openCommunity(path,'b'.repeat(64));
    assert.equal(db.list().testers.length,0);
    assert.throws(() => writer(fixtureValue(db))(tester),/network/);
    db.close();
    db = openCommunity(path,network);
    assert.deepEqual(db.list(),first);
  } finally { db?.close(); other?.close(); dir.remove(); }
});

test('local identities and findings validate structure, lengths and enumerations', t => {
  const {db,put} = fixture(t);
  assert.throws(() => put({...tester,alias:'orbit 01'}),/exists/);
  assert.throws(() => put({...tester,alias:'<review>'}),/letters/);
  assert.throws(() => put({...finding,testerId:'T-009'}),/tester/);
  assert.throws(() => put({...finding,title:'Bad\u202etext'}),/plain/);
  assert.throws(() => put({...finding,severity:'false'}),/Choose/);
  assert.throws(() => put({...finding,payment:true}),/Unexpected/);
  assert.throws(() => put({op:'pay'}),/Unknown/);
  assert.equal(db.list().revision,2);
});

test('triage, failed retest, resolution and reopening preserve a review trail', t => {
  const {put} = fixture(t);
  const row = put(finding).findings[0];
  const event = {op:'review',id:row.id,reviewerId:'T-002',status:'triaged',severity:'medium',bounty:'candidate',note:'Verified locally'};
  assert.throws(() => put({...event,reviewerId:row.testerId}),/author/);
  assert.throws(() => put({...event,status:'resolved'}),/step/);
  assert.throws(() => put({...event,status:'declined'}),/ineligible/);
  for (const status of ['triaged','retest','triaged','retest','resolved']) put({...event,status});
  const result = put({...event,note:'Reopened after regression'}).findings[0];
  assert.equal(result.history.length,6);
  assert.equal(result.status,'triaged');
  assert.equal(result.severity,'medium');
  assert.equal(result.bounty,'candidate');
  assert.equal(result.details,finding.details);
});

test('advisory grants and upgrades retain previous drafts and cannot execute', t => {
  const {put} = fixture(t);
  const base = {title:'Sample milestone',details:'Report test coverage'};
  for (const [op,fields] of Object.entries({grant:{amountOTH:100,milestone:'Publish results'},
    upgrade:{height:300,version:'0.5.0',rollback:'Restore prior test build'}})) {
    const submit = {op,testerId:'T-001',...base,...fields};
    const key = op === 'grant' ? 'grants' : 'upgrades';
    assert.throws(() => put({...submit,...(op==='grant'?{amountOTH:1001}:{height:-1})}));
    const {id} = put(submit)[key][0];
    const vote = {op:'review',id,reviewerId:'T-002',status:'review',note:'Review started'};
    put(vote);
    const edit = {op:'revise',id,...base,...fields,title:'Updated milestone'};
    assert.throws(() => put(edit),/editable/);
    put({...vote,status:'changes'});
    const next = put(edit)[key][0];
    const last=fixtureValue(next.history.at(-1));
    assert('prior' in last && last.prior && typeof last.prior==='object' && 'title' in last.prior);
    assert.equal(last.prior.title,base.title);
    assert.equal(next.status,'draft');
    put(vote);
    assert.equal(put({...vote,status:'recommended'})[key][0].status,'recommended');
    assert.throws(() => put({...vote,status:'execute'}),/step/);
  }
});
