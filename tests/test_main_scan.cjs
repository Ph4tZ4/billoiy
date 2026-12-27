const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const BILL='CR6970MPL000/7',LINK='https://example.com/q?n=CR6970MPL000%2F7&k=1';
const RECORD=[1,'',BILL,'','สถานี','2026-12-27',1,0,0,10,11,'ลย 1',0,0];
function scan(raw,{row=5,maxRows=100,duplicate=false,record=RECORD}={}){
 const log=[];
 const cell=name=>{
  const c={
   setValue:v=>(log.push(['set',name,v]),c),setValues:v=>(log.push(['set',name,...v.flat()]),c),
   setFormula:()=>c,setBackground:()=>c,clearContent:()=>c,clearNote:()=>c,
   getFormulasR1C1:()=>[['F']],setFormulasR1C1:f=>(log.push(['formulas',name,f.length,f[0][0]]),c),
   activate:()=>(log.push(['activate',name]),c),
  };
  return c;
 };
 const sheet={
  getName:()=>'รวมโรงงาน',getMaxRows:()=>maxRows,
  insertRowsAfter:(after,count)=>log.push(['insert',after,count]),
  getRange:(...a)=>cell(a.join(','))
 };
 const context=vm.createContext({console,SpreadsheetApp:{flush:()=>log.push(['flush'])}});
 vm.runInContext(fs.readFileSync('main.js','utf8'),context);
 context.findRecordByIndex=()=>(log.push(['lookup']),record);
 context.checkDuplicateOptimized=()=>duplicate;
 const result=context.processBarcode({getSheetByName:()=>({})},sheet,cell('scan'),row,raw,{});
 return {result,log,has:type=>log.some(x=>x[0]===type)};
}
let r=scan(LINK);
assert.equal(r.result,'ok');
assert.deepEqual(r.log.slice(0,3),[['set','scan',BILL],['flush'],['lookup']]);
assert(!r.has('activate'));
assert(!r.has('insert'));

r=scan(BILL);
assert.equal(r.result,'ok');
assert(!r.has('flush'));

r=scan(LINK,{row:100});
assert.equal(r.result,'ok');
assert.deepEqual(r.log.slice(-3),[['insert',100,1000],['formulas','101,12,1000,8',1000,'F'],['activate','101,20']]);

r=scan(LINK,{duplicate:true});
assert.equal(r.result,'duplicate');
assert.deepEqual(r.log.at(-1),['activate','scan']);

r=scan(LINK,{record:null});
assert.equal(r.result,'not-found');
assert.deepEqual(r.log.at(-1),['activate','scan']);

r=scan('https://example.com/nothing');
assert.equal(r.result,'invalid');
assert(!r.log.some(x=>x[0]==='set'&&x[1]==='scan'));
console.log('Sheet scan: CR shows before lookup, success leaves the cursor alone, new rows keep formulas');
