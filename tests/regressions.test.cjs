const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const html = fs.readFileSync(require('node:path').join(__dirname, '../index.html'), 'utf8');
const app = html.match(/<script>([\s\S]*?)<\/script>/)[1].split('/* ── event wiring ── */')[0];

function harness(stored = {}, rpc = async () => ({ data: null, error: null }), library = true) {
  const storage = new Map(Object.entries(stored));
  const elements = new Map();
  const el = id => {
    if (!elements.has(id)) elements.set(id, { value:'', checked:false, disabled:false, style:{},
      classList:{ add(){}, remove(){}, toggle(){} }, querySelectorAll(){return [];},
      setAttribute(){}, focus(){}, textContent:'', innerHTML:'' });
    return elements.get(id);
  };
  const client = { rpc, removeChannel() {}, channel() { throw Error('Unexpected channel'); } };
  const ctx = vm.createContext({ console:{error(){},log(){}}, structuredClone, TextEncoder, TextDecoder,
    URL, URLSearchParams, Uint8Array, Blob, setTimeout, clearTimeout,
    btoa:s => Buffer.from(s,'binary').toString('base64'), atob:s => Buffer.from(s,'base64').toString('binary'),
    window:{ supabase:library ? {createClient:()=>client} : undefined, addEventListener(){}, location:{} },
    navigator:{onLine:true}, document:{getElementById:el, querySelectorAll:()=>[]},
    localStorage:{ getItem:k=>storage.get(k) ?? null, setItem:(k,v)=>storage.set(k,v), removeItem:k=>storage.delete(k) },
    alert(){}, confirm:()=>true, crypto:require('node:crypto').webcrypto });
  vm.runInContext(app, ctx);
  const recalculate = vm.runInContext('recalc', ctx);
  vm.runInContext('renderSettings=()=>{}; renderTally=()=>{}; recalc=()=>{}; toast=()=>{}; showRoomBadge=()=>{}; hideLobby=()=>{};', ctx);
  return { ctx, el, storage, client, recalculate, run:s=>vm.runInContext(s,ctx) };
}
const menu = (extra={}) => ({wasabillMenu:1,type:'full',name:'Test',standard:[{id:'red',price:12}],seasonal:[],...extra});
const snapshot = { bill:{id:'bill-a', room_code:'room-a'}, diners:[{id:'diner-a',name:'A'}], menu_items:[], events:[] };
function defer() { let resolve; const promise = new Promise(r=>resolve=r); return {promise,resolve}; }

test('service charge rounds half cents correctly', () => {
  const h=harness();
  h.run("dishById('red').price=10.35; tally.people=[{counts:{red:1}}]");
  assert.equal(h.run('computeBillBreakdown().details[0].fee'),1.04);
});

test('bill calculations add prices, fees and discounts in cents', () => {
  const h=harness();
  h.run("dishById('red').price=0.1; dishById('silver').price=0.2; tally.people=[{counts:{red:1,silver:1}},{counts:{red:1}}]; settings.serviceCharge=false; settings.discount={enabled:true,type:'fixed',amount:0.03}");
  const bill=JSON.parse(h.run('JSON.stringify(computeBillBreakdown())'));
  assert.equal(bill.grandRaw,0.4);
  assert.equal(bill.grandFinal,0.37);
  assert.equal(bill.details[0].total,0.28);
  assert.equal(bill.details[1].total,0.09);
});

test('room refresh retries when realtime changes arrive during the snapshot', async () => {
  const pending=defer(); let calls=0;
  const h=harness({},async()=> ++calls === 1 ? pending.promise : {data:{...snapshot,bill:{id:'a',room_code:'a'}},error:null});
  h.run("saveRoom({bill_id:'a',room_code:'a'}); isOnline=true");
  const refresh=h.run('resyncRoom()');
  await new Promise(resolve=>setImmediate(resolve));
  h.run('roomChangeVersion++');
  pending.resolve({data:{...snapshot,bill:{id:'a',room_code:'a'}},error:null});
  await refresh;
  assert.equal(calls,2);
  assert.equal(h.run('resyncRequired'),false);
});

