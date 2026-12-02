#!/usr/bin/env node
// Report gate: do the page links of a run report answer? (R-20261119-13 and -15: two redo shifts spent on links
// to pages that never existed.) Same rule as autograde's live check, run before the line is logged.
//   node scripts/quality/check-links.mjs "<DID>" <LINK>...
//   → exit 1 and one line per link that answers 4xx/5xx; a 404 passes when DID says "live after the next refresh".
//   A link that cannot be reached at all (network down) passes here: autograde still checks it later.
import { linkMisses } from './autograde.mjs';

const [did = '', ...links] = process.argv.slice(2);
const bad = (await linkMisses(links, did)).filter((m) => m.status >= 400);
for (const m of bad) console.log(`${m.url} answers ${m.status}`);
process.exit(bad.length ? 1 : 0);
