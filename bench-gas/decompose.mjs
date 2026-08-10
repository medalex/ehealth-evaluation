// Additive gas decomposition of ONE verifyAndRecord transaction.
//
// The previous run reported pairing / CLASS A+C / full path as three SEPARATE transactions,
// which cannot be added: each standalone call pays its own 21000 base and its own calldata,
// and only the full path pays for the registry SSTORE and the event. This bench instead
// attributes the gas of a single transaction, so the components sum to that transaction's
// measured total.
//
// Method: gasleft() deltas at stage boundaries inside a probe that mirrors the deployed
// AcceptanceGate/DecisionRegistry logic (bench-gas/contracts/GasProbe.sol), deployed on the
// same chain and reading the same live verifier + governance state. gasleft() costs gas, so
// EVERY proof is also sent through the REAL, uninstrumented gate; both totals are reported
// and the difference is the instrumentation overhead, measured rather than assumed.
//
//   node bench-gas/decompose.mjs [--runs 20]

import { ethers } from 'ethers';
import solc from 'solc';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfig, fetchAddresses, provider, memberSigner, ABI } from '../lib/rpc.mjs';
import { writeCsv } from '../lib/csv.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const RUNS = Number(process.argv.includes('--runs') ? process.argv[process.argv.indexOf('--runs') + 1] : 20);

// Post-Istanbul calldata pricing; the residual would expose it if the chain priced otherwise.
const G_TX = 21000, G_CALLDATA_ZERO = 4, G_CALLDATA_NONZERO = 16;

const calldataCost = (hex) => {
  const b = ethers.getBytes(hex);
  let zero = 0, nonzero = 0;
  for (const x of b) (x === 0 ? zero++ : nonzero++);
  return { bytes: b.length, zero, nonzero, gas: zero * G_CALLDATA_ZERO + nonzero * G_CALLDATA_NONZERO };
};

const stats = (xs) => ({
  n: xs.length,
  mean: Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100,
  min: Math.min(...xs), max: Math.max(...xs),
});

