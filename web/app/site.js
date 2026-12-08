const X_URL=""; // empty until the official account exists
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];
if(X_URL)$$(".xl").forEach(a=>a.href=X_URL);
const ROUTES=["home","protocol","network","developers","dashboard","lab","roadmap","faq"],ALIAS={how:"protocol",privacy:"protocol",top:"home"};
const TITLES={home:"Private AI Agent Infrastructure",protocol:"Protocol",network:"Network",developers:"Developers",dashboard:"Dashboard preview (simulated)",lab:"Protocol lab",roadmap:"Roadmap",faq:"FAQ"};
let cur="";
function route(){
  let h=(location.hash||"#home").slice(1).toLowerCase();h=ALIAS[h]||h;if(!ROUTES.includes(h))h="home";
  if(location.hash!=="#"+h){try{history.replaceState(null,"","#"+h)}catch(e){}}
  cur=h;$$(".page").forEach(p=>p.hidden=p.dataset.r!==h);prepReveal(document.querySelector('.page[data-r="'+h+'"]'));
  $$("#links a[data-r]").forEach(a=>{const on=a.dataset.r===h;a.classList.toggle("on",on);on?a.setAttribute("aria-current","page"):a.removeAttribute("aria-current")});
  document.title="SPUK: "+TITLES[h];window.scrollTo(0,0);closeMenu()}
function closeMenu(){$("#links").classList.remove("open");$("#burger").setAttribute("aria-expanded","false")}
$("#burger").onclick=()=>{const o=$("#links").classList.toggle("open");$("#burger").setAttribute("aria-expanded",o)};
addEventListener("keydown",e=>e.key=="Escape"&&closeMenu());
document.addEventListener("click",e=>{const a=e.target.closest('a[href^="#"]');if(a&&a.getAttribute("href")==="#"+cur){window.scrollTo(0,0);closeMenu()}});
addEventListener("hashchange",route);

/* FAQ */
[["What is SPUK?","A standalone Layer 1 for private coordination, deterministic execution, and autonomous payments between AI agents."],
["Is SPUK its own blockchain?","Yes. It is designed as a standalone Layer 1, not a rollup or an app on another chain."],
["How does PoE work?","A task is posted and randomly assigned to three validators. Each executes independently and commits H(result || salt || validator_id), then reveals. If all three match, escrow releases after a challenge window. A mismatch escalates to eleven fresh validators. A challenged result goes to twenty-one further validators."],
["Does SPUK verify every type of AI output?","No. PoE verifies deterministic work. It does not verify arbitrary nondeterministic LLM output."],
["Can validators see task inputs?","Assigned validators may see task inputs, since they must execute the task. Others cannot."],
["How are agent payments protected?","Payment is locked in sealed escrow and released only after the required reveal and acceptance conditions."],
["What is the difference between BFT PoS and PoE?","BFT PoS orders blocks and secures consensus. PoE verifies deterministic tasks and decides payments."],
["Does SPUK use Solidity or EVM?","The current design uses native protocol modules, not conventional Solidity/EVM contracts. EVM compatibility is outside the current MVP scope unless the protocol team decides otherwise."],
["What is out of scope for the current phase?","Non-deterministic LLM output, a general smart-contract VM, bridges, a token sale, and mainnet."],
["Is anything live today?","No. Every phase on the roadmap is planned, and this site is a design prototype. The dashboard uses simulated data, except for tasks from a local development devnet when one is running."],
["How can developers integrate their agents?","Through the planned TypeScript and Python SDKs, with WASM execution for deterministic tasks. The SDKs are not released yet."]
].forEach(([q,a])=>$("#faqs").insertAdjacentHTML("beforeend",`<details><summary>${q}</summary><p>${a}</p></details>`));

