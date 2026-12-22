// Scenario tests for the Paperless plugin's automatic import. Run with: npm test
// Obsidian is replaced by a small stub, and Paperless by a fake server.
const Module=require('module'),assert=require('assert');
let notices=[],posts=[],reqs=0,down=false,confirmAnswer=true,modals=0,links={},vaultRef;
class TAbstractFile{} class TFile extends TAbstractFile{constructor(p){super();this.path=p;this.name=p.split('/').pop();this.extension=this.name.split('.').pop()}}
class TFolder extends TAbstractFile{}
class Plugin{constructor(app,data){this.app=app;this.data=data;this.cmds={}}addCommand(c){this.cmds[c.id]=c}addSettingTab(t){this.tab=t}registerEvent(){}async loadData(){return this.data}async saveData(){}}
const el=()=>({setText(){},createEl(){return el()},empty(){}});
class Modal{constructor(){this.titleEl=el();this.contentEl=el()}open(){modals++;Setting.buttons=[];this.onOpen();setTimeout(()=>Setting.buttons[confirmAnswer?1:0](),0)}close(){this.onClose()}}
class Setting{static buttons=[];addButton(f){const b={setButtonText(){return b},setCta(){return b},onClick(h){Setting.buttons.push(h);return b}};f(b);return this}}
// docs: 1 has archive link; 2 no link; 3 non-pdf original without archive, with link; 404 absent
const docs={1:{original_file_name:'a.pdf',archived_file_name:'b.pdf'},2:{original_file_name:'a.pdf',archived_file_name:null},3:{original_file_name:'x.docx',archived_file_name:null},4:{original_file_name:'a.pdf',archived_file_name:null}};
const reset=()=>{links={1:[{slug:'s1',file_version:'archive',expiration:null}],2:[],3:[{slug:'s3',file_version:'original',expiration:null}],4:[]};posts=[];notices=[];reqs=0;modals=0;down=false;confirmAnswer=true};
async function requestUrl(o){reqs++;await 0;if(down)throw new Error('ERR_CONNECTION_REFUSED');const u=new URL(o.url);let m;
 if(u.pathname==='/api/documents/')return{status:200,json:{results:[],count:0}};
 if(m=u.pathname.match(/^\/api\/documents\/(\d+)\/share_links\/$/)){if(!docs[m[1]])throw new Error('404');return{status:200,json:links[m[1]]}}
 if(m=u.pathname.match(/^\/api\/documents\/(\d+)\/$/)){if(!docs[m[1]])throw new Error('404');return{status:200,json:docs[m[1]]}}
 if(u.pathname==='/api/share_links/'){const b=JSON.parse(o.body);posts.push(b);if(!docs[b.document])throw new Error('400');links[b.document].push({slug:'n'+b.document,file_version:b.file_version,expiration:null});return{status:201,json:{slug:'x'}}}
 throw new Error('unexpected '+o.url)}
const stub={TAbstractFile,TFile,TFolder,Plugin,Modal,Setting,requestUrl,PluginSettingTab:class{},Notice:class{constructor(t){notices.push(t)}},normalizePath:p=>p.replace(/\/+/g,'/').replace(/^\/|\/$/g,'')||'/'};
const ol=Module._load;Module._load=(r,...a)=>r==='obsidian'?stub:ol(r,...a);
global.window=global;console.error=()=>{};
const P=require(process.argv[2]).default;
async function make(files,settings={}){reset();const f={},cb=[];const add=(p,t)=>{const x=new TFile(p);f[p]={x,t};cb.forEach(c=>c(x));return x};
 const vault={getFiles:()=>Object.values(f).map(v=>v.x),getMarkdownFiles:()=>Object.values(f).map(v=>v.x).filter(x=>x.extension==='md'),getAbstractFileByPath:p=>f[p]?.x??(p==='PDFs'?new TFolder():null),cachedRead:async x=>f[x.path].t,create:async(p,t)=>{if(f[p])throw new Error('exists');add(p,t)},createFolder:async()=>{},on:(e,c)=>cb.push(c)};
 let ready;const pl=new P({vault,workspace:{onLayoutReady:c=>ready=c}},{paperlessUrl:'http://p',paperlessAuthToken:'t',documentStoragePath:'PDFs',...settings});
 pl.onload();await sleep(5);for(const[p,t]of Object.entries(files))add(p,t);ready();return{pl,f,add}}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const ref=i=>`![[paperless-${i}.pdf]]`;
