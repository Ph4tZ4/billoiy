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

// หน้าแถบ: ยิงรัวได้ ส่งทีละใบตามลำดับ และใบที่ล้มเหลวไม่หยุดคิว
const html=load().scanSidebarHtml();
const element=()=>({value:'',textContent:'',children:[],focus(){},append(...x){this.children.push(...x)},prepend(x){this.children.unshift(x)}});
const nodes={scan:element(),list:element(),pending:element(),form:element()},calls=[];
const runner=(ok,fail)=>({withSuccessHandler:f=>runner(f,fail),withFailureHandler:f=>runner(ok,f),scanFromSidebar:bill=>calls.push({bill,ok,fail})});
const page=vm.createContext({window:{},document:{getElementById:id=>nodes[id],createElement:element},google:{script:{run:runner()}}});
vm.runInContext(html.match(/<script>([\s\S]*)<\/script>/)[1],page);
const shoot=text=>{nodes.scan.value=text;nodes.form.onsubmit({preventDefault(){}})};
shoot(LINK);shoot('');shoot('A000/2');shoot('A000/3');
assert.equal(nodes.scan.value,'');
assert.equal(nodes.list.children.at(-1).children[0].textContent,BILL);
assert.deepEqual(calls.map(x=>x.bill),[BILL]);
assert.match(nodes.pending.textContent,/เหลือ 3 บิล/);
calls[0].ok({status:'OK',sheet:'รวมโรงงาน',row:10});
calls[1].fail(Error('timeout'));
calls[2].ok({status:'ไม่พบข้อมูล'});
assert.deepEqual(calls.map(x=>x.bill),[BILL,'A000/2','A000/3']);
assert.deepEqual(nodes.list.children.map(x=>x.className),['warn','error','ok']);
assert.equal(nodes.pending.textContent,'บันทึกครบแล้ว');
console.log('Scan sidebar: right sheet, no duplicates, ordered queue, failures stay visible');
