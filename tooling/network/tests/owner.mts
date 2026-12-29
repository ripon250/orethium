// Runs in a disposable subprocess for the ungraceful shutdown test.
import {openNetwork} from '../index.mjs';
if (process.send) {
  const network = await openNetwork({
    dir:process.argv[2],
    genesis:{height:0,timestamp:5,balance:100},
    ledgerModule:new URL('./transition.mjs',import.meta.url)
  });
  await network.propose([{value:2}]);
  process.send(network.status().map((v:{pid:number})=>v.pid));
}
