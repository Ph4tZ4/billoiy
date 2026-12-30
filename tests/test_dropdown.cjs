const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
class Element{
 constructor(tag='div'){this.tagName=tag.toUpperCase();this.children=[];this.attributes={};this.style={};this.hidden=false;this.listeners={};this.classList={add(){}};this.value='';this.parentElement={firstChild:{textContent:'Label'}}}
 append(...items){this.children.push(...items)}appendChild(item){this.children.push(item);return item}after(root){this.root=root}closest(selector){return selector==='dialog'?this.dialog||null:null}contains(el){return this===el||this.children.some(x=>x.contains(el))}setAttribute(k,v){this.attributes[k]=String(v)}getAttribute(k){return this.attributes[k]}addEventListener(k,fn){this.listeners[k]=fn}dispatchEvent(e){this.lastEvent=e}focus(){}getBoundingClientRect(){return {left:16,top:200,bottom:244,width:180}}get offsetWidth(){return parseFloat(this.style.width)||180}get offsetHeight(){return Math.min(this.children.length*44,parseFloat(this.style.maxHeight)||320)}
 set innerHTML(html){this.html=html;this.children=[];for(const match of html.matchAll(/data-value="([^"]*)"/g)){const e=new Element('button');e.dataset={value:match[1]};e.closest=()=>e;this.children.push(e)}}get innerHTML(){return this.html}
}
const nodes={};for(const id of ['dash-status','dash-grade','bulk-grade','trend-range','sort','dash-station']){const s=new Element('select');s.options=[{value:'',text:'ทั้งหมด'},{value:'A',text:'A'},{value:'B',text:'B'}];Object.defineProperty(s,'selectedIndex',{get:()=>s.options.findIndex(o=>o.value===s.value)});nodes[id]=s}
const document={body:new Element('body'),createElement:tag=>new Element(tag),addEventListener:()=>{}};
const context=vm.createContext({$:id=>nodes[id],document,window:{addEventListener:()=>{}},innerHeight:844,innerWidth:390,Event:class{constructor(type){this.type=type}},esc:x=>String(x),gradeLabel:x=>String(x)});
const source=fs.readFileSync('app/static/dashboard.js','utf8');vm.runInContext(source.slice(source.indexOf('const comboControls='),source.indexOf('const calendarControls=')),context);
for(const id of ['dash-status','dash-grade','bulk-grade','trend-range','sort','dash-station'])vm.runInContext(`enhanceSelect('${id}')`,context);
const controls=vm.runInContext('comboControls',context);
for(const id of ['dash-status','dash-grade','bulk-grade','trend-range','sort'])assert.equal(controls[id].input.tagName,'BUTTON');assert.equal(controls['dash-station'].input.tagName,'INPUT');
const status=controls['dash-status'];status.input.onclick();assert.equal(status.menu.hidden,false);assert.equal(status.menu.children.length,3);assert(document.body.children.includes(status.menu));assert(!status.root.children.includes(status.menu));
status.menu.listeners.pointerdown({clientX:10,clientY:10});status.menu.listeners.pointermove({clientX:10,clientY:100});status.menu.onclick({target:status.menu.children[1]});assert.equal(nodes['dash-status'].value,'');
status.menu.listeners.pointerdown({clientX:10,clientY:100});status.menu.onclick({target:status.menu.children[1]});assert.equal(nodes['dash-status'].value,'A');assert.equal(status.menu.hidden,true);assert.equal(nodes['dash-status'].lastEvent.type,'change');
const multi=new Element('select');multi.multiple=true;multi.options=['','A','B','C'].map(v=>({value:v,text:v||'ทุกสถานี',selected:false}));nodes['office-station']=multi;
vm.runInContext("enhanceSelect('office-station')",context);const stations=controls['office-station'];const tick=i=>{stations.menu.listeners.pointerdown({clientX:0,clientY:0});stations.menu.onclick({target:stations.menu.children[i]})};
stations.input.onclick();tick(2);tick(4);assert.equal(vm.runInContext("stationFilter('office-station')",context),'A\nC');assert.equal(stations.menu.hidden,false);
stations.close();assert.equal(stations.input.value,'เลือก 2 สถานี');stations.input.onclick();tick(2);stations.close();assert.equal(stations.input.value,'C');
stations.input.onclick();tick(0);stations.close();assert.equal(vm.runInContext("stationFilter('office-station')",context),'');assert.equal(stations.input.value,'ทุกสถานี');
multi.options=['','600035 ก','600036 ข','รวมโรงงาน'].map(v=>({value:v,text:v||'ทุกสถานี',selected:false}));const picked=()=>vm.runInContext("stationFilter('office-station')",context);
stations.input.onclick();tick(1);assert.equal(picked(),'600035\n600036');stations.close();assert.equal(stations.input.value,'เฉพาะสถานี (2)');
stations.input.onclick();tick(2);assert.equal(picked(),'600036');tick(1);assert.equal(picked(),'600035\n600036');tick(1);assert.equal(picked(),'');
console.log('Dropdowns: choice-only fields, searchable multi-select station, unclipped portal and swipe does not select passed');