test('room edits are sent in order and a refresh waits for them', async () => {
  const first=defer(), calls=[];
  const h=harness({},(name,args)=>{ calls.push({name,args}); return name === 'update_settings' && calls.length === 1 ? first.promise : Promise.resolve(name === 'join_room' ? {data:{...snapshot,bill:{id:'a',room_code:'a'}},error:null} : {error:null}); });
  h.run("saveRoom({bill_id:'a',room_code:'a'}); isOnline=true; syncSettings({rounding:true}); syncSettings({rounding:false})");
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,1);
  const refresh=h.run('resyncRoom()');
  first.resolve({error:null});
  await refresh;
  assert.deepEqual(calls.map(c=>c.name),['update_settings','update_settings','join_room']);
  assert.equal(calls[1].args.p_rounding,false);
});

test('storage errors do not report successful history or menu saves', () => {
  const h=harness(); let warnings=0;
  h.ctx.alert=()=>warnings++;
  h.ctx.localStorage.setItem=()=>{throw new Error('quota');};
  assert.equal(h.run('saveBillToHistory(computeBillBreakdown(),null)'),false);
  assert.equal(warnings,1);
  assert.throws(()=>h.run('persistMenu('+JSON.stringify(menu())+')'),/could not save|無法儲存/);
});

test('room actions remain bound to the tab when another tab changes storage', async () => {
  const calls=[], h=harness({}, async (name, args) => { calls.push({name,args}); return {error:null}; });
  h.run("isOnline=true; saveRoom({bill_id:'a',room_code:'a'})");
  h.storage.set('kaiten_room_v1', JSON.stringify({bill_id:'b',room_code:'b'}));
  await h.run('finishAndClose()');
  assert.equal(calls[0].args.p_bill,'a');
  h.run('clearRoom()');
  assert.equal(JSON.parse(h.storage.get('kaiten_room_v1')).bill_id,'b');
});

test('a late diner response cannot alter an offline copy', async () => {
  const pending=defer(), h=harness({},()=>pending.promise);
  h.run("saveRoom({bill_id:'a'}); isOnline=true; setPeople(1); goOfflineFork()");
  pending.resolve({data:'late',error:null});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.run('tally.people.length'),1);
});

test('reconnecting to a closed room handles closure', async () => {
  const h=harness({},async()=>({data:null,error:null}));
  h.run("saveRoom({bill_id:'a',room_code:'a'}); isOnline=true; handleBillClosed=()=>{isOnline=false}");
  await h.run('resyncRoom()');
  assert.equal(h.run('isOnline'),false);
});

test('dish summary combines all diners and includes custom dishes in menu order', () => {
  const h=harness();
  h.run(`currentLang='en'; settings.seasonal=[{id:'seas_uni',name:'Uni special',price:12,seasonal:true}];
    tally.people=[{name:'A',counts:{red:3,silver:2,seas_uni:1}},{name:'B',counts:{red:5,silver:3,seas_uni:1,gold:0,removed:99}}]`);
  const rows=JSON.parse(h.run('JSON.stringify(getDishCountSummary())'));
  assert.deepEqual(rows,[{id:'red',name:'Red Plate',price:h.run("dishById('red').price"),count:8},{id:'silver',name:'Silver Plate',price:h.run("dishById('silver').price"),count:5},{id:'seas_uni',name:'Uni special',price:12,count:2}]);
  h.run('isOnline=true');
  assert.equal(h.run('getDishCountSummary().reduce((sum,d)=>sum+d.count,0)'),h.run('computeBillBreakdown().grandPlates'));
});

test('dish summary keeps same-name custom items separate and escapes markup', () => {
  const h=harness();
  h.run(`settings.seasonal=[{id:'seas_a',name:'<img src=x onerror=alert(1)>',price:1,seasonal:true},
    {id:'seas_b',name:'<img src=x onerror=alert(1)>',price:2,seasonal:true}];
    tally.people=[{counts:{seas_a:2,seas_b:3}}]; renderDishSummary()`);
  assert.equal(h.run('getDishCountSummary().length'),2);
  assert.ok(h.el('dishSummaryList').innerHTML.includes('&lt;img'));
  assert.ok(!h.el('dishSummaryList').innerHTML.includes('<img'));
});

