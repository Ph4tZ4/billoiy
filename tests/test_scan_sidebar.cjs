const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const BILL='CR6970MPL000/7',LINK='https://example.com/q?n=CR6970MPL000%2F7&k=1';
const RECORD=[1,'',BILL,'','สถานี','2026-12-27',1,0,0,10,11,'ลย 1',0,0];
function load(){
 const context=vm.createContext({console:{log(){}}});
 vm.runInContext(fs.readFileSync('main.js','utf8'),context);
 return context;
}
function save(raw,{record=RECORD,dupColumn=0,last={1:9,20:9},station='สถานี'}={}){
 const log=[];let locked=false;
 const cell=name=>{const c={setValues:v=>(assert(locked),log.push([name,...v.flat()]),c),setFormula:f=>(log.push([name,f]),c),setBackground:()=>c};return c};
 const sheet={getMaxRows:()=>1000,getRange:(...a)=>cell(a.join(','))};
 const context=load();
 Object.assign(context,{
  LockService:{getDocumentLock:()=>({waitLock(){locked=true},releaseLock(){locked=false}})},
  SpreadsheetApp:{flush(){},getActiveSpreadsheet:()=>({getSheetByName:name=>(log.push(['open',name]),sheet)})},
  findRecordByIndex:()=>record,findStationNameInBigData:()=>station,
  checkDuplicateOptimized:(s,b,column)=>column===dupColumn,
  getLastRowInColumn:(s,column)=>last[column]
 });
 const result={...context.scanFromSidebar(raw)};
 assert.equal(locked,false);
 return {result,log,writes:log.filter(x=>x[0]!=='open')};
}
let r=save(LINK);
assert.deepEqual(r.result,{status:'OK',sheet:'รวมโรงงาน',row:10});
assert.deepEqual(r.writes.map(x=>x[0]),['10,1,1,9','10,12','10,20,1,2']);
assert.deepEqual(r.writes[2].slice(1),[BILL,'OK']);

r=save('CR6970MPL096/2',{last:{1:0,20:0}});
assert.deepEqual(r.result,{status:'OK',sheet:'สถานี',row:3});

r=save(LINK,{record:null,last:{1:9,20:12}});
assert.deepEqual(r.result,{status:'ไม่พบข้อมูล',sheet:'รวมโรงงาน',row:13});
assert.deepEqual(r.writes,[['13,20,1,2',BILL,'ไม่พบข้อมูล']]);

for(const dupColumn of [2,20]){
 r=save(LINK,{dupColumn});
 assert.equal(r.result.status,'ข้อมูลซ้ำ');
 assert.deepEqual(r.writes,[]);
}
assert.equal(save('https://example.com/nothing').result.status,'รูปแบบผิด');
r=save('CR6970MPL999/1',{record:null,station:null});
assert.equal(r.result.status,'ไม่พบรหัสสถานี 999');
assert.deepEqual(r.writes,[]);

// หน้าแถบ: คิวเรียงลำดับ ลองใหม่เอง หยุดเมื่อบันทึกไม่ได้ และกู้คิวเมื่อเปิดใหม่
const script=load().scanSidebarHtml().match(/<script>([\s\S]*)<\/script>/)[1];
const element=()=>({value:'',textContent:'',hidden:false,children:[],focus(){},append(...x){this.children.push(...x)},prepend(x){this.children.unshift(x)}});
function open(localStorage){
 const nodes={},calls=[],timers=[];
 const node=id=>nodes[id]??=element();
 const runner=(ok,fail)=>({withSuccessHandler:f=>runner(f,fail),withFailureHandler:f=>runner(ok,f),scanFromSidebar:bill=>calls.push({bill,ok,fail})});
 vm.runInContext(script,vm.createContext({window:{},localStorage,setTimeout:f=>timers.push(f),document:{getElementById:node,createElement:element},google:{script:{run:runner()}}}));
 return {node,calls,
  shoot:text=>{node('scan').value=text;node('form').onsubmit({preventDefault(){}})},
  fail:()=>{calls.at(-1).fail(Error('ต้องมีการตรวจสอบสิทธิ์'));timers.shift()?.()},
  ok:()=>calls.at(-1).ok({status:'OK',sheet:'รวมโรงงาน',row:10})};
}
const saved={};
const storage={getItem:k=>saved[k]??null,setItem:(k,v)=>{saved[k]=v}};
const kept=()=>JSON.parse(saved.pendingBills);

let page=open(storage);
page.shoot(LINK);page.shoot('');page.shoot('A000/2');page.shoot('A000/3');
assert.deepEqual(page.calls.map(x=>x.bill),[BILL]);
assert.deepEqual(kept(),[BILL,'A000/2','A000/3']);
page.fail();
assert.deepEqual(page.calls.map(x=>x.bill),[BILL,BILL]);
assert.equal(page.node('stop').hidden,true);
page.ok();
assert.deepEqual(kept(),['A000/2','A000/3']);

for(let i=0;i<4;i++)page.fail();
assert.equal(page.calls.length,6);
assert.equal(page.node('stop').hidden,false);
assert.equal(page.node('scan').disabled,true);
assert.match(page.node('stop-count').textContent,/ยังไม่บันทึก 2 ใบ/);
assert.match(page.node('stop-reason').textContent,/สิทธิ์/);
assert.match(page.node('pending').textContent,/ยังไม่บันทึก 2/);
page.shoot('A000/4');
assert.deepEqual(kept(),['A000/2','A000/3']);

page.node('retry').onclick();
assert.equal(page.node('scan').disabled,false);
assert.equal(page.calls.at(-1).bill,'A000/2');

page=open(storage);
assert.deepEqual(page.node('list').children.map(x=>x.children[0].textContent),['A000/3','A000/2']);
page.ok();page.ok();
assert.deepEqual(page.calls.map(x=>x.bill),['A000/2','A000/3']);
assert.deepEqual(kept(),[]);
assert.equal(page.node('pending').textContent,'บันทึกครบแล้ว');

const blocked=()=>{throw Error('blocked')};
page=open({getItem:blocked,setItem:blocked});
page.shoot(BILL);page.ok();
assert.equal(page.node('pending').textContent,'บันทึกครบแล้ว');
console.log('Scan sidebar: right sheet, no duplicates, failed bills stay queued, scanning stops, queue survives reopening');
