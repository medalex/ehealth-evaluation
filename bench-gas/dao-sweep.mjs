// Governance SETTLEMENT cost as a function of DAO size.
//
// propose and vote are single-transaction costs. Settling one escalated conflict is
// propose + k votes, where k = max(1, ceil(n * quorum% / 100)) — the rule the deployer
// (ehealth-evm/index.js) applies; the contract itself only enforces 0 < k <= n.
//
// A fresh MinimalGovernance instance is deployed per n from the PRODUCTION source with the
// same solc settings, on the same chain. The production instance is not touched.
//
// The threshold-crossing vote is reported separately from the earlier ones: it flips
// approved, writes isApproved[hash] and emits Approved, so averaging it in would hide the
// one step that actually differs.
//
//   node bench-gas/dao-sweep.mjs [--runs 10]

import { ethers } from 'ethers';
import solc from 'solc';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadConfig, provider, memberSigner } from '../lib/rpc.mjs';

const __dir = dirname(fileURLToPath(import.meta.url));
const RUNS = Number(process.argv.includes('--runs') ? process.argv[process.argv.indexOf('--runs') + 1] : 10);
const SIZES = (process.env.DAO_SIZES ?? '3,4,5,6,7').split(',').map(Number);
const QUORUM_PERCENT = Number(process.env.DAO_PERCENT ?? 60);
const EVM_DIR = process.env.EVM_DIR ?? join(__dir, '..', '..', 'ehealth-evm');

// Same rule as ehealth-evm/index.js.
const thresholdFor = (n) => Math.max(1, Math.ceil((n * QUORUM_PERCENT) / 100));

const stats = (xs) => ({
  n: xs.length,
  mean: Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 100) / 100,
  min: Math.min(...xs), max: Math.max(...xs),
});

function compileGovernance() {
  const src = readFileSync(join(EVM_DIR, 'contracts', 'MinimalGovernance.sol'), 'utf8');
  const out = JSON.parse(solc.compile(JSON.stringify({
    language: 'Solidity',
    sources: { 'MinimalGovernance.sol': { content: src } },
    settings: { optimizer: { enabled: true, runs: 200 }, outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } } },
  })));
  const errs = (out.errors || []).filter((e) => e.severity === 'error');
  if (errs.length) { errs.forEach((e) => console.error(e.formattedMessage)); throw new Error('governance compilation failed'); }
  const c = out.contracts['MinimalGovernance.sol'].MinimalGovernance;
  return { abi: c.abi, bytecode: '0x' + c.evm.bytecode.object };
}

async function main() {
  const cfg = loadConfig();
  const prov = provider(cfg.evmRpc);
  const art = compileGovernance();

  const maxN = Math.max(...SIZES);
  const signers = Array.from({ length: maxN }, (_, i) => memberSigner(cfg.mnemonic, i, prov));
  const addrs = await Promise.all(signers.map((s) => s.getAddress()));

  // Explicit nonce from the MINED count on every send: these accounts are shared with the
  // running node, so a cached nonce drifts (and ganache's pending count lags a mined tx).
  const send = async (signer, build) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const nonce = await prov.getTransactionCount(await signer.getAddress(), 'latest');
        return await (await build({ nonce })).wait();
      } catch (e) {
        if (attempt >= 4 || !/nonce/i.test(e.message || '')) throw e;
        await new Promise((r) => setTimeout(r, 60));
      }
    }
  };

  const rows = [];
  for (const n of SIZES) {
    const k = thresholdFor(n);
    const members = addrs.slice(0, n);
    const factory = new ethers.ContractFactory(art.abi, art.bytecode, signers[0]);
    const gov = await (await factory.deploy(members, k)).waitForDeployment();
    const govAddr = await gov.getAddress();
    const deployGas = Number((await prov.getTransactionReceipt(gov.deploymentTransaction().hash)).gasUsed);

    // Per-vote-INDEX, not just final/non-final: the first vote writes voteCount 0->1 (a
    // zero-to-nonzero SSTORE) while later ones only bump it, so lumping them together hides
    // a real step. byIndex[v] collects the v-th vote of each settlement.
    const acc = { propose: [], voteFinal: [], settlement: [], byIndex: Array.from({ length: k }, () => []) };
    for (let r = 0; r < RUNS; r++) {
      const hash = ethers.hexlify(ethers.randomBytes(32)); // fresh slots every settlement
      const pr = await send(signers[0], (o) => gov.connect(signers[0]).propose(hash, o));
      const ev = pr.logs.map((l) => { try { return gov.interface.parseLog(l); } catch { return null; } })
        .find((p) => p && p.name === 'Proposed');
      const id = ev.args.id;
      let total = Number(pr.gasUsed);
      acc.propose.push(Number(pr.gasUsed));

      for (let v = 0; v < k; v++) {
        const vr = await send(signers[v], (o) => gov.connect(signers[v]).vote(id, o));
        const g = Number(vr.gasUsed);
        total += g;
        acc.byIndex[v].push(g);
        if (v === k - 1) acc.voteFinal.push(g);
      }
      if (!(await gov.isApproved(hash))) throw new Error(`n=${n}: settlement did not approve after ${k} votes`);
      acc.settlement.push(total);
      process.stdout.write(`\r[dao] n=${n} (k=${k}) settlement ${r + 1}/${RUNS}`);
    }
    console.log('');

    const nonFinalFlat = acc.byIndex.slice(0, k - 1).flat();
    // The FIRST proposal on a fresh instance pushes proposals.length 0->1, a zero-to-nonzero
    // SSTORE, so it costs ~15k more than every later one. Kept separate: averaging it in
    // would report a number that describes neither the first settlement nor the steady state.
    rows.push({ n, k, members: n, quorumPercent: QUORUM_PERCENT, govAddr, deployGas,
      raw: { propose: acc.propose, settlement: acc.settlement, byIndex: acc.byIndex },
      proposeFirst: stats(acc.propose.slice(0, 1)),
      proposeSteady: stats(acc.propose.slice(1)),
      settlementFirst: stats(acc.settlement.slice(0, 1)),
      settlementSteady: stats(acc.settlement.slice(1)),
      propose: stats(acc.propose),
      voteByIndex: acc.byIndex.map((v, i) => ({ index: i + 1, final: i === k - 1, ...stats(v) })),
      voteFirst: stats(acc.byIndex[0]),
      voteMiddle: k > 2 ? stats(acc.byIndex.slice(1, k - 1).flat()) : null,
      voteNonFinal: nonFinalFlat.length ? stats(nonFinalFlat) : null,
      voteFinal: stats(acc.voteFinal),
      settlement: stats(acc.settlement) });
  }
  return rows;
}

main().then((rows) => {
  writeFileSync(join(__dir, 'fixtures', 'dao-sweep.json'), JSON.stringify(rows, null, 2));
  for (const r of rows) {
    console.log(`n=${r.n} k=${r.k}  propose=${r.propose.mean}  ` +
      r.voteByIndex.map((v) => `v${v.index}${v.final ? '*' : ''}=${v.mean}`).join(' ') +
      `  settlement=${r.settlement.mean}`);
  }
}).catch((e) => { console.error('[dao] FAILED:', e.message); process.exit(1); });