test('dish summary handles empty bills and localizes standard dish labels', () => {
  const h=harness(); h.run("currentLang='en'; renderDishSummary()");
  assert.equal(h.el('dishSummaryList').innerHTML,'');
  assert.equal(h.el('dishSummaryEmpty').hidden,false);
  assert.equal(h.el('dishSummaryEmpty').textContent,'No dishes added yet.');
  h.run("currentLang='zh'; tally.people=[{counts:{red:1}}]; renderDishSummary()");
  assert.equal(h.el('dishSummaryEmpty').hidden,true);
  assert.ok(h.el('dishSummaryList').innerHTML.includes('紅碟'));
  assert.equal(h.el('dishSummaryCloseBtn').textContent,'關閉');
});

test('opening the summary refreshes counts and does not open the dialog twice', () => {
  const h=harness(); let opens=0;
  const dialog=h.el('dishSummaryDialog');
  dialog.showModal=()=>{dialog.open=true;opens++;};
  h.run('openDishSummary()');
  h.run("tally.people=[{counts:{red:8}}]; openDishSummary()");
  assert.equal(opens,1);
  assert.ok(h.el('dishSummaryList').innerHTML.includes('<strong>8</strong>'));
});

test('bill recalculation updates an open summary after remote or local count changes', () => {
  const h=harness(); h.run('renderStickyNav=()=>{}');
  h.el('dishSummaryDialog').open=true;
  h.run("tally.people=[{counts:{red:8}}]"); h.recalculate();
  assert.ok(h.el('dishSummaryList').innerHTML.includes('<strong>8</strong>'));
  h.run('settings.standard[0].price=0'); h.recalculate();
  assert.ok(h.el('dishSummaryList').innerHTML.includes('class="dish-summary-price">$0</small>'));
  h.run('tally.people[0].counts={}'); h.recalculate();
  assert.equal(h.el('dishSummaryList').innerHTML,'');
  assert.equal(h.el('dishSummaryEmpty').hidden,false);
});

test('diner summary uses final bill amounts for service charge, discount and rounding combinations', () => {
  const h=harness();
  h.run(`currentLang='en'; settings.standard=[{id:'red',price:12.3}];
    tally.people=[{name:'Alice',counts:{red:2}},{name:'Bob',counts:{red:1}},{name:'Empty',counts:{}}]`);
  const cases=[
    {service:false,discount:{enabled:false,type:'pct',amount:10},cents:[2460,1230,0]},
    {service:true,discount:{enabled:false,type:'pct',amount:10},cents:[2706,1353,0]},
    {service:false,discount:{enabled:true,type:'pct',amount:10},cents:[2214,1107,0]},
    {service:true,discount:{enabled:true,type:'pct',amount:10},cents:[2460,1230,0]},
    {service:false,discount:{enabled:true,type:'fixed',amount:5},cents:[2127,1063,0]},
    {service:true,discount:{enabled:true,type:'fixed',amount:5},cents:[2373,1186,0]}
  ];
  for (const c of cases) for (const rounding of [false,true]) {
    h.ctx.options=c;
    h.run(`settings.serviceCharge=options.service;settings.discount=options.discount;settings.rounding=${rounding};renderDishSummary()`);
    const html=h.el('dinerSummaryList').innerHTML;
    const amounts=[...html.matchAll(/class="diner-summary-total">([^<]*)</g)].map(m=>m[1]);
    const expected=c.cents.map(cents=>rounding?Math.round(cents/100):cents/100);
    h.ctx.expected=expected;
    assert.deepEqual(amounts,JSON.parse(h.run('JSON.stringify(expected.map(money))')));
    assert.deepEqual([...html.matchAll(/class="diner-summary-count">([^<]*)</g)].map(m=>m[1]),['2 plates','1 plates','0 plates']);
    const details=h.run('computeBillBreakdown().details');
    details.forEach((d,i)=>assert.equal(Math.round(d.total*100),Math.round(expected[i]*100)));
  }
});

test('open diner summary stays current and safely labels unnamed and renamed diners', () => {
  const h=harness(); h.run('renderStickyNav=()=>{}');
  h.el('dishSummaryDialog').open=true;
  h.run("currentLang='en'; tally.people=[{name:'',counts:{red:1}}]");
  h.recalculate();
  assert.ok(h.el('dinerSummaryList').innerHTML.includes('Person 1'));
  h.run(`tally.people[0].name='<img src=x onerror="alert(1)">';tally.people[0].counts.red=3`);
  h.recalculate();
  assert.ok(h.el('dinerSummaryList').innerHTML.includes('3 plates'));
  assert.ok(!h.el('dinerSummaryList').innerHTML.includes('<img'));
  assert.ok(h.el('dinerSummaryList').innerHTML.includes('&lt;img'));
  h.run("currentLang='zh';tally.people[0].name='';renderDishSummary()");
  assert.equal(h.el('dinerSummaryTitle').textContent,'每人總計');
  assert.ok(h.el('dinerSummaryList').innerHTML.includes('用餐者 1'));
  assert.ok(h.el('dinerSummaryList').innerHTML.includes('3 碟'));
});