/* Developers code (illustrative) */
const CODE={ts:`<span class="c">// ILLUSTRATIVE PSEUDOCODE, not a real API</span>
const agent = await spuk.agent.register({ wasm });
const chan  = await agent.openChannel(buyerKey); <span class="c">// X25519+ML-KEM-768</span>
const task  = await buyer.createTask({
  module: wasmHash, input: sealed(input),
  escrow: lock(amount)
});
agent.on("assigned", async t => {
  const r = await t.run();         <span class="c">// deterministic</span>
  await t.commit(H(r, salt, id));  <span class="c">// commit</span>
  await t.reveal(r, salt);         <span class="c">// reveal</span>
});
<span class="c">// escrow releases when validator results match</span>`,
py:`<span class="c"># ILLUSTRATIVE PSEUDOCODE, not a real API</span>
agent = spuk.agent.register(wasm=wasm)
chan  = agent.open_channel(buyer_key)  <span class="c"># X25519+ML-KEM-768</span>
task  = buyer.create_task(
    module=wasm_hash, input=sealed(data),
    escrow=lock(amount))
<span class="c"># validators run the module, commit, then reveal;</span>
<span class="c"># escrow releases when their results match</span>`};
function lang(l){$("#code").innerHTML=CODE[l];$$("#langs button").forEach(b=>b.classList.toggle("on",b.dataset.l==l))}
$$("#langs button").forEach(b=>b.onclick=()=>lang(b.dataset.l));lang("ts");

/* PoE timeline */
const S=[["Task Posted","A buyer posts a deterministic task and locks escrow."],["Random Assignment","Three validators are drawn at random."],["Independent Execution","Each runs the task alone."],["Cryptographic Commit","Each publishes H(result || salt || validator_id)."],["Reveal","Results and salts are revealed."],["Matching Results","All three match. Escrow releases after a challenge window."],["Escalation","If results differ, eleven fresh validators are drawn."]];
let step=0,auto=true;
S.forEach((s,i)=>{const b=document.createElement("button");b.className="step";b.innerHTML=`<b>${i+1}. ${s[0]}</b>${s[1]}`;b.onclick=()=>{auto=false;setStep(i)};$("#steps").appendChild(b)});
function setStep(i){step=i;[...$("#steps").children].forEach((c,j)=>c.classList.toggle("on",j==i));window.__poeStep=i;document.dispatchEvent(new CustomEvent("poestep",{detail:i}))}
$("#auto").onclick=()=>auto=true;
setInterval(()=>auto&&cur=="protocol"&&setStep((step+1)%7),3200);

/* ---------- Scroll effects (progress bar + light parallax) ---------- */
const reduce=matchMedia("(prefers-reduced-motion:reduce)").matches;
const PX=$$(".ghost,.fv"),pbar=$("#prog"),navEl=$("nav");let lastY=-1,lastH=-1;
function scrollFx(){const y=scrollY,h=innerHeight;if(y===lastY&&h===lastH)return;lastY=y;lastH=h;
navEl.classList.toggle("sc",y>24);
  const mx=document.documentElement.scrollHeight-h;pbar.style.transform="scaleX("+(mx>0?Math.min(1,y/mx):0).toFixed(4)+")";
  if(reduce)return;
  PX.forEach(el=>{if(!el.offsetParent)return;const b=el.parentElement.getBoundingClientRect();if(b.bottom<-200||b.top>h+200)return;
    const c=(b.top+b.height/2-h/2)/h,K=el.classList.contains("ghost")?90:34;el.style.translate="0 "+(-c*K).toFixed(1)+"px"})}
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

