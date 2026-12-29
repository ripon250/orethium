import {readFileSync, statSync, writeFileSync} from 'node:fs';
import {check} from '../network/protocol.mjs';
import {manifest, verifyManifest, verifyArtifacts, testGenesis, inspectGenesis, review, makeTrial, verifyTrial} from './checks.mjs';
import {fixture, gate, rehearse} from './rehearse.mjs';

const reportFile = new URL('../evidence/readiness.json',import.meta.url);
const json = (obj:unknown) => JSON.stringify(obj,null,2) + '\n';
function read(path: string|URL) {
  check(path,'Missing JSON input path');
  const info = statSync(path);
  check(info.isFile() && info.size <= 2_097_152,'Input must be a regular JSON file up to 2 MiB');
  return JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
}
function saveNew(path: string,value:unknown) {
  check(path && /\.json$/i.test(path),'Specify a new JSON filename');
  writeFileSync(path,json(value),{flag:'wx'});
}
/** @param {string[]} argv */
async function run(argv:string[]) {
  const [action,arg,...extra]=argv;
  check(!extra.length,'Too many arguments');
  switch (action) {
    case 'manifest': {
      const data = manifest();
      if (arg) saveNew(arg,data);
      return data;
    }
    case 'verify': return verifyManifest(read(arg));
    case 'artifacts': return verifyArtifacts(arg);
    case 'genesis': {
      const state = arg ? read(arg) : testGenesis();
      return {source:arg?'supplied':'disposable', ...inspectGenesis(state)};
    }
    case 'review': return review(arg ? read(arg) : fixture());
    case 'ballot': {
      const trial = makeTrial(testGenesis().network,manifest().sha256,2);
      if (arg) saveNew(arg,trial);
      return {scope:'Synthetic panel', ...verifyTrial(trial,trial.context)};
    }
    case 'check-ballot': {
      const trial = read(arg);
      const context = {...trial.context,manifestSHA256:manifest().sha256,height:2};
      return {scope:'Packet consistency only. Roster and network supplied by the packet.', ...verifyTrial(trial,context)};
    }
    case 'rehearse': {
      check(!arg || arg === '--save','Expected rehearse [--save]');
      const result = await rehearse();
      if (arg) writeFileSync(reportFile,json(result));
      return result;
    }
    case 'gate': {
      const publicMode = arg === '--public';
      const decision = gate(read(publicMode || !arg ? reportFile : arg));
      if (!decision.localPassed) process.exitCode = 1;
      if (publicMode) process.exitCode = 2;
      return decision;
    }
    default: throw Error('Expected manifest, verify, artifacts, genesis, review, ballot, check-ballot, rehearse or gate');
  }
}
try {
  process.stdout.write(json(await run(process.argv.slice(2))));
} catch (e) {
  process.stderr.write(json({localPassed:false,publicLaunch:false,error:e instanceof Error?e.message:String(e)}));
  process.exitCode = 1;
}
