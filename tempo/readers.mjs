// The company (its org's admin) lets a reader read its zone account, or stops it. Local zone only.
//     node readers.mjs grant <reader name>     node readers.mjs revoke <reader name>
// One-time setup done by the zone's operator first: the portal names a registrar on Tempo (setIdentityConfig), the
// registrar creates the company's org on the zone (createOrg, admin = the company). Org id 1 here.
import fs from 'node:fs'
import { parseAbi } from 'viem'
import { writeContract, waitForTransactionReceipt, readContract } from 'viem/actions'
import { acct, zone, zoneChain } from './scenario.mjs'
const IDENTITY = '0x1c00000000000000000000000000000000000003'
const abi = parseAbi(['function addMembers(uint64 orgId, address[] accounts)', 'function setReader(uint64 orgId, address reader, bool allowed)',
  'function orgOf(address account) view returns (uint64)', 'function canRead(address account) view returns (bool)'])
const [what, readerName] = process.argv.slice(2)
const company = acct('company'), reader = acct(readerName)
const z = await zone(company)
const send = async (functionName, args) => {
  const hash = await writeContract(z, { address: IDENTITY, abi, functionName, args, chain: zoneChain, gas: 1_000_000n })
  const r = await waitForTransactionReceipt(z, { hash })
  if (r.status !== 'success') throw new Error(`${functionName} failed`)
}
const ORG = 1n
if ((await readContract(z, { address: IDENTITY, abi, functionName: 'orgOf', args: [company.address] })) !== ORG) await send('addMembers', [ORG, [company.address]])
await send('setReader', [ORG, reader.address, what === 'grant'])
const zr = await zone(reader)
console.log(`${readerName} ${what === 'grant' ? 'may' : 'may no longer'} read the company; canRead says`,
  await readContract(zr, { address: IDENTITY, abi, functionName: 'canRead', args: [company.address], account: reader.address }))
