// App and Explorer pages: real calls to SpukEscrow (Buyer confirms mode, ETH only).
// The contract and chain come from public/deployment.json. Without it both pages say so.
// No key, task secret or task content is stored or sent anywhere except to the chain as a digest.

import {
  BaseError, concatHex, createPublicClient, createWalletClient, custom, defineChain, formatEther, http, isAddress,
  keccak256, parseAbi, parseEther, parseEventLogs, stringToHex, zeroAddress,
} from 'viem';

const abi = parseAbi([
  'function createTask(address seller, address token, uint256 amount, bytes32 termsHash, uint64 deadline) payable returns (uint256)',
  'function deliver(uint256 id, bytes32 resultDigest)',
  'function release(uint256 id)',
  'function dispute(uint256 id) payable',
  'function expire(uint256 id)',
  'function withdraw(address token)',
  'function bondBps() view returns (uint16)',
  'function taskCount() view returns (uint256)',
  'function taskIds(uint256 n) view returns (uint256)',
  'function credit(address token, address account) view returns (uint256)',
  'function tasks(uint256) view returns (address buyer, address seller, address token, uint256 amount, uint256 bond, bytes32 termsHash, bytes32 resultDigest, uint64 deadline, uint8 state)',
  'event Created(uint256 indexed id, address indexed buyer, address indexed seller, address token, uint256 amount, bytes32 termsHash)',
  'error NotAllowed()',
  'error BadValue()',
  'error TransferFailed()',
  'error OverLimit()',
]);
const STATES = ['None', 'Open', 'Delivered', 'Disputed', 'Closed', 'Sealed', 'Committed', 'Assigned', 'Revealing', 'Escalated'];
// Only these chains are accepted. 4663 is Robinhood Chain mainnet (real funds).
const CHAINS = { 31337: 'Local chain', 4663: 'Robinhood Chain' };
const EXPLORERS = { 4663: 'https://robinhoodchain.blockscout.com' };
const netLabel = (c) => (c.id === 4663 ? `${c.name.toUpperCase()}, MAINNET, REAL FUNDS` : `${c.name.toUpperCase()}, TEST FUNDS ONLY`);
const LOCAL = ['localhost', '127.0.0.1'].includes(location.hostname);

const $ = (s) => document.querySelector(s);
const short = (v) => `${v.slice(0, 6)}…${v.slice(-4)}`;
const digest = (text, secret) => keccak256(concatHex([stringToHex(text), secret]));
const say = (text) => { $('#aout').textContent = text; };

// The task id as people write it: 12 characters of Crockford base32 (no I, L, O or U), as SpukEscrow.taskCode.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const taskCode = (id) => {
  let code = '';
  for (let i = 0; i < 12; i++, id >>= 5n) code = ALPHABET[Number(id & 31n)] + code;
  return `SPUK-${code}`;
};
// Also reads the plain number a block explorer shows. O counts as 0, I and L as 1.
const parseTaskId = (text) => {
  const clean = text.trim().toUpperCase();
  if (/^[1-9]\d{0,20}$/.test(clean)) return BigInt(clean);
  const code = /^SPUK-([0-9A-TV-Z]{12})$/.exec(clean)?.[1].replace(/O/g, '0').replace(/[IL]/g, '1');
  return code && [...code].reduce((id, letter) => id * 32n + BigInt(ALPHABET.indexOf(letter)), 0n);
};
// The ids of the newest tasks, newest first, a few at a time because the public node rejects bursts.
const newest = async (most) => {
  const count = Number(await read('taskCount'));
  const ids = [];
  for (let n = count; n > Math.max(0, count - most); n -= 20) {
    const batch = Array.from({ length: Math.min(20, n, n - (count - most)) }, (_, i) => BigInt(n - i));
    ids.push(...await Promise.all(batch.map((at) => read('taskIds', [at]))));
  }
  return ids;
};

let deployment, chain, reader, wallet, rpc, provider; // provider: the wallet extension in use

