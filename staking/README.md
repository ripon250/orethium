# Staking and validator election laboratory

**Offline simulation with synthetic units.** This directory contains an independent model for comparing staking rules. It has no connection to the wallet, ledger, faucet or running validator committee. Changing the example never changes OTH balances, delegation rights or consensus. There is no issuance, yield, payout or promised return.

The [development ledger](../ledger/README.md#epochs-and-penalties) uses a separate 50,000,000 OTH staking reserve funded by the 20% premine. Only signed work proofs can issue any of the 800,000,000 mineable OTH. To exercise the actual staking transitions locally, run `node tools/economic-simulation.mjs` from the project root.

## Run the example

Use Node.js 24.21 or newer. From the Orethium project root, run the following commands.

```sh
node staking/cli.mjs
node staking/cli.mjs --check
node --test staking/staking.test.mjs
```

The first command writes the scenario inputs and calculated results to standard output as JSON. The second regenerates them and compares every field with [example-results.json](./example-results.json). It exits with an error on any discrepancy. The tests exercise the simulation independently. The model uses only Node.js built-ins.

Each run creates fresh, temporary ML-DSA-65 key pairs and signs the simulated votes with Node's cryptographic library. The output omits keys and randomized signatures. Only the deterministic results of signature verification and accounting enter the published example.

## What the example shows

Five fictional accounts start with 1,000 units each. Four operators compete for three seats. Operators need 100 units of their own stake for eligibility. The fifth account can contribute to multiple candidates.

| Epoch | Elected voting weights | Event |
|---|---|---|
| 0 | None | The model reserves 1,000 units pending activation. |
| 1 | A 300, B 300, C 300 | Two votes totaling 600 of 900 fail the strict threshold. All three pass. Bob requests exit of his 200-unit self-bond. |
| 2 | A 300, C 300, D 100 | Bob leaves the committee. Two conflicting votes from epoch 1 verify while his funds are still locked. The model withholds 20 units. The guest delegates another 250 units to D. |
| 3 | D 350, A 300, C 300 | A and C have 600 of 950 and fail. A and D have 650 of 950 and pass. Both pairs contain two validators. |
| 4 | D 350, A 300, C 300 | Bob regains 180 of the original 200 units. |
| 5 | D 350, A 300, C 300 | The guest's 100-unit delegation to B returns in full. |

At the end, 4,030 units are available, 950 remain bonded and 20 are withheld. The sum remains 5,000. The example's minimum bond, delay and penalty are adjustable experimental inputs. They have no role in the running network.

## Model rules

- **Registration.** Each candidate has one distinct ID, operator and canonical ML-DSA-65 public key. The candidate registry remains fixed during a run.
- **Delegation.** The model reserves units immediately and activates them next epoch. Operators bond by delegating to their own candidate. An eligible candidate's weight includes self-bond and active third-party delegations. Delegating to a candidate does not guarantee a seat.
- **Election.** Rank eligible candidates by decreasing weight, then by ascending ASCII validator ID on ties. Fill up to the configured seat count. Unselected candidates' bonds stay locked and carry no committee vote.
- **Exit.** Partial and full exits remove voting power at the next boundary. A request in epoch 1 with a two-epoch delay deactivates at epoch 2 and unlocks at epoch 4. Units already scheduled for exit cannot be requested twice.
- **Voting.** Count each elected validator at most once on the same laboratory, epoch, height, round and target. The threshold is the integer floor of twice the elected weight divided by three, plus one. An empty committee cannot pass. Integer calculations avoid floating-point threshold errors.
- **Evidence.** Two verified signatures by the same elected validator for different targets at identical coordinates establish a conflict. Evidence must arrive within the configured unbonding window. An epoch 1 conflict with a two-epoch delay can be reported through epoch 3. Identical targets, stale evidence and repeat penalties are rejected.
- **Penalty.** Apply the configured basis points to historical self-bond only, rounded up to a whole unit. Withheld units stay in a separate accounting bucket. The operator is permanently disqualified in this simulation. Pending delegations are refunded and active positions begin exit at the next boundary. Existing exit deadlines remain unchanged. The current voting denominator stays fixed and the offender can no longer sign a counted vote. This can temporarily prevent a supermajority.
- **Conservation.** At every transition, the sum of available, pending, bonded, unbonding and withheld units must equal the starting total. No action can create additional units.

## Use a different scenario

Import the model into a local Node.js module. The following example assumes a file at the project root.

```js
import { createLab, makeLabIdentity } from './staking/index.mjs'
const candidate = makeLabIdentity()
const lab = createLab({
  laboratory: 'ExampleTwo',
  balances: { owner: 120, guest: 75 },
  validators: [{ id: 'A', operator: 'owner', publicKey: candidate.publicKey }],
  seats: 1,
  minimumSelfBond: 100,
  unbondEpochs: 2,
  penaltyBps: 1000,
})
lab.delegate('owner', 'A', 100)
lab.delegate('guest', 'A', 50)
console.log(lab.advanceEpoch().committee)
console.log(lab.undelegate('guest', 'A', 20))
```

See [scenario.mjs](./scenario.mjs) for signed votes, weighted tallies and conflict reports. Keep the synthetic identities isolated and give each distinct experiment its own laboratory ID. No production keys are needed.

## Limits

The caller controls the clock and all simulated accounts. The model assumes authenticated delegation commands and validates only the vote signatures. An operator can advance the simulation even if the committee cannot reach quorum. No production rule for that situation is implied. The laboratory does not model open enrollment, a distributed election, network latency, proposer rotation, economic security, governance legitimacy, key custody or financial returns. The live four-validator network retains its separate fixed voting rules.
