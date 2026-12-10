const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const source=fs.readFileSync('app/static/app.js','utf8');
const section=source.slice(source.indexOf('let scanQueue='),source.indexOf('let searchTimer;'));
const fields={
 barcode:{value:'',focus(){},select(){}},brake:{value:'0'},
 'bill-search':{value:''},'scan-form':{},'scan-preview':{}
};
let calls=[],pending=[],messages=[],details=[];
const context=vm.createContext({
 $:id=>fields[id],busy:false,station:'',page:1,message:(...args)=>messages.push(args),
 renderScanPreview:()=>{},refresh:async()=>{},openDetail:id=>details.push(id),
 api:async(url,job)=>{
  calls.push(job);
  await new Promise(resolve=>pending.push(resolve));
  if(job.bill==='BAD/3')throw Error('ไม่พบข้อมูล');
  return {...job,station:'A',status:'OK',id:7,saved:job.bill==='A/14'};
 }
});
vm.runInContext(section,context);
fields['scan-form'].requestSubmit=()=>fields['scan-form'].onsubmit({preventDefault(){}});
const submit=bill=>{fields.barcode.value=bill;fields.barcode.onkeydown({key:'Enter',preventDefault(){}})};
(async()=>{
 fields.barcode.value='A/1';
 if(fields.barcode.oninput)fields.barcode.oninput();
 await new Promise(resolve=>setTimeout(resolve,400));
 assert.equal(calls.length,0);
 submit('A/14');
 submit('https://example.com/q?n=a%2F2&k=1');
 submit('a/2');
 submit('bad/3');
 submit('?n=A%2F4');
 assert.equal(calls.length,1);
 for(let i=0;i<4;i++){
  assert.equal(pending.length,1);
  pending.shift()();
  await new Promise(resolve=>setImmediate(resolve));
 }
 assert.deepEqual(calls.map(x=>x.bill),['A/14','A/2','BAD/3','A/4']);
 assert.deepEqual(details,[7]);
 assert.equal(context.busy,false);
 assert.equal(fields.barcode.value,'');
 assert(messages.some(x=>x[1]===true));
 console.log('Scan queue: Enter confirms the whole barcode, duplicates are blocked, errors preserve order');
})().catch(e=>{console.error(e);process.exitCode=1});