// Some mobile operators block the address of the public node. The site can also read the chain through
// its own address (/rpc, see vercel.json). The first of the two to answer is used for this visit;
// the direct one gets a head start, because the node limits requests per caller.
async function pickRpc(d) {
  if (d.chainId !== 4663) return d.rpc;
  const ask = async (url, delay) => {
    await new Promise((resolve) => setTimeout(resolve, delay));
    const response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
      body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}',
    });
    if (Number((await response.json()).result) !== d.chainId) throw new Error('wrong chain');
    return url;
  };
  return Promise.any([ask(d.rpc, 0), ask(new URL('/rpc', location.origin).href, 1000)]).catch(() => d.rpc);
}

async function load() {
  try {
    const d = await (await fetch('/deployment.json', { cache: 'no-store' })).json();
    if (!CHAINS[d.chainId] || !isAddress(d.escrow)) return;
    deployment = d;
    chain = defineChain({
      id: d.chainId, name: CHAINS[d.chainId],
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [d.rpc] } },
    });
    rpc = await pickRpc(d);
    reader = createPublicClient({ chain, transport: http(rpc, { batch: true }), cacheTime: 0 });
  } catch {
    // no deployment file: the pages stay read only and say why
  }
}

const read = (functionName, args = []) => reader.readContract({ address: deployment.escrow, abi, functionName, args });

async function send(functionName, args, value) {
  if (!wallet) throw new Error('Connect a wallet first.');
  if ((await wallet.getChainId()) !== chain.id) await switchNetwork().catch(() => {});
  if ((await wallet.getChainId()) !== chain.id) throw new Error(`Switch your wallet to ${chain.name} (chain ${chain.id}) and try again.`);
  const { request } = await reader.simulateContract({
    account: wallet.account, address: deployment.escrow, abi, functionName, args, value,
  });
  const receipt = await reader.waitForTransactionReceipt({ hash: await wallet.writeContract(request) });
  if (receipt.status !== 'success') throw new Error('The transaction failed.');
  return receipt.logs;
}

// Shows either the connect prompt or the account with the task forms.
async function showAccount() {
  const on = Boolean(wallet);
  $('#agate').hidden = on;
  $('#awho').hidden = !on;
  $('#aforms').hidden = !on;
  const navbar = document.getElementById('navwallet');
  if (navbar) navbar.textContent = on ? short(wallet.account.address) : 'Connect Wallet';
  if (!on) menu.hidden = true;
  if (!on || !reader) return;
  const { address } = wallet.account;
  $('#aaddr').textContent = address;
  const [balance, credit] = await Promise.all([reader.getBalance({ address }), read('credit', [zeroAddress, address])]);
  $('#abal').textContent = `${formatEther(balance)} ETH`;
  $('#acred').textContent = `${formatEther(credit)} ETH`;
}

// Each installed wallet announces itself (EIP-6963). window.ethereum holds only one of them, so it is
// just the fallback for a wallet that does not announce itself.
const found = new Map();
addEventListener('eip6963:announceProvider', ({ detail }) => {
  if (detail?.info?.uuid && detail.provider?.request) found.set(detail.info.uuid, detail);
});
const findWallets = () => {
  dispatchEvent(new Event('eip6963:requestProvider'));
  if (found.size) return [...found.values()];
  return window.ethereum ? [{ info: { name: 'Browser wallet' }, provider: window.ethereum }] : [];
};
findWallets();

const cancelled = () => Object.assign(new Error('Cancelled'), { code: 4001 });

