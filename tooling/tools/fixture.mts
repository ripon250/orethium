import {validAddress} from '../ledger/index.mjs';

export function fixtureAddress(value:unknown): `OTH${string}` {
  if (!validAddress(value)) throw Error('Expected a valid mixed-case wallet address');
  return value;
}

// Required observations in disposable test runs must be present before use.
// In particular, a missing response cannot pass a comparison with a zero value.
export function fixtureValue<T>(value:T): NonNullable<T> {
  if (value===null || value===undefined) throw Error('Missing expected fixture value');
  return value;
}