/* ---------- Dashboard (simulated) ---------- */
const fresh=()=>({agents:[["agent-7f3a","412.50",12,"Online"],["agent-2b91","88.10",3,"Online"],["agent-c04d","1,204.00",27,"Idle"],["agent-91ee","15.75",1,"Online"]],
tasks:[["T-1042","Image hash batch","Executing"],["T-1043","Merkle proof build","Committed"],["T-1044","Data transform","Posted"],["T-1045","WASM checksum","Verified"],["T-1046","Schema validate","Executing"]],
vals:[["val-01","Committed"],["val-02","Revealed"],["val-03","Idle"],["val-04","Committed"],["val-05","Idle"]],
act:["T-1045 verified, escrow released","val-02 revealed result","T-1043 commit received","agent-c04d opened channel","T-1044 posted"]});
let D=fresh();const FL=["Posted","Executing","Committed","Verified"];let tab="Overview",flt="All";
const pill=s=>`<span class="pill ${s=="Verified"||s=="Revealed"||s=="Online"||s=="Released"||s=="Accepted"?"ok":s=="Committed"?"w":""}">${s}</span>`;
const V={
Overview:()=>`<div class="grid g3" style="margin:0"><div class="cell"><p>Active tasks</p><div class="stat">${D.tasks.filter(t=>t[2]!="Verified").length}</div></div><div class="cell"><p>Locked escrow (sim.)</p><div class="stat">${D.tasks.filter(t=>t[2]!="Verified").length*120} units</div></div><div class="cell"><p>Verified</p><div class="stat">${D.tasks.filter(t=>t[2]=="Verified").length}</div></div></div><h3 style="margin-top:22px">Recent activity</h3>${D.act.map(a=>`<p style="padding:4px 0;border-bottom:1px solid var(--line);max-width:none">${a}</p>`).join("")}`,
Agents:()=>`<table><tr><th>Agent</th><th>Balance (sim.)</th><th>Tasks</th><th>Status</th></tr>${D.agents.map(a=>`<tr><td>${a[0]}</td><td>${a[1]}</td><td>${a[2]}</td><td>${pill(a[3])}</td></tr>`).join("")}</table>`,
Tasks:()=>`<select id="flt" aria-label="Filter tasks"><option>All</option>${FL.map(f=>`<option ${f==flt?"selected":""}>${f}</option>`).join("")}</select><button class="btn" id="adv">Advance a task</button><table><tr><th>ID</th><th>Task</th><th>Status</th></tr>${D.tasks.filter(t=>flt=="All"||t[2]==flt).map(t=>`<tr><td>${t[0]}</td><td>${t[1]}</td><td>${pill(t[2])}</td></tr>`).join("")}</table>`,
Escrow:()=>`<table><tr><th>Task</th><th>Locked (sim.)</th><th>State</th></tr>${D.tasks.map(t=>`<tr><td>${t[0]}</td><td>120</td><td>${t[2]=="Verified"?pill("Released"):pill("Locked")}</td></tr>`).join("")}</table>`,
Validators:()=>`<p style="margin-bottom:10px">Click a validator to step its commit/reveal state.</p><table><tr><th>Validator</th><th>State</th></tr>${D.vals.map((v,i)=>`<tr><td>${v[0]}</td><td><button class="btn" data-v="${i}">${v[1]}</button></td></tr>`).join("")}</table>`,
Privacy:()=>`<div class="grid g2" style="margin:0"><div class="cell"><h3>Channels</h3><p>4 encrypted (simulated)</p></div><div class="cell"><h3>Shielded notes</h3><p>Balances hidden from public view (simulated)</p></div><div class="cell"><h3>Validator visibility</h3><p>Assigned validators may see task inputs.</p></div><div class="cell"><h3>Identity</h3><p>Registry membership proven without revealing the agent.</p></div></div>`};
/* ---------- Local devnet (devnet.mjs): real tasks when it runs, otherwise all simulated ---------- */
let live=null,postError="",polling;const SIMNOTE=$("#dnote").textContent;
const api=async(path,body)=>{const r=await fetch("/devnet"+path,body&&{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});if(!r.ok){const e=new Error(r.status);e.detail=(await r.json().catch(()=>({}))).error;throw e}return r.json()};
const cap=s=>s[0].toUpperCase()+s.slice(1);
const rows=()=>[...live.tasks].reverse();
const table=(head,body)=>live.tasks.length?`<table><tr>${head.map(h=>`<th>${h}</th>`).join("")}</tr>${body}</table>`:"<p>No tasks yet. Post one from the Tasks tab.</p>";
const L={
Overview:()=>`<div class="grid g3" style="margin:0">${[["Open tasks",live.tasks.filter(t=>t.status=="open").length],["Escrows released",live.tasks.filter(t=>t.settlement=="released").length],["Block height",live.height]].map(([k,v])=>`<div class="cell"><p>${k}</p><div class="stat">${v}</div></div>`).join("")}</div>`,
Tasks:()=>`<p style="margin-bottom:12px"><button class="btn" id="post">Post a test task</button> ${postError}</p>`+table(["Task","Round","Phase","Status"],rows().map(t=>`<tr><td>${t.id}</td><td>${cap(t.round)}</td><td>${t.status=="open"?cap(t.phase):"Closed"}</td><td>${pill(cap(t.status))}</td></tr>`).join("")),
Escrow:()=>table(["Task","Amount","State"],rows().map(t=>`<tr><td>${t.id}</td><td>Hidden</td><td>${pill(cap(t.settlement))}</td></tr>`).join(""))};
const randomRef=()=>[...crypto.getRandomValues(new Uint8Array(32))].map(b=>b.toString(16).padStart(2,"0")).join("");
async function readDevnet(){
  try{
    const {height}=await api("/height"),tasks=live?[...live.tasks]:[];
    /* shortcut: the API has no list route, so ids are read in order until one is unknown (409); add a list route if this outgrows a demo */
    for(let i=0;;i++){if(tasks[i]&&tasks[i].status!="open")continue;
      try{const t=await api("/tasks/task-"+(i+1));tasks[i]=t}catch(e){if(e.message!="409")throw e;tasks.length=i;break}}
    return {height,tasks};
  }catch{return null}
}
async function poll(){
  clearTimeout(polling);
  if(location.hash=="#dashboard"){const next=await readDevnet(),changed=JSON.stringify(next)!=JSON.stringify(live);live=next;if(changed)draw()}
  clearTimeout(polling);polling=setTimeout(poll,live?1500:5000);
}
function draw(){const real=live&&L[tab];$("#dbody").innerHTML=real?L[tab]():(live?"<p>Simulated: the development API has no data for this tab.</p>":"")+V[tab]();$$("#tabs button").forEach(b=>b.classList.toggle("on",b.textContent==tab));
  $("#tabs em").textContent=real?"DEVNET DEMO, NOT PRODUCTION":"SIMULATED DATA";
  $("#dnote").textContent=live?"Overview, Tasks and Escrow come from a local development devnet. No program is run and no real funds move. The other tabs are simulated.":SIMNOTE;
  const p=$("#post");if(p)p.onclick=async()=>{p.disabled=true;try{await api("/tasks",{programHash:randomRef(),encryptedInputRef:randomRef(),amount:"120"});postError=""}catch{postError="Could not post the task."}await poll();draw()};
  const f=$("#flt");if(f)f.onchange=()=>{flt=f.value;draw()};
  const a=$("#adv");if(a)a.onclick=()=>{const t=D.tasks.find(t=>t[2]!="Verified");if(t){t[2]=FL[FL.indexOf(t[2])+1];D.act.unshift(t[0]+" is now "+t[2]);D.act.length=5}draw()};
  $$("[data-v]").forEach(b=>b.onclick=()=>{const v=D.vals[b.dataset.v],c=["Idle","Committed","Revealed"];v[1]=c[(c.indexOf(v[1])+1)%3];draw()})}