// Asks which wallet to use. With one wallet and nothing connected there is nothing to choose.
function chooseWallet() {
  const wallets = findWallets();
  if (!wallets.length) throw new Error('No wallet extension found in this browser.');
  if (wallets.length === 1 && !wallet) return wallets[0].provider;
  return new Promise((resolve, reject) => {
    const dialog = document.body.appendChild(document.createElement('dialog'));
    dialog.id = 'wpick';
    dialog.setAttribute('aria-labelledby', 'wpickt');
    dialog.innerHTML = '<b id="wpickt">Choose a wallet</b><div></div><small>Wallets installed in this browser.</small><button type="button" class="btn">Cancel</button>';
    for (const { info, provider: p } of wallets) {
      const row = document.createElement('button');
      row.type = 'button';
      const icon = String(info.icon ?? '').trim(); // Phantom puts a line break before its icon
      if (/^data:image\//.test(icon)) row.append(Object.assign(new Image(28, 28), { src: icon, alt: '' }));
      row.append(wallet && p === provider ? `${info.name} (connected)` : info.name);
      row.onclick = () => { resolve(p); dialog.close(); };
      dialog.children[1].append(row);
    }
    dialog.lastChild.onclick = () => dialog.close();
    dialog.onclose = () => { dialog.remove(); reject(cancelled()); }; // no effect after a choice
    dialog.showModal();
  });
}

const useAccount = (account) => createWalletClient({ account, chain, transport: custom(provider) });

async function disconnect() {
  const old = provider;
  wallet = provider = undefined;
  // Asks the extension to forget this site. Not every wallet supports it.
  await old?.request({ method: 'wallet_revokePermissions', params: [{ eth_accounts: {} }] }).catch(() => {});
}

const watched = new WeakSet();
function watch(p) {
  if (watched.has(p)) return;
  watched.add(p);
  // Switching accounts in the extension switches the account here too.
  p.on?.('accountsChanged', ([account]) => {
    if (!wallet || p !== provider) return;
    wallet = account ? useAccount(account) : undefined;
    showAccount().catch(() => {});
  });
  // Moving the wallet to another network after connecting disconnects it here.
  p.on?.('chainChanged', (chainId) => {
    if (!wallet || p !== provider || Number(chainId) === chain?.id) return;
    wallet = undefined;
    say(`Disconnected: the wallet moved to another network. Switch it to ${chain?.name} and connect again.`);
    showAccount().catch(() => {});
  });
}

// Asks the wallet to move to the SPUK network, and to add it first if the wallet does not know it.
async function switchNetwork(p = provider) {
  if (!chain || !p) return;
  const chainId = `0x${chain.id.toString(16)}`;
  try {
    await p.request({ method: 'wallet_switchEthereumChain', params: [{ chainId }] });
  } catch (error) {
    if ((error?.code ?? error?.data?.originalError?.code) !== 4902) throw error;
    await p.request({
      method: 'wallet_addEthereumChain',
      params: [{ chainId, chainName: chain.name, nativeCurrency: chain.nativeCurrency, rpcUrls: chain.rpcUrls.default.http, blockExplorerUrls: EXPLORERS[chain.id] ? [EXPLORERS[chain.id]] : undefined }],
    });
  }
}

class WrongNetwork extends Error {}

// Connects a wallet, or moves to another one. The old wallet stays in use until the new one is ready.
let attempts = 0;
async function connectInjected() {
  const attempt = ++attempts;
  const p = await chooseWallet();
  const [account] = await p.request({ method: 'eth_requestAccounts' });
  await switchNetwork(p).catch(() => {});
  // A wallet set to another network (Solana, Ethereum main network, ...) is not accepted.
  const current = Number(await p.request({ method: 'eth_chainId' }));
  if (chain && current !== chain.id) throw new WrongNetwork(`Wrong network. Switch your wallet to ${chain?.name ?? 'the SPUK network'} and connect again.`);
  if (attempt !== attempts) throw cancelled(); // a later choice replaced this one
  provider = p;
  watch(p);
  wallet = useAccount(account);
  await showAccount();
}

// The navbar button uses the same wallet as the App page. The address is only shown, never logged.
const navWallet = document.getElementById('navwallet');
const menu = document.body.appendChild(document.createElement('div'));
menu.id = 'wmenu';
menu.hidden = true;
menu.innerHTML = '<small id="wnet" style="display:block;padding:6px 12px;opacity:.65"></small><button type="button" data-w="copy">Copy address</button><button type="button" data-w="switch">Switch wallet</button><button type="button" data-w="disconnect">Disconnect</button>';
const openMenu = (open) => {
  menu.hidden = !open;
  navWallet.setAttribute('aria-expanded', String(open));
  if (!open) return;
  provider?.request({ method: 'eth_chainId' }).then((id) => {
    $('#wnet').textContent = `Network: ${Number(id) === chain?.id ? chain.name : `chain ${Number(id)}`}`;
    if (!menu.hidden) placeMenu(); // the network line changes the menu height
  }).catch(() => {});
  placeMenu();
};
// Keeps the menu fully on screen: below the button if it fits, else above it, else clamped.
function placeMenu() {
  const box = navWallet.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = innerHeight;
  const gap = 8;
  menu.style.maxHeight = `${vh - 2 * gap}px`;
  const h = menu.offsetHeight;
  const below = box.bottom + gap;
  let top = below + h <= vh - gap ? below : box.top - gap - h;
  top = Math.min(Math.max(top, gap), Math.max(gap, vh - gap - h));
  menu.style.top = `${top}px`;
  const right = Math.min(Math.max(vw - box.right, gap), Math.max(gap, vw - menu.offsetWidth - gap));
  menu.style.right = `${right}px`;
}
addEventListener('resize', () => { if (!menu.hidden) placeMenu(); });
addEventListener('scroll', () => { if (!menu.hidden) placeMenu(); }, true);
document.addEventListener('click', (event) => {
  if (!menu.hidden && !menu.contains(event.target) && !navWallet.contains(event.target)) openMenu(false);
});
addEventListener('keydown', (event) => { if (event.key === 'Escape' && !menu.hidden) openMenu(false); });
menu.addEventListener('click', async (event) => {
  const choice = event.target.dataset.w;
  if (!choice || !wallet) return;
  openMenu(false);
  if (choice === 'copy') return void navigator.clipboard?.writeText(wallet.account.address).catch(() => {});
  if (choice === 'switch') return void connectFromNav();
  await disconnect();
  say('Wallet disconnected.');
  await showAccount();
});

async function connectFromNav() {
  try {
    await connectInjected();
  } catch (error) {
    navWallet.textContent = !findWallets().length ? 'No wallet found' : (error?.code === 4001 ? 'Cancelled' : error instanceof WrongNetwork ? 'Wrong network' : 'Not connected');
    setTimeout(() => { navWallet.textContent = wallet ? short(wallet.account.address) : 'Connect Wallet'; }, 2500);
  }
}
navWallet?.addEventListener('click', () => (wallet ? openMenu(menu.hidden) : connectFromNav()));

// Accounts that a local node has unlocked. No private key is involved.
async function connectLocal(index) {
  const transport = http(deployment.rpc);
  const accounts = await createWalletClient({ chain, transport }).getAddresses();
  provider = undefined;
  wallet = createWalletClient({ account: accounts[index], chain, transport });
}

const form = (id) => Object.fromEntries(new FormData($(id)));
// Shows the problem at the field itself, next to the message above the forms.
const invalid = (formId, name, text) => {
  const field = $(formId).elements[name];
  field.setCustomValidity(text);
  field.reportValidity();
  field.addEventListener('input', () => field.setCustomValidity(''), { once: true });
  return new Error(text);
};
const taskId = () => {
  const { id } = form('#aact');
  const number = parseTaskId(id);
  if (!number) throw invalid('#aact', 'id', 'Enter a task ID, like SPUK-28T5CY4GNF6Y.');
  return number;
};
const secretOf = () => {
  const { secret } = form('#aact');
  if (!/^0x[0-9a-fA-F]{64}$/.test(secret)) throw invalid('#aact', 'secret', 'Enter the task secret (0x and 64 characters).');
  return secret;
};

async function describe(id) {
  const [buyer, seller, , amount, , , , deadline, state] = await read('tasks', [id]);
  if (!state) throw new Error('There is no task with that ID.');
  return `Task ${taskCode(id)}: ${STATES[state]}, ${formatEther(amount)} ETH, buyer ${short(buyer)}, seller ${short(seller)}, `
    + `current deadline ${new Date(Number(deadline) * 1000).toLocaleString()}.`;
}

const ACTIONS = {
  wallet: async () => { await connectInjected(); return 'Wallet connected.'; },
  disconnect: async () => { await disconnect(); return 'Wallet disconnected.'; },
  buyer: async () => { await connectLocal(0); return 'Using the local test buyer.'; },
  seller: async () => { await connectLocal(1); return 'Using the local test seller.'; },
  create: async () => {
    const { seller, amount, terms, hours } = form('#anew');
    if (!isAddress(seller)) throw invalid('#anew', 'seller', 'The seller address is not valid.');
    if (!/^\d+(\.\d{1,18})?$/.test(amount) || !Number(amount)) throw invalid('#anew', 'amount', 'Enter an amount in ETH.');
    if (!terms.trim()) throw invalid('#anew', 'terms', 'Write the task description.');
    if (!(Number(hours) > 0)) throw invalid('#anew', 'hours', 'Enter the hours to deliver, for example 24.');
    const secret = `0x${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
    const value = parseEther(amount);
    const { timestamp } = await reader.getBlock();
    const logs = await send('createTask',
      [seller, zeroAddress, value, digest(terms, secret), timestamp + BigInt(Math.round(Number(hours) * 3600))], value);
    const [created] = parseEventLogs({ abi, eventName: 'Created', logs });
    $('#aact').elements.id.value = taskCode(created.args.id);
    $('#aact').elements.secret.value = secret;
    $('#cnum').textContent = taskCode(created.args.id);
    $('#csec').textContent = secret;
    $('#acopy').hidden = false;
    return `Task ${taskCode(created.args.id)} created and ${amount} ETH locked. Send the seller the task ID, the task description and `
      + 'the task secret over a private channel. The secret is not saved, so copy it now.';
  },
  show: async () => describe(taskId()),
  deliver: async () => {
    const { result } = form('#aact');
    if (!result) throw invalid('#aact', 'result', 'Enter the result.');
    await send('deliver', [taskId(), digest(result, secretOf())]);
    return 'Delivered. Only the digest is on chain: send the result itself to the buyer over a private channel.';
  },
  release: async () => {
    const id = taskId();
    const { result } = form('#aact');
    const committed = (await read('tasks', [id]))[6];
    if (committed !== digest(result, secretOf())) throw new Error('This result does not match the digest on chain.');
    await send('release', [id]);
    return 'Payment released to the seller.';
  },
  dispute: async () => {
    const id = taskId();
    const amount = (await read('tasks', [id]))[3];
    const bond = (amount * BigInt(await read('bondBps')) + 9_999n) / 10_000n; // rounded up, as the contract
    await send('dispute', [id], bond);
    return `Disputed with a bond of ${formatEther(bond)} ETH. The arbiter decides.`;
  },
  expire: async () => { await send('expire', [taskId()]); return 'The expired task is settled.'; },
  withdraw: async () => { await send('withdraw', [zeroAddress]); return 'Withdrawn to your wallet.'; },
  refresh: async () => { await explore(); return ''; },
};

async function explore() {
  const out = $('#xbody');
  if (!deployment) return;
  if (!out.innerHTML) out.innerHTML = '<p>Loading…</p>';
  const ids = await newest(50);
  const rows = await Promise.all(ids.map(async (id) => [id, await read('tasks', [id])]));
  // Every value here comes from typed chain data (numbers, addresses, bytes32), never free text.
  out.innerHTML = rows.length
    ? `<table><tr><th>Task</th><th>Buyer</th><th>Seller</th><th>Amount</th><th>State</th><th>Result digest</th></tr>${rows.map(
      ([id, [buyer, seller, token, amount, , , result, , state]]) => `<tr><td>${taskCode(id)}</td><td>${short(buyer)}</td><td>${short(seller)}</td>`
        + `<td>${token === zeroAddress ? `${formatEther(amount)} ETH` : `${amount} of ${short(token)}`}</td>`
        + `<td><span class="pill ${state === 4 ? 'ok' : 'w'}">${STATES[state]}</span></td>`
        + `<td>${/^0x0+$/.test(result) ? 'none yet' : short(result)}</td></tr>`).join('')}</table>`
    : '<p>No tasks on this contract yet.</p>';
}

// Verifiers page: what each verifier did, counted from the tasks on chain.
const statsAbi = parseAbi([
  'struct Entangled { bytes32 programHash; bytes32 inputHash; uint256 fee; bytes32 sellerCommit; bytes32 sellerDigest; uint64 round; address[2] verifier; bytes32[2] commit; bytes32[2] digest; }',
  'function getEntangled(uint256 id) view returns (Entangled)',
  'function registry() view returns (address)',
  'function verifiers(uint256) view returns (address)',
  'function removedAt(address) view returns (uint256)',
]);

async function verifierStats() {
  if (!deployment?.entanglement) return void ($('#vsum').textContent = 'No contract is deployed for this site yet.');
  // Many small reads, sent to the node in batches.
  const node = createPublicClient({ chain, transport: http(rpc, { batch: { batchSize: 40, wait: 30 }, retryCount: 6, retryDelay: 600 }) });
  const escrow = { address: deployment.entanglement, abi: statsAbi };
  const registry = await node.readContract({ ...escrow, functionName: 'registry' });
  const rows = new Map();
  // The list has no length getter: read ten at a time until an entry is missing.
  const list = [];
  for (let more = true; more;) {
    const found = await Promise.all(Array.from({ length: 10 }, (_, i) => node.readContract({
      address: registry, abi: statsAbi, functionName: 'verifiers', args: [BigInt(list.length + i)],
    }).catch(() => undefined)));
    const end = found.indexOf(undefined);
    list.push(...(end < 0 ? found : found.slice(0, end)));
    more = end < 0;
  }
  const removed = await Promise.all(list.map((address) => node.readContract({ address: registry, abi: statsAbi, functionName: 'removedAt', args: [address] })));
  list.forEach((address, i) => rows.set(address, { active: !removed[i], picked: 0, revealed: 0, agreed: 0, missed: 0 }));
  // shortcut: reads the last 200 tasks on every visit, a few at a time because the public node rejects bursts. An indexer replaces this when there are more.
  const ids = await newest(200);
  const tasks = [];
  for (let i = 0; i < ids.length; i += 20) {
    tasks.push(...await Promise.all(ids.slice(i, i + 20).map((id) => Promise.all([
      node.readContract({ address: deployment.entanglement, abi, functionName: 'tasks', args: [id] }),
      node.readContract({ ...escrow, functionName: 'getEntangled', args: [id] }),
    ]))));
  }
  const empty = /^0x0+$/;
  let assigned = 0, closed = 0, escalated = 0;
  for (const [task, extra] of tasks) {
    const state = task[8];
    if (empty.test(extra.verifier[0])) continue;
    assigned++;
    if (state === 4) closed++;
    if (state === 9) escalated++;
    extra.verifier.forEach((address, i) => {
      const row = rows.get(address);
      if (!row) return;
      row.picked++;
      if (!empty.test(extra.digest[i])) {
        row.revealed++;
        if (extra.digest[i] === extra.digest[1 - i]) row.agreed++;
      } else if (state === 4 || state === 9) row.missed++;
    });
  }
  $('#vsum').textContent = `${assigned} tasks assigned to verifiers: ${closed} closed, ${escalated} waiting for the arbiter.`;
  $('#vbody').innerHTML = `<table><tr><th>Verifier</th><th>Status</th><th>Picked</th><th>Revealed</th><th>Agreed with the other</th><th>Missed</th></tr>${[...rows].map(
    ([address, r]) => `<tr><td>${short(address)}</td><td>${r.active ? 'listed' : 'removed'}</td><td>${r.picked}</td><td>${r.revealed}</td><td>${r.agreed}</td><td>${r.missed}</td></tr>`).join('')}</table>`;
}

function explain(error) {
  const code = error?.code ?? error?.cause?.code;
  const name = error?.name ?? '';
  if (code === 4001 || name === 'UserRejectedRequestError' || error?.cause?.name === 'UserRejectedRequestError') {
    return 'You cancelled the request in your wallet. Nothing was sent.';
  }
  if (code === -32002) return 'Your wallet already has a request open. Check the wallet window.';
  const message = (error instanceof BaseError ? error.shortMessage : error?.message) || '';
  if (/HTTP request failed|Failed to fetch|fetch failed|timed out/i.test(message)) return 'The network did not answer. Wait a moment and try again.';
  if (/insufficient funds/i.test(message)) return 'This wallet does not have enough ETH for the amount and the network fee.';
  if (/OverLimit/i.test(message)) return 'The amount is above the limit for one task (0.1 ETH at the start). Lower the amount and try again.';
  return message || 'That did not work.';
}

document.addEventListener('submit', (event) => { if (event.target.closest('#anew,#aact')) event.preventDefault(); });
document.addEventListener('click', async (event) => {
  const caButton = event.target.closest('[data-ca]');
  if (caButton) {
    const label = 'Copy the contract address';
    try {
      await navigator.clipboard.writeText(caButton.dataset.ca);
      caButton.classList.add('ok');
      caButton.setAttribute('aria-label', 'Copied');
      setTimeout(() => { caButton.classList.remove('ok'); caButton.setAttribute('aria-label', label); }, 1500);
    } catch {
      getSelection().selectAllChildren(caButton.parentElement.querySelector('code')); // the clipboard is blocked
    }
    return;
  }
  const copyButton = event.target.closest('[data-copy]');
  if (copyButton) {
    const source = $(copyButton.dataset.copy);
    try {
      await navigator.clipboard.writeText(source.textContent);
      copyButton.textContent = 'Copied';
      setTimeout(() => { copyButton.textContent = 'Copy'; }, 1500);
    } catch {
      getSelection().selectAllChildren(source); // the clipboard is blocked: select the text instead
    }
    return;
  }
  const button = event.target.closest('[data-do]');
  if (!button || !deployment) return;
  const all = document.querySelectorAll('[data-do]');
  all.forEach((b) => { b.disabled = true; });
  if (button.dataset.do === 'refresh') button.classList.add('busy');
  else say('Working…');
  try {
    const message = await ACTIONS[button.dataset.do]();
    if (message) say(message);
    await showAccount();
  } catch (error) {
    say(explain(error));
  } finally {
    button.classList.remove('busy');
    all.forEach((b) => { b.disabled = false; });
  }
});

await load();
if (deployment) {
  $('#anet').textContent = netLabel(chain);
  $('#xnet').textContent = netLabel(chain);
  $('#xaddrtxt').textContent = deployment.escrow;
  if (EXPLORERS[chain.id]) $('#xopen').href = `${EXPLORERS[chain.id]}/address/${deployment.escrow}`;
  else $('#xopen').hidden = true;
  $('#xcontract').hidden = false;
  const CONTRACTS = [
    ['escrow', 'Escrow', 'Holds task payments and releases them by the rules of the task.', 'You pay here'],
    ['registry', 'Verifier registry', 'Lists the verifiers allowed in Proof of Entanglement.'],
    ['beacon', 'Randomness beacon', 'Checks the drand rounds used to pick verifiers.'],
    ['arbiter', 'Arbiter (Safe, 2 of 3)', 'Settles disputes and owns the verifier registry.'],
  ];
  const list = $('#clist');
  for (const [key, name, role, badge] of CONTRACTS) {
    if (!deployment[key]) continue;
    const row = document.createElement('div');
    row.className = badge ? 'crow2 main' : 'crow2';
    row.innerHTML = '<div class="chead"><b></b><span class="cbadge"></span></div><code></code><p></p><div class="row"><button type="button" class="btn">Copy</button><a class="btn" target="_blank" rel="noopener noreferrer">View on Blockscout</a></div>';
    row.querySelector('b').textContent = name;
    const tag = row.querySelector('.cbadge');
    if (badge) tag.textContent = badge; else tag.remove();
    const code = row.querySelector('code');
    code.id = `c-${key}`;
    code.textContent = deployment[key];
    row.querySelector('p').textContent = role;
    row.querySelector('button').dataset.copy = `#c-${key}`;
    const link = row.querySelector('a');
    if (EXPLORERS[chain.id]) link.href = `${EXPLORERS[chain.id]}/address/${deployment[key]}`;
    else link.remove();
    list.append(row);
  }
  $('#cnet').textContent = chain.id === 4663 ? 'Robinhood Chain (4663)' : `chain ${chain.id}`;
  $('#ccard').hidden = false;
  $('#alocal').hidden = !(LOCAL && chain.id === 31337);
} else {
  document.querySelectorAll('[data-do]').forEach((b) => { b.disabled = true; });
  say('No contract is deployed for this site yet, so these actions are switched off.');
  $('#xbody').innerHTML = '<p>No contract is deployed for this site yet.</p>';
}
const onRoute = () => {
  if (location.pathname === '/explorer') explore().catch((error) => { $('#xbody').textContent = explain(error); });
  if (location.pathname === '/verifiers') verifierStats().catch((error) => { $('#vsum').textContent = explain(error); });
};
addEventListener('route', onRoute);   // sent by site.js on every page change
onRoute();