const has=(v,i)=>!!v.f[`PDFs/paperless-${i}.pdf`];
(async()=>{let v;const ok=m=>console.log('ok  '+m);
 v=await make({'Paperless/a.md':ref(1),'b.md':'[[paperless-2.pdf#page=2|x]] '+ref(1)+ref(404)});
 v.pl.cmds['import-missing-paperless-vault'].callback();await sleep(50);
 assert(has(v,1)&&has(v,2));assert.equal(v.f['PDFs/paperless-1.pdf'].t,'http://p/share/s1');assert.equal(posts.filter(p=>p.document=='2').length,1);assert(notices.at(-1).includes('Imported 2')&&notices.at(-1).includes('Failed 1'));ok('vault import, subpath/alias, deleted document reported');
 v=await make({'b.md':ref(2)});confirmAnswer=false;v.pl.cmds['import-missing-paperless-vault'].callback();await sleep(50);assert(modals===1&&reqs===0&&!has(v,2));ok('cancel makes no requests');
 v=await make({'b.md':ref(1),'x/paperless-1.pdf':'u'});v.pl.cmds['import-missing-paperless-vault'].callback();await sleep(50);assert(modals===0&&reqs===0);ok('placeholder elsewhere in vault counts as present');
 v=await make({'b.md':ref(1)});down=true;v.pl.cmds['import-missing-paperless-vault'].callback();await sleep(50);assert(reqs===1&&/REFUSED/.test(notices.at(-1)));ok('server down stops after one request');
 v=await make({'b.md':ref(2)});await v.pl.cmds['import-missing-paperless'].editorCallback({getValue:()=>ref(2)});assert(has(v,2));ok('single-note command still imports and creates link');
 v=await make({});v.add('Paperless/n.md',ref(1));await sleep(2200);assert(reqs===0&&!has(v,1));ok('automatic import is off by default');
 v=await make({'Paperless/old.md':ref(1)},{autoImport:true});await sleep(2200);assert(reqs===0);ok('existing notes ignored at startup');
 v=await make({},{autoImport:true,autoImportFolders:'Paperless/'});
 v.add('Paperless/sub/n.md',ref(1));v.add('Paperless/m.md',ref(2)+ref(3));v.add('Paperless2/n.md',ref(4));await sleep(2300);
 assert(has(v,1)&&!has(v,2)&&!has(v,4)&&!v.f['PDFs/paperless-3.share.md']);assert.equal(posts.length,0);assert(notices.length===1&&/share link/.test(notices[0]));ok('auto: folder limit, no links created without opt-in, one notice');
 v=await make({},{autoImport:true,autoCreateShareLinks:true});v.add('n.md',ref(2)+ref(1));v.add('m.md',ref(2));await sleep(2300);assert(has(v,1)&&has(v,2)&&posts.length===1);ok('auto with opt-in creates one link');
 v=await make({'b.md':ref(2)});const c=v.pl.cmds['import-missing-paperless'];await Promise.all([1,2].map(()=>c.editorCallback({getValue:()=>ref(2)})));assert(posts.length===1);ok('concurrent imports create one link');
 v=await make({},{autoImport:true});v.add('n.md',ref(1));v.pl.onunload();await sleep(2200);assert(reqs===0);ok('unload cancels pending import');
})().catch(e=>{console.log('FAIL',e.stack,notices,posts);process.exit(1)});
(async()=>{ // periodic toggle smoke test
 const v=await make({'b.md':ref(2)},{autoImport:false});
 await v.pl.setPeriodicImport(true); assert(v.pl.settings.periodicImport===true);
 await v.pl.setPeriodicImport(false); v.pl.onunload(); console.log('ok  periodic toggle on/off and unload');
})().catch(e=>{console.log('FAIL periodic',e);process.exit(1)});
