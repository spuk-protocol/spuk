import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAddress } from 'viem';
import Scripts from '../scripts';

// One document, shown under every page address. site.js picks the visible part.
export const dynamicParams = false;
export const generateStaticParams = () => [[], ...['protocol','verifiers','app','explorer','docs','developers','roadmap','faq'].map(p => [p])].map(slug => ({ slug }));

// Token contract address, set as SPUK_CA on the host and read at build time. Without it nothing is shown.
// A wrong address stops the build, so it can never go live.
function contractAddress() {
  const ca = process.env.SPUK_CA?.trim();
  if (!ca) return '';
  if (!isAddress(ca) || /^0x0+$/.test(ca)) throw new Error('SPUK_CA is not a valid address. Copy it again from the block explorer.');
  return `<div class="ca"><a href="https://robinhoodchain.blockscout.com/token/${ca}" target="_blank" rel="noopener noreferrer" title="${ca}" aria-label="View the contract address ${ca} on Blockscout"><b>CA</b><code>${ca.slice(0, 6)}<span>${ca.slice(6, -4)}</span>${ca.slice(-4)}</code><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 17 17 7M8 7h9v9"/></svg></a>`
    + `<button type="button" data-ca="${ca}" aria-label="Copy the contract address"><svg class="i-copy" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6.5A2.5 2.5 0 0 1 7.5 4H15"/></svg><svg class="i-ok" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg></button></div>`;
}

// With a token address on the site, "there is nothing to buy" would confuse people.
const TOKEN_TEXT = [
  ['None of these contracts is a token, so there is nothing to buy.', 'These are the protocol contracts, not the token. Do not send funds to them directly.'],
  ['It is not a token, so there is nothing to buy.', 'It is not the token. Do not send funds to it directly.'],
];

export default function Page() {
  // Our own static file. Never put user input in it. Read on each render so dev shows edits.
  const ca = contractAddress();
  let markup = readFileSync(join(process.cwd(), 'app/markup.html'), 'utf8').replaceAll('<!--CA-->', ca);
  if (ca) for (const [before, after] of TOKEN_TEXT) markup = markup.replace(before, after);
  return (
    <>
      <div dangerouslySetInnerHTML={{ __html: markup }} />
      <Scripts />
    </>
  );
}