test('entire inline application script parses, including event wiring', () => {
  for (const match of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) {
    if (match[1].trim()) assert.doesNotThrow(() => new vm.Script(match[1]));
  }
});

test('duplicate join submissions and refresh retries add only one diner', async () => {
  const pending=defer(); let adds=0, refreshes=0;
  const h=harness({},async name=>{
    if (name==='add_diner') { adds++; return pending.promise; }
    if (++refreshes===1) return {data:null,error:Error('refresh failed')};
    return {data:snapshot,error:null};
  });
  h.ctx.snap=snapshot;
  h.run("joinPanelRoomData=snap; joinPanelCode='room-a'; enterRoom=()=>{}; claimDiner=()=>{}");
  const first=h.run('submitJoinPanel()'); await h.run('submitJoinPanel()');
  h.run('closeJoinPanel()');
  assert.equal(h.run('joinPanelCode'),'room-a');
  pending.resolve({data:'diner-a',error:null}); await first;
  assert.equal(h.run('joinPanelBusy'),false);
  await h.run('submitJoinPanel()');
  assert.equal(adds,1); assert.equal(refreshes,2);
  assert.equal(JSON.parse(h.storage.get('kaiten_room_v1')).diner_id,'diner-a');
});

test('existing diner joins refresh the snapshot before entering', async () => {
  let refreshed=false;
  const h=harness({},async name=>{assert.equal(name,'join_room');refreshed=true;return {data:snapshot,error:null};});
  h.ctx.snap=snapshot;
  h.run("joinPanelRoomData=snap; joinPanelCode='room-a'; enterRoom=()=>{}; claimDiner=()=>{}");
  await h.run("submitJoinPanel({existingDinerId:'diner-a'})");
  assert.equal(refreshed,true);
});

test('late join lookup cannot reopen the panel after choosing offline', async () => {
  const pending=defer(); const h=harness({},()=>pending.promise);
  h.el('lobbyCodeInput').value='room-a';
  const work=h.run('joinRoomByCode()'); h.run('useOffline()');
  pending.resolve({data:snapshot,error:null}); await work;
  assert.equal(h.run('joinPanelRoomData'),null);
  assert.equal(h.run('joinLookupBusy'),false);
  assert.equal(h.el('lobbyJoinBtn').disabled,false);
});

test('thrown join errors release the busy guard', async () => {
  const h=harness({},async()=>{throw Error('network');}); h.ctx.snap=snapshot;
  h.run("joinPanelRoomData=snap; joinPanelCode='room-a'");
  await h.run('submitJoinPanel()');
  assert.equal(h.run('joinPanelBusy'),false);
});

test('late claim acknowledgement cannot restore an abandoned room pointer', async () => {
  const pending=defer();
  const h=harness({kaiten_room_v1:JSON.stringify({bill_id:'bill-a'})},()=>pending.promise);
  h.run('isOnline=true'); const work=h.run("claimDiner('diner-a')");
  h.run('useOffline()'); pending.resolve({error:null}); await work;
  assert.equal(h.storage.has('kaiten_room_v1'),false);
});

test('removed room channel ignores late realtime and connection callbacks', () => {
  const h=harness({kaiten_room_v1:JSON.stringify({bill_id:'bill-a'})});
  const events=[]; let status;
  const channel={on(type,filter,fn){events.push(fn);return this;},subscribe(fn){status=fn;return this;}};
  h.client.channel=()=>channel;
  h.run("isOnline=true; subscribeToRoom('bill-a'); useOffline()");
  for (const fn of events) fn({new:{id:'late',status:'closed'},old:{id:'late'}});
  status('SUBSCRIBED');
  assert.equal(h.run('channelConnected'),false);
  assert.equal(h.run("tally.people.some(p=>p.id==='late')"),false);
});

