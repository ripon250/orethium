// Compare signed, disposable staking transitions. Only aggregate deterministic
// results are printed. Random keys, addresses, hashes and signatures stay local.
import assert from 'node:assert/strict';
import {applyBlock, checkSupply, createDevGenesis, generateWallet, signTx, UNIT, SUPPLY, PREMINE} from '../ledger/index.mjs';
import {BOOTSTRAP_BOND, EPOCH_LENGTH, EPOCH_REWARD, REWARD_RESERVE, leaderOrder} from '../ledger/economy.mjs';

const ids = [1, 2, 3, 4];
const grant = 20_000 * UNIT;
const principal = 10_000 * UNIT;
const activeStart = EPOCH_LENGTH + 1;
const exitHeight = EPOCH_LENGTH * 9;
const endHeight = EPOCH_LENGTH * 11;
const claimHeights = [EPOCH_LENGTH * 4, endHeight];
const sum = (values:number[]) => values.reduce((a,b) => a + b, 0);
const scenarios = [
  {id:'inactive', targets:[], expected:[20,20,20,20]},
  {id:'spread', targets:[1,2,3,4], expected:[20,20,20,20]},
  {id:'concentrated', targets:[1,1,1,1], expected:[50,10,10,10]},
];

function simulate({id, targets, expected}:typeof scenarios[number]) {
  const treasury = generateWallet();
  const validators = ids.map(() => generateWallet());
  const delegators = ids.map(() => generateWallet());
  const keys = validators.map(w => w.publicKey);
  let s:import('../backend/records.mjs').DevState = createDevGenesis(treasury.address, keys);
  const totalDelegated = targets.length * principal;
  const measured = [0,0,0,0];
  const all = [0,0,0,0];
  const epochs:object[] = [];
  const account = (w:typeof treasury) => s.accounts[w.address];
  const sumOf = (wallets:typeof delegators,field:'balance'|'staked'|'rewards') => sum(wallets.map(w => account(w)?.[field] ?? 0));
  let signedActions = 0;
  let supplyChecks = 0;
  let delegationRewards = 0;
  function audit() {
    assert.ok(checkSupply(s));
    assert.equal(s.supply, SUPPLY);
    assert.equal(s.issued, PREMINE);
    assert.equal(s.economy.mined, 0);
    assert.deepEqual(s.validatorKeys, keys);
    assert.deepEqual(s.economy.validators.map(v => v.id), ids);
    assert.deepEqual(s.economy.validators.map((v: {address:string}) => v.address), validators.map(w => w.address));
    const e = s.economy;
    assert.equal(e.epoch, Math.floor(s.height / EPOCH_LENGTH));
    assert.equal(e.reserve + e.distributed, REWARD_RESERVE);
    // These particular weights divide the reward exactly. No rounding dust.
    assert.equal(e.distributed, e.epoch * EPOCH_REWARD);
    const pending = sum(e.validators.map(v => v.rewards)) + sumOf(delegators, 'rewards');
    assert.equal(e.claimed + pending, e.distributed);
    assert.equal(sumOf(validators, 'balance') + delegationRewards, e.claimed);
    const bonded = s.height >= 2 && s.height < exitHeight ? totalDelegated : 0;
    const active = s.height >= EPOCH_LENGTH && s.height < exitHeight ? totalDelegated : 0;
    assert.equal(sumOf(delegators, 'staked'), bonded);
    assert.equal(sum(e.validators.map(v => v.delegated)), bonded);
    assert.equal(sum(e.validators.map(v => v.active)), active);
    assert.equal(sumOf(delegators,'balance') + bonded, (s.height ? grant*4 : 0) + delegationRewards);
    assert.equal(sum(e.validators.map(v => v.score)), 0);
    supplyChecks++;
  }
  function snapshot() {
    const e = s.economy;
    epochs.push({
      height:s.height, epoch:e.epoch,
      activeByValidatorOth:e.validators.map(v => v.active/UNIT),
      cumulativeProposals:[...all],
      reserveOth:e.reserve/UNIT, distributedOth:e.distributed/UNIT,
      claimedOth:e.claimed/UNIT, unclaimedOth:(e.distributed-e.claimed)/UNIT,
      delegatorClaimsOth:delegationRewards/UNIT,
      validatorClaimsOth:sumOf(validators, 'balance')/UNIT,
    });
  }
  audit();
  snapshot();
  for (let height=1; height<=endHeight; height++) {
    const order = leaderOrder(s);
    assert.deepEqual([...order].sort(),ids);
    const leader = order[0]-1;
    all[leader]++;
    if (height >= activeStart && height <= exitHeight) measured[leader]++;
    const batch:import('../backend/records.mjs').Transaction[] = [];
    const nonces = new Map();
    function add(w:typeof treasury,action:{type:'stake'|'unstake';validator:number;amount:number}|{type:'claimRewards'}|{type:'transfer';to:string;amount:number}) {
      const n = (nonces.get(w.address) ?? account(w)?.nonce ?? 0) + 1;
      batch.push(signTx(w, n, {...action, network:s.network}));
      nonces.set(w.address,n);
    }
    if (height === 1) {
      for (const w of delegators) add(treasury, {type:'transfer', to:w.address, amount:grant});
    }
    if (height === 2 || height === exitHeight) {
      targets.forEach((validator,i) => add(delegators[i], {
        type:height === 2 ? 'stake' : 'unstake', validator, amount:principal,
      }));
    }
    if (claimHeights.includes(height)) {
      for (const w of validators) add(w, {type:'claimRewards'});
      if (totalDelegated) for (const w of delegators) add(w, {type:'claimRewards'});
    }
    const previousLiquid = sumOf(delegators,'balance');
    s = applyBlock(s,batch,height,1_800_000_000_000 + height*1000);
    signedActions += batch.length;
    if (claimHeights.includes(height)) {
      delegationRewards += sumOf(delegators,'balance') - previousLiquid;
      assert.equal(s.economy.claimed,s.economy.distributed);
    }
    audit();
    if (height % EPOCH_LENGTH === 0) snapshot();
  }
  assert.deepEqual(measured, expected);
  assert.equal(sum(all),endHeight);
  assert.ok(all.every(n => n>0));
  assert.equal(s.economy.claimed,endHeight/EPOCH_LENGTH*EPOCH_REWARD);
  const expectedDelegatorClaims = targets.length ? 100 * UNIT : 0;
  assert.equal(delegationRewards,expectedDelegatorClaims);
  for (const accountKey of delegators) {
    assert.equal(account(accountKey).staked,0);
    assert.equal(account(accountKey).balance,grant + expectedDelegatorClaims/4);
  }
  return {
    id, delegatedByValidatorOth:ids.map(i=>targets.filter((v: number)=>v===i).length*principal/UNIT),
    proposalsDuringActiveWindow:measured, proposerSharePct:measured.map(n=>n*100/sum(measured)),
    proposalsAllBlocks:all, delegatorClaimsOth:delegationRewards/UNIT,
    validatorClaimsOth:sumOf(validators,'balance')/UNIT,
    finalReserveOth:s.economy.reserve/UNIT, principalReleasedOth:totalDelegated/UNIT,
    signedActions, supplyChecksIncludingGenesis:supplyChecks, epochs,
  };
}

