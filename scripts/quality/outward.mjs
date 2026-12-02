#!/usr/bin/env node
// The one gate for what Archestack itself says to the world (X posts, public site and content text).
// It enforces in code what used to live only in prompts (docs/writing-voice.md, rules.md "Never", CLAUDE.md):
//   STOP file present                                  -> exit 3
//   a link or path into the private repo or this Mac   -> exit 5
//   says or hints that bots or AI find/check/write the lists (the owner 2026-10-09) -> exit 6
//   hype or slop words, "!" in an X post              -> exit 7
//   X post over 280 weighted chars (URL = 23, wide char = 2) -> exit 8
//   the same --key already passed today, or the same text in the last 7 days -> exit 4 (no repeats)
// Usage: node scripts/quality/outward.mjs --channel x|site|content --key <k> [--run-id ID] [--dry-run] (--file F | -)
// A pass is logged to sent.jsonl with the run id; `pnpm x:post` (and the Chrome path) runs only after a pass,
// and the routine guard blocks `pnpm x:post` without one. A refusal means fix the text or skip, never route around it.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { appendJsonl, args, readJsonl, stopped } from './lib.mjs';

const HYPE = ['unlock', 'seamless', 'elevate', 'dive in', 'delve', 'game-changer', 'game changer', 'revolutionize', 'supercharge', "in today's", 'leverage', 'cutting-edge', 'next-level'];

export function postText(raw) {
  return raw.replace(/^---\n[\s\S]*?\n---\n/, '').replace(/<!--[\s\S]*$/, '').trim();
}

export function weighted(text) {
  const withLinks = text.replace(/https?:\/\/\S+/g, 'x'.repeat(23));
  return [...withLinks].reduce((n, c) => n + ((c.codePointAt(0) ?? 0) > 0x2000 ? 2 : 1), 0);
}

// Returns [exit code, reason] for the first rule the text breaks, or null.
export function outwardError(text, channel) {
  if (/your-org\/ops\b|\/Users\/[a-z]|\bcompany-account\b|github\.com\/archestack\/(studio|hq)\b/i.test(text)) return [5, 'links or paths into private code or this Mac'];
  if (/\b(ai|a\.i\.|llms?|bots?|agents?|claude|gpt|machine)\b[^.\n]{0,40}\b(finds?|found|checks?|checked|writes?|wrote|written|picks?|picked|curates?|ranks?|ranked|reviews?|reviewed)\b/i.test(text)
    || /\b(ai|machine|bot)[- ](written|generated|curated|picked|checked)\b/i.test(text)) return [6, 'says or hints that bots or AI find, check or write the lists'];
  const lower = text.toLowerCase();
  const hype = HYPE.find((w) => lower.includes(w));
  if (hype) return [7, `hype word "${hype}" (docs/writing-voice.md)`];
  if (channel === 'x') {
    if (text.includes('!')) return [7, 'no "!" in an X post'];
    if (/(^|\s)#\w/.test(text)) return [7, 'no hashtags in an X post'];
    const n = weighted(text);
    if (n > 280) return [8, `${n} weighted chars (max 280)`];
  }
  return null;
}

function main() {
  const o = args(process.argv.slice(2));
  const die = (code, m) => {
    console.error(`outward: refused: ${m}`);
    process.exit(code);
  };
  if (!['x', 'site', 'content'].includes(o.channel)) die(2, '--channel x|site|content');
  if (typeof o.key !== 'string') die(2, '--key <what this is, e.g. x:2026-11-13>');
  if (stopped()) die(3, 'the STOP file exists: every Archestack routine is paused');
  const text = postText(typeof o.file === 'string' ? readFileSync(o.file, 'utf8') : o.stdin ? readFileSync(0, 'utf8') : '');
  if (!text) die(2, 'empty text (--file F or - for stdin)');
  const err = outwardError(text, o.channel);
  if (err) die(...err);
  const today = new Date().toLocaleDateString('en-CA');
  const hash = createHash('sha256').update(text.replace(/\s+/g, ' ')).digest('hex').slice(0, 16);
  const week = new Date(Date.now() - 7 * 864e5).toISOString();
  const sent = readJsonl('sent.jsonl');
  if (sent.some((s) => s.key === o.key && s.day === today)) die(4, `"${o.key}" already passed today`);
  if (sent.some((s) => s.hash === hash && s.at > week)) die(4, 'the same text passed in the last 7 days');
  if (!o.dryRun) appendJsonl('sent.jsonl', { day: today, channel: o.channel, key: o.key, hash, file: o.file ?? null, run_id: o.runId ?? null, chars: [...text].length });
  console.log(`outward: OK ${o.channel} ${o.key} (${o.channel === 'x' ? `${weighted(text)} weighted` : `${[...text].length}`} chars)${o.dryRun ? ' (dry run, not logged)' : ''}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