function compileProbe() {
  const input = {
    language: 'Solidity',
    sources: { 'GasProbe.sol': { content: readFileSync(join(__dir, 'contracts', 'GasProbe.sol'), 'utf8') } },
    settings: { optimizer: { enabled: true, runs: 200 }, outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const errs = (out.errors || []).filter((e) => e.severity === 'error');
  if (errs.length) { errs.forEach((e) => console.error(e.formattedMessage)); throw new Error('probe compilation failed'); }
  const pick = (n) => ({ abi: out.contracts['GasProbe.sol'][n].abi, bytecode: '0x' + out.contracts['GasProbe.sol'][n].evm.bytecode.object });
  return { gate: pick('AcceptanceGateProbe'), registry: pick('DecisionRegistryProbe') };
}

async function main() {
  const cfg = loadConfig();
  const prov = provider(cfg.evmRpc);
  const addr = await fetchAddresses(cfg.evmApi);
  if (!addr.gate) throw new Error('evm /health does not report a gate address — is the stack on the released image?');

  const batchPath = join(__dir, 'fixtures', 'batch.json');
  if (!existsSync(batchPath)) throw new Error('bench-gas/fixtures/batch.json missing — harvest live proofs first');
  const batch = JSON.parse(readFileSync(batchPath, 'utf8'));
  if (batch.length < RUNS) throw new Error(`batch has ${batch.length} proofs, need ${RUNS} distinct ones`);

  const signer = memberSigner(cfg.mnemonic, 0, prov);
  const nm = new ethers.NonceManager(signer);
  const deployer = await signer.getAddress();

  // The probe registry only accepts its probe gate, and the gate needs the registry: predict
  // the gate's CREATE address so both pointers stay immutable (same trick index.js uses).
  const art = compileProbe();
  const nonce = await prov.getTransactionCount(deployer, 'latest');
  const predictedGate = ethers.getCreateAddress({ from: deployer, nonce: nonce + 1 });
  const regFactory = new ethers.ContractFactory(art.registry.abi, art.registry.bytecode, nm);
  const probeReg = await (await regFactory.deploy(predictedGate)).waitForDeployment();
  const gateFactory = new ethers.ContractFactory(art.gate.abi, art.gate.bytecode, nm);
  const probeGate = await (await gateFactory.deploy(addr.verifier, addr.governance, await probeReg.getAddress())).waitForDeployment();
  if ((await probeGate.getAddress()).toLowerCase() !== predictedGate.toLowerCase()) throw new Error('probe address prediction failed');
  console.log(`[decompose] probe gate=${await probeGate.getAddress()} registry=${await probeReg.getAddress()}`);

  const realGate = new ethers.Contract(addr.gate, ABI.gate, nm);
  const asCalldata = (p) => [
    [p.pi_a[0], p.pi_a[1]],
    [[p.pi_b[0][1], p.pi_b[0][0]], [p.pi_b[1][1], p.pi_b[1][0]]],
    [p.pi_c[0], p.pi_c[1]],
  ];

  const acc = { total_real: [], total_probe: [], pairing: [], classAread: [], classAhash: [], classC: [],
                call: [], store: [], evt: [], calldata: [], residual: [], overhead: [] };
  let cd0 = null;

  for (let i = 0; i < RUNS; i++) {
    const { proof, publicSignals } = batch[i];
    const [pA, pB, pC] = asCalldata(proof);

    const data = realGate.interface.encodeFunctionData('verifyAndRecord', [pA, pB, pC, publicSignals]);
    const cd = calldataCost(data); if (!cd0) cd0 = cd;

    // 1. production path, uninstrumented — the headline total.
    const rReal = await (await realGate.verifyAndRecord(pA, pB, pC, publicSignals)).wait();
    // 2. the same proof through the probe — same cold slot in ITS OWN registry.
    const rProbe = await (await probeGate.verifyAndRecord(pA, pB, pC, publicSignals)).wait();

    const log = rProbe.logs.map((l) => { try { return probeGate.interface.parseLog(l); } catch { return null; } })
      .find((p) => p && p.name === 'Stages');
    const s = log.args;
    const [pairing, classAread, classAhash, classC, call, store, evt] =
      [s.pairing, s.classAread, s.classAhash, s.classC, s.call, s.store, s.evt].map(Number);

    const totalProbe = Number(rProbe.gasUsed), totalReal = Number(rReal.gasUsed);
    const attributed = G_TX + cd.gas + pairing + classAread + classAhash + classC + call + store + evt;

    acc.total_real.push(totalReal); acc.total_probe.push(totalProbe);
    acc.pairing.push(pairing); acc.classAread.push(classAread); acc.classAhash.push(classAhash); acc.classC.push(classC);
    acc.call.push(call); acc.store.push(store); acc.evt.push(evt);
    acc.calldata.push(cd.gas);
    acc.residual.push(totalProbe - attributed);
    acc.overhead.push(totalProbe - totalReal);
    process.stdout.write(`\r[decompose] run ${i + 1}/${RUNS}`);
  }
  console.log('');

  const summary = Object.fromEntries(Object.entries(acc).map(([k, v]) => [k, stats(v)]));
  summary.calldata_bytes = cd0;

  // Step 5 — CLASS A hashing as a function of vector length. Isolates the keccak by
  // subtracting the intrinsic cost and this call's own calldata, so what remains is the
  // hashing + memory work over N words. Supports the claim that on-chain cost tracks the
  // PUBLIC INPUT VECTOR, not the circuit.
  const hashScaling = [];
  for (const n of [1, 2, 4, 8, 12, 16, 20, 24, 32]) {
    const v = Array.from({ length: n }, (_, i) => BigInt(i + 1));
    const est = Number(await probeGate.hashWords.estimateGas(v));
    const cd = calldataCost(probeGate.interface.encodeFunctionData('hashWords', [v]));
    hashScaling.push({ words: n, estimateGas: est, calldataGas: cd.gas, execution: est - G_TX - cd.gas });
  }
  summary.classA_hash_scaling = hashScaling;
  return { summary, addr, prov, probeGate, nm, cfg };
}

export default main;

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(({ summary }) => {
    writeFileSync(join(__dir, 'fixtures', 'decomposition.json'), JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary, null, 2));
  }).catch((e) => { console.error('[decompose] FAILED:', e.message); process.exit(1); });
}
