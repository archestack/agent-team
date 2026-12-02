#!/usr/bin/env node
// Report gate: a run that merged a visitor-facing site change must have added a smoke scenario (R-20261120-7:
// no-smoke was one of the two most frequent redo kinds, each found by the supervisor an hour after the run).
// Same rule as autograde's smokeMiss, run before the line is logged, so the shift adds the scenario first.
//   node scripts/quality/check-smoke.mjs <LINK>...
//   → exit 1 and one line when a merged hq PR in the links changes site/src/(pages|components|layouts) and no merged
//     hq PR in the links changes agent-team/smoke.json. A PR that cannot be read passes: autograde checks it later.
import { fileURLToPath } from 'node:url';
import { gh } from './lib.mjs';
import { smokeMiss } from './autograde.mjs';

const PR = /^https:\/\/github\.com\/your-org\/ops\/pull\/(\d+)$/;
const readPr = (n) => {
  const out = gh(['pr', 'view', n, '-R', 'your-org/ops', '--json', 'state,files'], 30_000);
  if (!out) return null;
  const pr = JSON.parse(out);
  return { repo: 'hq', n, state: pr.state, files: (pr.files ?? []).map((x) => x.path) };
};

// links: the report's links; fetchPr: PR number → { repo, n, state, files } or null (injected in the selftest)
export function smokeRefusal(links, fetchPr = readPr) {
  const prs = links.map((l) => l.match(PR)?.[1]).filter(Boolean).map(fetchPr).filter(Boolean);
  const miss = smokeMiss(prs);
  return miss ? `hq#${miss.n} changed what visitors see and the report adds no smoke scenario` : null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const refusal = smokeRefusal(process.argv.slice(2));
  if (refusal) console.log(refusal);
  process.exit(refusal ? 1 : 0);
}