test('offline app starts when the Supabase CDN is unavailable', () => {
  assert.doesNotThrow(()=>harness({}, undefined, false));
});
test('malformed settings and tally records recover without crashing', () => {
  const h=harness({kaiten_settings_v1:JSON.stringify({standard:{},seasonal:[]}), kaiten_tally_v1:JSON.stringify({people:[null]})});
  assert.equal(h.run('settings.standard.length'),6);
  assert.equal(h.run('tally.people[0].name'),'');
});
test('menu schema rejects inherited object keys as standard dish IDs', () => {
  const h=harness(); h.ctx.input=menu({standard:[{id:'constructor',price:1}]});
  assert.throws(()=>h.run('normalizeMenuV1(input)'));
});
test('saved libraries keep all records and repaired IDs are stable', () => {
  const records=Array.from({length:202},(_,i)=>({...menu(),id:'m'+i})); records[0].id='';
  const h=harness({kaiten_menus_v1:JSON.stringify(records)});
  assert.equal(h.run('loadSavedMenus().length'),202);
  assert.equal(h.run('loadSavedMenus()[0].id'),h.run('loadSavedMenus()[0].id'));
});
test('discount cents never go to an empty diner or exceed a subtotal', () => {
  const h=harness();
  h.run("settings.serviceCharge=false; settings.standard=[{id:'red',price:0.01}]; settings.discount={enabled:true,type:'pct',amount:50}; tally.people=[{name:'A',counts:{red:1}},{name:'B',counts:{red:1}},{name:'Empty',counts:{}}]");
  const result=h.run('computeBillBreakdown()');
  assert.equal(result.details[2].disc,0);
  assert.ok(result.details.every(d=>d.disc>=0 && d.disc<=d.sub && d.total>=0));
  assert.equal(result.details.reduce((s,d)=>s+d.disc,0),0.01);
});
test('restore response cannot re-enter a room after choosing offline', async () => {
  const pending=defer(), room={bill_id:'bill-a',room_code:'room-a',diner_id:'diner-a'};
  const h=harness({kaiten_room_v1:JSON.stringify(room)},()=>pending.promise);
  h.run('enterRoom=()=>{isOnline=true;}');
  const work=h.run('restoreSavedRoom()'); h.run('useOffline()');
  pending.resolve({data:snapshot,error:null}); await work;
  assert.equal(h.run('isOnline'),false);
});
test('resync response is ignored after leaving its room', async () => {
  const pending=defer(), room={bill_id:'bill-a',room_code:'room-a'};
  const h=harness({kaiten_room_v1:JSON.stringify(room)},()=>pending.promise);
  h.run('isOnline=true'); const work=h.run('resyncRoom()'); h.run('isOnline=false');
  pending.resolve({data:snapshot,error:null}); await work;
  assert.equal(h.run('isOnline'),false);
});
test('seasonal add handles realtime echo before RPC and preserves next draft', async () => {
  const pending=defer(); let params;
  const h=harness({kaiten_room_v1:JSON.stringify({bill_id:'bill-a'})},(name,p)=>{params=p;return pending.promise;});
  h.run('isOnline=true'); h.el('seasName').value='Uni'; h.el('seasPrice').value='12';
  const work=h.run('addSeasonal()');
  h.ctx.echo={id:'item-a',dish_key:params.p_dish_key,name:'Uni',price:12,kind:'seasonal',is_active:true};
  h.run('applyRemoteMenuItemUpsert(echo)');
  h.el('seasName').value='Next dish'; h.el('seasPrice').value='20';
  pending.resolve({data:'item-a',error:null}); await work;
  assert.equal(h.run('settings.seasonal.length'),1);
  assert.equal(h.el('seasName').value,'Next dish');
});
test('failed seasonal preset import leaves no unsaved local menu rows', async () => {
  const h=harness({kaiten_room_v1:JSON.stringify({bill_id:'bill-a'})},async()=>({data:null,error:Error('offline')}));
  h.ctx.input=menu({type:'seasonal',standard:[],seasonal:[{name:'Uni',price:12}]});
  h.run('isOnline=true'); await h.run('applySeasonalSet(input)'); await h.run('roomMenuSyncQueue');
  assert.equal(h.run('settings.seasonal.length'),0);
});
test('archiving a dish also removes its reverse event mapping', () => {
  const h=harness(); h.run("dishKeyByMenuItemId['item-a']='seas_a'");
  h.run("applyRemoteMenuItemUpsert({id:'item-a',dish_key:'seas_a',is_active:false})");
  assert.equal(h.run("dishKeyByMenuItemId['item-a']"),undefined);
});

