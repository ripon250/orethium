# Genesis and tokenomics · Local reference

**Orethium · OTH · Six decimal places · 1,000,000 atomic units per OTH**

A fresh local installation issues **200,000,000 OTH** at genesis. The other **800,000,000 OTH** are available exclusively through eligible mining claims. The hard cap is **1,000,000,000 OTH**. These rules govern one local development network.

| Allocation | OTH | Share of cap |
| --- | ---: | ---: |
| Local treasury and faucet | 149,960,000 | 14.996% |
| Staking reserve | 50,000,000 | 5.000% |
| Four validator self-bonds of 10,000 each | 40,000 | 0.004% |
| Mining allocation, unissued at genesis | 800,000,000 | 80.000% |
| **Hard cap** | **1,000,000,000** | **100.000%** |

## How balances move

- Ordinary transfers have no base fee. Sponsored relay charges the authorized sponsor 1,000 atomic units, or 0.001 OTH, for the treasury. Faucet grants come from the treasury.
- An epoch lasts 10 blocks. Up to 25 OTH per epoch moves from the existing reserve into earned rewards. Active stake determines shares. Each allocation rounds down to atomic units and the remainder stays in reserve. At equal starting weights each operator accrues 6.25 OTH in the first unchanged epoch.
- New delegations become active at an epoch boundary. Release takes effect immediately. Stake affects proposer scheduling. Three distinct votes remain necessary for a certificate. Each CLI validator must supply both signatures on its vote.
- Verified conflicting votes for the same past height can move 10% of the offending validator's remaining self-bond, rounded down, to the treasury. The same validator and height can be penalized once.

## Mining and halvings

The [work rules](../ledger/mining.mjs) bind each challenge to the network, account, next nonce and epoch. The SHA-256 target starts at 18 leading zero bits and can change within 18–22 bits under the [adaptive policy](../FEATURES-11.md#governance-and-mining). The owner signs the claim and three validators must certify the block. Only one mining claim can appear per block. Mining grants no validator votes.

Slot 1 opens with the first finalized block. Its UTC timestamp anchors a **50-year schedule**. Each of 25 two-year eras contains 105,192 slots. Each anniversary uses the original date and time. February 29 becomes February 28 in a year without a leap day and returns to February 29 when possible. The 2,629,800 slots last about ten minutes each. Use the ledger’s `nextUnlockAt` for the exact boundary.

The first proof can earn up to **3,802.570652 OTH**. The budget weight halves 24 times, with the maximum per proof rounded up to a micro-OTH. Era 2 permits up to 1,901.285326 OTH and era 25 permits up to 0.000227 OTH. See the [integer formula](../ledger/README.md#reward-slots-and-halvings).

Unused amounts carry forward. The next proof can earn less than the maximum if available funds are low. The schedule cannot release more than 800 million OTH. Eligibility closes at the 50th UTC anniversary. Inactivity can leave part of the cap unissued. Opening a slot does not credit a balance.

## Simulate the schedule

Run `node tools/emission-simulation.mjs` from the project root to model the full schedule without a node or wallet. The [saved simulation](../evidence/emission.json) starts on December 28, 2026 at midnight UTC and closes on December 28, 2076 at midnight UTC. It checks all 2,629,800 slots.

| Simulated claims | Mined OTH | Total issued OTH | Unissued OTH |
| --- | ---: | ---: | ---: |
| Every positive release | 800,000,000 | 1,000,000,000 | 0 |
| Every second slot | 400,000,000.559256 | 600,000,000.559256 | 399,999,999.440744 |
| None | 0 | 200,000,000 | 800,000,000 |

Issuing the entire budget requires successful claims before the cutoff. The model assumes valid work and does not predict device speed or network throughput.

Read `emission.startedAt`, `emission.nextUnlockAt`, `emission.endsAt` and `emission.reward` from `/api/status`. The start time is an estimate until the first block finalizes. An exhausted budget pauses work while the schedule remains open.

## Reconcile a run

Sum liquid balances, delegated units, liquidity pools, self-bonds, multisignature balances, protected savings, time-locked escrows, token holder fee vaults, pending staking rewards and the remaining staking reserve. Do not double-count historical rewards or the validator counters that summarize delegated principal. The result must equal `issued`. Each block checks three independent totals.

- `issued = 200,000,000 × 1,000,000 + economy.mined` in atomic units.
- `economy.reserve + economy.distributed = 50,000,000 × 1,000,000` in atomic units.
- The sum of per-account mining totals equals `economy.mined`, bounded by the unlocked amount and the 800,000,000 OTH allocation.

The chain label is `orethium-local-1`. The network identifier is SHA3-256 of the UTF-8 JSON array `["OTH/EMISSION/3", treasury, ...validatorKeys]`, with the four public keys in committee order. The genesis block hash is a separate verification pin. Use a new directory for the current emission domain. Preserve older journals with their matching software.

Check [ledger accounting](../ledger/index.mjs), [staking rules](../ledger/economy.mjs), [emission rules](../ledger/emission.mjs) and `node tools/economic-simulation.mjs`. Any public distribution, vesting, incentives or monetary policy requires a separate decision.
