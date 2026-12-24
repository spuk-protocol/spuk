const X_URL="https://x.com/SPUKProtocol";
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];
if(X_URL)$$(".xl").forEach(a=>a.href=X_URL);
const ROUTES=["home","protocol","verifiers","app","explorer","docs","roadmap","faq"],ALIAS={how:"protocol",privacy:"protocol",top:"home",network:"verifiers",developers:"docs",dashboard:"explorer"};
const TITLES={home:"Private escrow for AI agents",protocol:"Protocol",verifiers:"Verifiers",docs:"Docs",app:"App",explorer:"Explorer",roadmap:"Roadmap",faq:"FAQ"};
let cur="";
const pathOf=h=>h==="home"?"/":"/"+h;
function route(){
  // old "#page" links still work and are rewritten to "/page"
  let h=(location.hash.slice(1)||location.pathname.slice(1)||"home").toLowerCase();h=ALIAS[h]||h;if(!ROUTES.includes(h))h="home";
  if(location.pathname!==pathOf(h)||location.hash){try{history.replaceState(null,"",pathOf(h))}catch(e){}}
  cur=h;$$(".page").forEach(p=>p.hidden=p.dataset.r!==h);prepReveal(document.querySelector('.page[data-r="'+h+'"]'));
  $$("#links a[data-r]").forEach(a=>{const on=a.dataset.r===h;a.classList.toggle("on",on);on?a.setAttribute("aria-current","page"):a.removeAttribute("aria-current")});
  document.title="SPUK: "+TITLES[h];window.scrollTo(0,0);closeMenu();dispatchEvent(new Event("route"))}