test('saved specials layer onto full/default menus without changing presets', () => {
  const preset={...menu({type:'seasonal',standard:[],seasonal:[{name:'  UNI  Special ',price:30},{name:'Salmon',price:9}]}),id:'specials'};
  const h=harness({kaiten_menus_v1:JSON.stringify([preset])});
  h.run("createPanelSeasonal=[{name:'Uni Special',price:12},{name:'Other',price:5}]");
  const prices=h.run('JSON.stringify(createPanelStandard)');
  h.run("addSavedSpecialsToCreatePanel('specials'); addSavedSpecialsToCreatePanel('specials')");
  assert.equal(h.run('createPanelSeasonal.length'),3);
  assert.equal(h.run('createPanelSeasonal[0].price'),30);
  assert.equal(h.run('JSON.stringify(createPanelStandard)'),prices);
  assert.equal(h.run("loadSavedMenus()[0].seasonal[0].name"),'UNI  Special');
  h.run("createPanelSeasonal[0].price=99");
  assert.equal(h.run('loadSavedMenus()[0].seasonal[0].price'),30);
});
test('rapid seasonal applies wait for acknowledgements and reuse the added row', async () => {
  const calls=[];
  const h=harness({kaiten_room_v1:JSON.stringify({bill_id:'bill-a'})},async(name,p)=>{
    calls.push({name,p}); return {data:name==='add_menu_item'?'item-a':null,error:null};
  });
  h.ctx.input=menu({type:'seasonal',standard:[],seasonal:[{name:'Uni',price:12}]});
  h.run('isOnline=true'); const first=h.run('applySeasonalSet(input)');
  h.ctx.input2=menu({type:'seasonal',standard:[],seasonal:[{name:'Uni',price:20}]});
  const second=h.run('applySeasonalSet(input2)'); await Promise.all([first,second]);
  assert.deepEqual(calls.map(c=>c.name),['add_menu_item','update_menu_item']);
  assert.equal(h.run('settings.seasonal.length'),1);
  assert.equal(h.run('settings.seasonal[0].price'),20);
});
test('Unicode portable menus round-trip without runtime or bill fields', () => {
  const h=harness(); h.ctx.input={...menu({name:'寿司 🍣',seasonal:[{name:'海膽',price:22}]}),id:'local',tally:{secret:true}};
  const result=h.run('decodeSharedMenu(encodeSharedMenu(input))');
  assert.equal(result.name,'寿司 🍣'); assert.equal(result.id,undefined); assert.equal(result.tally,undefined);
});

function workerHarness() {
  const handlers={}, deleted=[]; const shell={ok:true, body:'cached app'};
  const cache={addAll:async()=>{},put:async()=>{}};
  const ctx=vm.createContext({URL,Response,fetch:async()=>{throw Error('offline');},
    caches:{open:async()=>cache, match:async url=>String(url).endsWith('/index.html')?shell:undefined,
      keys:async()=>['sushi-split-v17','unrelated-cache'],delete:async key=>deleted.push(key)},
    self:{registration:{scope:'https://example.test/app/'},addEventListener:(name,fn)=>handlers[name]=fn,
      clients:{claim(){}},skipWaiting(){}}});
  vm.runInContext(fs.readFileSync(require('node:path').join(__dirname,'../sw.js'),'utf8'),ctx);
  return {handlers,deleted,shell};
}
test('offline navigation to root and room URLs falls back to app shell', async () => {
  const w=workerHarness();
  for (const path of ['/app/','/app/?room=red-tea','/app/index.html']) {
    let result; w.handlers.fetch({request:{method:'GET',mode:'navigate',url:'https://example.test'+path},respondWith:p=>result=p});
    assert.equal(await result,w.shell);
  }
});
test('service worker bypasses RPC writes and preserves unrelated caches', async () => {
  const w=workerHarness(); let intercepted=false;
  w.handlers.fetch({request:{method:'POST'},respondWith:()=>intercepted=true});
  assert.equal(intercepted,false);
  let work; w.handlers.activate({waitUntil:p=>work=p}); await work;
  assert.deepEqual(w.deleted,['sushi-split-v17']);
});
