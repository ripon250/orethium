// No DNS, wildcard bind, public interface, address discovery or unsigned
// overrides. All addresses participate in the signed ceremony.
import {isIPv4} from 'node:net';
import {check, committeeIds} from './protocol.mjs';

export const PRIVATE_PROTOCOL='orethium-private-servers/1';
export function endpointScope(host:unknown) {
  if (host==='127.0.0.1') return 'rehearsal';
  check(typeof host==='string' && isIPv4(host),'Use a literal private IPv4 address');
  const [a,b,,d]=host.split('.').map(Number);
  check((a===10 || (a===172 && b>=16 && b<=31) || (a===192 && b===168)) &&
    d!==0 && d!==255,'Use a private unicast IPv4 address');
  return 'private';
}

export function privateRoutes(members:ReadonlyArray<{id:number,peerHost:string,peerPort:number}>) {
  check(Array.isArray(members),'Expected validator endpoints');
  const ids=committeeIds(members.length);
  const endpoints=Array.from(members,(m,i)=>{
    check(m?.id===i+1 && Number.isInteger(m.peerPort) && m.peerPort>=1024 && m.peerPort<=65535,
      'Invalid validator endpoint');
    return Object.freeze({id:m.id,host:m.peerHost,port:m.peerPort});
  });
  const scopes=new Set(endpoints.map(e=>endpointScope(e.host)));
  check(scopes.size===1,'Cannot mix a loopback rehearsal and private hosts');
  const [scope]=scopes;
  if (scope==='private') {
    check(new Set(endpoints.map(e=>e.host)).size===ids.length,'Each validator needs a distinct private IP');
  }
  check(new Set(endpoints.map(e=>e.port)).size===ids.length,'Duplicate validator peer port');
  return Object.freeze({scope,endpoints:Object.freeze(endpoints)});
}