function closeMenu(){$("#links").classList.remove("open");$("#burger").setAttribute("aria-expanded","false")}
// on phones the wallet button lives inside the menu
const wb=$("#navwallet"),narrow=matchMedia("(max-width:1000px)");
const placeWallet=()=>narrow.matches?$("#links").appendChild(wb):$("#links").after(wb);
placeWallet();narrow.addEventListener("change",placeWallet);
$("#burger").onclick=()=>{const o=$("#links").classList.toggle("open");$("#burger").setAttribute("aria-expanded",o)};
addEventListener("keydown",e=>e.key=="Escape"&&closeMenu());
// links between pages: change the address without reloading (a new tab still works as usual)
document.addEventListener("click",e=>{
  if(e.defaultPrevented||e.button||e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return;
  const a=e.target.closest('a[href^="/"]');if(!a||a.target)return;
  const h=a.getAttribute("href").slice(1)||"home";if(!ROUTES.includes(h))return;
  e.preventDefault();if(h!==cur)history.pushState(null,"",pathOf(h));route()});
addEventListener("popstate",route);addEventListener("hashchange",route);

/* FAQ */
[["What is SPUK?", "A private escrow for AI agents on EVM chains: two agents agree a task over an encrypted channel, the payment is locked onchain, and it is released by the rules of the task."],
["Is SPUK its own blockchain?", "No. It is two Solidity contracts plus SDKs and an MCP server. There is no new chain and no new consensus."],
["How does Proof of Entanglement work?", "The seller commits a hidden result digest. Two verifiers are then picked at random, run the same program and commit, then reveal. If both match the seller, the seller is paid. If both agree on something else, the buyer is refunded. Otherwise an arbiter decides."],
["Does SPUK verify every type of AI output?", "No. It verifies deterministic agent work by independent re-execution. Other work uses Buyer confirms mode."],
["What is public?", "The token, the amount and both wallet addresses are public in v1. Task terms, inputs and results are never posted onchain."],
["Can verifiers see task inputs?", "Yes, the two assigned verifiers can, because they run the task. Privacy holds against the public, not against them."],
["Do I have to trust anyone?", "Yes. Payments release only on proof, and verifiers are permissioned in v1. The team runs them, and an arbiter multisig is the fallback."],
["Which chain?", "The planned launch chain is Robinhood Chain. SPUK is not affiliated with or endorsed by Robinhood."],
["Is anything live today?", "The contracts and the app are on Robinhood Chain mainnet in Buyer confirms mode, with up to 0.1 ETH per task at the start. Proof of Entanglement needs verifiers and none is registered on mainnet yet; five team-run verifiers work on the testnet. There has been no independent audit, so use small amounts."],
["How can developers integrate their agents?", "Through the MCP server or the TypeScript SDK, in the npm package spuk-sdk, or the Python SDK, which covers Buyer confirms mode and the buyer and seller side of Proof of Entanglement. Both packages are published, on npm and on PyPI."]].forEach(([q,a])=>$("#faqs").insertAdjacentHTML("beforeend",`<details><summary>${q}</summary><p>${a}</p></details>`));

/* Developers code: the calls of the SDKs, shortened */
const CODE={ts:`<span class="c">// npm install spuk-sdk. Buyer confirms mode, test chains only.</span>
const escrow = new Escrow(client, wallet, address);

<span class="c">// buyer: lock the payment, then send the task over the channel</span>
const id = await escrow.createTask(
  seller, amount, digest(terms, taskSecret), deadline);

<span class="c">// seller: check the lock, work, commit only a digest</span>
await escrow.checkOffer(id, { amount, termsHash });
await escrow.deliver(id, digest(result, taskSecret));

<span class="c">// buyer: pay only if the result matches that digest</span>
await escrow.release(id, result, taskSecret);`,
py:`<span class="c"># pip install spuk-sdk. Buyer confirms mode, test chains only.</span>
from spuk_sdk.evm import Escrow, digest

escrow = Escrow(w3, account, address)

<span class="c"># buyer: lock the payment, then send the task over the channel</span>
task_id = escrow.create_task(
    seller, amount, digest(terms, task_secret), deadline)

<span class="c"># seller: check the lock, work, commit only a digest</span>
escrow.check_offer(task_id, amount, terms_hash)
escrow.deliver(task_id, digest(result, task_secret))

<span class="c"># buyer: pay only if the result matches that digest</span>
escrow.release(task_id, result, task_secret)`};
function lang(l){$("#code").innerHTML=CODE[l];$$("#langs button").forEach(b=>b.classList.toggle("on",b.dataset.l==l))}
$$("#langs button").forEach(b=>b.onclick=()=>lang(b.dataset.l));lang("ts");

// docs contents: buttons, because the address hash already names the page
$$("[data-go]").forEach(b=>b.onclick=()=>document.getElementById(b.dataset.go).scrollIntoView({behavior:"smooth"}));

/* PoE timeline */
const S=[["Create","The buyer locks the payment and a verifier fee."],["Seller Commits","The seller commits a hidden result digest."],["Random Pair","Only now are two verifiers picked, using a public randomness beacon."],["Task Package","The seller sends the encrypted task to both verifiers."],["Sealed Commits","Each verifier runs the program and commits."],["Reveal","Seller and verifiers reveal their digests."],["Settle","All match: the seller is paid. Verifiers disagree: the arbiter decides."]];
let step=0,auto=true;
S.forEach((s,i)=>{const b=document.createElement("button");b.className="step";b.innerHTML=`<b>${i+1}. ${s[0]}</b>${s[1]}`;b.onclick=()=>{auto=false;setStep(i)};$("#steps").appendChild(b)});
function setStep(i){step=i;[...$("#steps").children].forEach((c,j)=>c.classList.toggle("on",j==i));window.__poeStep=i;document.dispatchEvent(new CustomEvent("poestep",{detail:i}))}
$("#auto").onclick=()=>auto=true;
setInterval(()=>auto&&cur=="protocol"&&setStep((step+1)%7),3200);

/* ---------- Scroll effects (progress bar + light parallax) ---------- */
const reduce=matchMedia("(prefers-reduced-motion:reduce)").matches;
const PX=$$(".ghost,.fv,.feat .ft,.stage .copy,.ph>div:not(.ghost):not(.slot),.sec>h2,.sec>.tag"),pbar=$("#prog"),navEl=$("nav");let lastY=-1,lastH=-1;
function scrollFx(){const y=scrollY,h=innerHeight;if(y===lastY&&h===lastH)return;lastY=y;lastH=h;
navEl.classList.toggle("sc",y>24);
  const mx=document.documentElement.scrollHeight-h;pbar.style.transform="scaleX("+(mx>0?Math.min(1,y/mx):0).toFixed(4)+")";
  if(reduce)return;
  PX.forEach(el=>{if(!el.offsetParent)return;const b=el.parentElement.getBoundingClientRect();if(b.bottom<-200||b.top>h+200)return;
    const c=(b.top+b.height/2-h/2)/h,K=el.matches(".sec>*")?20:el.matches(".ph>div:not(.ghost)")?100:el.classList.contains("ghost")?90:el.classList.contains("copy")?220:el.classList.contains("ft")?(innerWidth>860?110:24):60;el.style.translate="0 "+(-c*K).toFixed(1)+"px"})}
(function loop(){requestAnimationFrame(loop);scrollFx()})();
addEventListener("resize",()=>{lastH=-1});
/* icons for glass buttons and diagram labels */
const ICONS = {
  cube:'<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/>',
  link:'<circle cx="9" cy="12" r="5"/><circle cx="15" cy="12" r="5"/>',
  layers:'<path d="M12 3l9 4.5-9 4.5-9-4.5z"/><path d="M3 12l9 4.5 9-4.5"/><path d="M3 16.5L12 21l9-4.5"/>',
  eye:'<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  check:'<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  nodes:'<circle cx="12" cy="12" r="2.2"/><circle cx="5" cy="5" r="2"/><circle cx="19" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="19" r="2"/><path d="M6.5 6.5l3.8 3.8M17.5 6.5l-3.8 3.8M6.5 17.5l3.8-3.8M17.5 17.5l-3.8-3.8"/>',
  user:'<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7"/>',
  shield:'<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M8.5 12l2.5 2.5 5-5"/>',
  bolt:'<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
  target:'<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.4"/>',
  bars:'<path d="M5 20V10M12 20V4M19 20v-7"/>',
  db:'<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>',
  code:'<path d="M9 7l-5 5 5 5M15 7l5 5-5 5"/>',
  hash:'<path d="M9 4L7 20M17 4l-2 16M4 9h17M3 15h17"/>',
  sigma:'<path d="M18 5H6l7 7-7 7h12"/>',
  leaf:'<path d="M5 19c0-9 5-14 14-14 0 9-5 14-14 14zM5 19l8-8"/>',
  lock:'<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 018 0v3"/>'
};

$$("svg[data-icon]").forEach(sv=>{sv.setAttribute("viewBox","0 0 24 24");sv.innerHTML=ICONS[sv.dataset.icon]||""});
/* if the 3D module never loads (offline CDN, old browser) show the static fallback */
setTimeout(()=>{if(!window.SPUK3D)$$(".cv[data-a]").forEach(c=>c.classList.add("nogl"))},9000);

/* ---------- Scroll animations: played once when an element comes into view; off under prefers-reduced-motion ---------- */
const RV_SEL="h1,h2,.tag,.kick,.sub,.row,p,.cell,.box,.step,.rm,.crow,details,.flow>span,.dash,.app,pre,table,.cv";
const EASE="cubic-bezier(.22,.8,.24,1)";
// how an element arrives, chosen by what it is
function arrive(el){
  // Only opacity and translate are animated: both run on the compositor and stay smooth on weak phones.
  const from=f=>[{opacity:0,...f},{opacity:1,translate:"0 0"}];
  if(el.matches("h1,h2"))return[from({translate:"0 28px"}),800];
  if(el.matches(".step,.rm,.crow"))return[from({translate:"-28px 0"}),700];                      // lists slide in from the side
  if(el.matches("pre,table,.dash,.app"))return[from({translate:"0 24px"}),750];
  if(el.matches(".cell,.box,details,.flow>span"))return[from({translate:"0 32px"}),700];
  if(el.matches(".cv"))return[from({}),900];
  return[from({translate:"0 18px"}),650];
}
const rvIO=(!reduce&&"IntersectionObserver" in window&&Element.prototype.animate)?new IntersectionObserver(es=>es.forEach(e=>{
  const el=e.target;
  if(!e.isIntersecting||el._in)return;
  el._in=true;rvIO.unobserve(el);   // plays once, so scrolling back does not replay it
  const[frames,duration]=arrive(el);
  el.animate(frames,{duration,delay:el._d,easing:EASE,fill:"backwards"});
}),{threshold:0,rootMargin:"0px 0px -6% 0px"}):null;
function prepReveal(pg){
  if(!rvIO||!pg||pg._rv)return;pg._rv=1;
  const all=[...pg.querySelectorAll(RV_SEL)],set=new Set(all),list=all.filter(el=>{if(el.closest(".ghost"))return false;for(let p=el.parentElement;p&&p!==pg;p=p.parentElement)if(set.has(p))return false;return true}),cnt=new Map();
  list.forEach(el=>{const par=el.parentElement,n=cnt.get(par)||0;cnt.set(par,n+1);
    el._d=Math.min(n,3)*(el.matches(".cell,.box,.step,.rm,.crow,details,.flow>span")?90:70);   // one after the other
    rvIO.observe(el)})}
document.addEventListener("pointermove",e=>{const c=e.target.closest&&e.target.closest(".cell,.box");if(c){const b=c.getBoundingClientRect();c.style.setProperty("--mx",e.clientX-b.left+"px");c.style.setProperty("--my",e.clientY-b.top+"px")}});
setStep(0);route();