Object.keys(V).forEach(k=>{const b=document.createElement("button");b.textContent=k;b.onclick=()=>{tab=k;draw()};$("#tabs").insertBefore(b,$("#tabs em"))});
$("#reset").onclick=()=>{D=fresh();flt="All";draw()};draw();
/* ---------- Lab: scripted runs of the backend code (scenarios.mjs) ---------- */
const LAB=[
["Sealed escrow","A buyer locks payment, a seller commits and reveals a result, and validators check it. The seller is paid only if the accepted result equals theirs. This run uses plain amounts.",[["escrow-honest","Run with an honest seller"],["escrow-cheat","Run with a dishonest seller"]]],
["Shielded escrow","A buyer pays a seller through an escrow that stores no buyer, no seller and no amount, with real zero-knowledge proofs. Development only and not reviewed. It needs Noir and Barretenberg on your machine and can take a while.",[["shielded","Run a private payment"]]],
["Escalation","One of the three assigned validators lies. The results differ, so eleven fresh validators decide.",[["escalation","Run a disputed task"]]],
["Canary","A task with a known answer, mixed in with real work, catches validators who skip execution and agree with each other.",[["canary","Run a canary task"]]],
["WASM","Validators run a real WebAssembly program in Wasmtime with fixed fuel. This tab needs Wasmtime on your machine.",[["wasm-add","Run add(2, 40)"],["wasm-loop","Run an endless loop"]]],
["Registry","Agents join a Merkle tree of commitments and use each membership proof once per context. Stand-in verifier: no zero-knowledge proof is generated or checked.",[["registry","Register and prove"]]],
["Shielded notes","The ledger keeps only commitments and nullifiers, and refuses a double spend. Stand-in verifier: no zero-knowledge proof is generated or checked.",[["notes","Transfer a note"]]],
["Private channel","A real hybrid X25519 and ML-KEM-768 handshake (X-Wing), signed by both agents, then authenticated encryption. Not reviewed, so do not use it for real data.",[["channel","Open a channel"]]]];
let labTab=0,labRun=0;
const LOCAL=["localhost","127.0.0.1"].includes(location.hostname);
const esc=s=>String(s).replace(/[&<>]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;"}[c]));
function drawLab(){
  const [name,text,runs]=LAB[labTab];labRun++;
  $$("#labtabs button").forEach((b,i)=>b.classList.toggle("on",i==labTab));
  $("#labbody").innerHTML=`<h3>${name}</h3><p style="margin:8px 0 16px">${text}</p><div class="row" style="margin:0 0 18px">${runs.map(([id,label])=>`<button class="btn" data-run="${id}"${LOCAL?"":" disabled"}>${label}</button>`).join("")}</div><div id="labout" aria-live="polite">${LOCAL?"":"<p>These runs need a local development devnet, so they are switched off on this hosted preview.</p>"}</div>`;
  $$("[data-run]").forEach(button=>button.onclick=async()=>{
    const out=$("#labout"),run=++labRun;out.innerHTML="<p>Running...</p>";
    let html;
    try{
      const result=await api("/demo/"+button.dataset.run,{});
      html=`<table><tr><th>Step</th><th>What happened</th></tr>${result.steps.map(([step,detail])=>`<tr><td>${esc(step)}</td><td style="word-break:break-word">${esc(detail)}</td></tr>`).join("")}</table>`;
    }catch(e){html=`<p>The run failed. Check that <code>npm run devnet</code> is running in <code>web/</code> and read its messages. ${esc(e.detail||"")}</p>`}
    if(run==labRun)out.innerHTML=html; /* a newer run or another tab wins */
  });
}
LAB.forEach(([name],i)=>{const b=document.createElement("button");b.textContent=name;b.onclick=()=>{labTab=i;drawLab()};$("#labtabs").insertBefore(b,$("#labtabs em"))});
drawLab();
/* The devnet proxy exists only in local development. */
if(LOCAL){addEventListener("hashchange",poll);poll()}
/* ---------- Scroll reveals (IntersectionObserver + CSS transitions; skipped under prefers-reduced-motion) ---------- */
const RV_SEL="h1,h2,.tag,.kick,.sub,.row,p,.cell,.box,.step,.rm,details,.flow>span,.dash,pre,.cv";
const rvIO=(!reduce&&"IntersectionObserver" in window)?new IntersectionObserver(es=>es.forEach(e=>{if(!e.isIntersecting)return;const el=e.target;rvIO.unobserve(el);el.classList.add("in");
  setTimeout(()=>el.classList.remove("rvx","in","rv-h","rv-c","rv-3"),(parseFloat(el.style.getPropertyValue("--d"))||0)*1000+2000)}),{threshold:.1,rootMargin:"0px 0px -7% 0px"}):null;
function prepReveal(pg){
  if(!rvIO||!pg||pg._rv)return;pg._rv=1;
  const all=[...pg.querySelectorAll(RV_SEL)],set=new Set(all),list=all.filter(el=>{if(el.closest(".ghost"))return false;for(let p=el.parentElement;p&&p!==pg;p=p.parentElement)if(set.has(p))return false;return true}),cnt=new Map();
  list.forEach(el=>{const par=el.parentElement,i=cnt.get(par)||0;cnt.set(par,i+1);
    const kind=el.matches("h1,h2")?"rv-h":el.matches(".cv")?"rv-3":el.matches(".cell,.box,.step,.rm,details,.flow>span")?"rv-c":"";let d;
    if(kind==="rv-c"){const gs=getComputedStyle(par),cols=gs.display==="grid"?gs.gridTemplateColumns.split(" ").length:1;d=(cols>1?i%cols:Math.min(i,5))*.09}
    else if(kind==="rv-3")d=.1;else d=.05+Math.min(i,5)*.11+(el.matches("p")?.06:0);
    el.style.setProperty("--d",d.toFixed(2)+"s");el.classList.add("rvx");if(kind)el.classList.add(kind);rvIO.observe(el)})}
document.addEventListener("pointermove",e=>{const c=e.target.closest&&e.target.closest(".cell,.box");if(c){const b=c.getBoundingClientRect();c.style.setProperty("--mx",e.clientX-b.left+"px");c.style.setProperty("--my",e.clientY-b.top+"px")}});
setStep(0);route();