const results = scenarios.map(simulate);
assert.equal(results[1].delegatorClaimsOth,results[2].delegatorClaimsOth);
assert.equal(results[1].finalReserveOth,results[2].finalReserveOth);
console.log(JSON.stringify({
  version:'0.5.0',
  scope:'Synthetic local ledger execution with signed actions and scheduled proposers. No live votes, operator downtime, prices or returns are modeled.',
  units:'OTH unless a field specifies counts, heights or percent. Validator arrays are ordered 1 through 4.',
  parameters:{
    premineOth:PREMINE/UNIT, mineableOth:(SUPPLY-PREMINE)/UNIT,
    supplyOth:SUPPLY/UNIT, rewardReserveOth:REWARD_RESERVE/UNIT, epochRewardOth:EPOCH_REWARD/UNIT,
    epochLength:EPOCH_LENGTH, validatorIds:ids, selfBondEachOth:BOOTSTRAP_BOND/UNIT,
    fundedWallets:4, initialFundingEachOth:grant/UNIT, fundingHeight:1, delegationHeight:2,
    activeWindowInclusive:[activeStart,exitHeight], claimHeights, releaseHeight:exitHeight, endHeight,
  },
  scenarios:results,
  verified:{
    blocksSimulated:results.length*endHeight,
    supplyChecksIncludingGenesis:sum(results.map(r=>r.supplyChecksIncludingGenesis)),
    fixedMembers:true, expectedProposerCounts:true, reserveAndClaimsReconciled:true,
    allDelegatedPrincipalReleased:true, supplyOth:SUPPLY/UNIT,
    issuedOth:PREMINE/UNIT, minedOth:0,
  },
},null,2));
