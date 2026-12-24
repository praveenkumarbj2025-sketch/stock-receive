import {parsePDF} from './parser.mjs?v=3';
import {DEFAULT_CLOUD} from './cloud-config.mjs';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=v=>v==null?'—':Number(v).toLocaleString('en-IN',{style:'currency',currency:'INR'});
const read=(k,f)=>{try{return JSON.parse(localStorage.getItem(k))??f}catch{return f}};
const LOCAL='stockreceive.v1.local', CONFIG='stockreceive.v1.cloud';
let config=read(CONFIG,DEFAULT_CLOUD), session=config?.session||null, scope=session?.user?.id?'stockreceive.v1.'+config.url+'.'+session.user.id:LOCAL;
let records=read(scope,{}), active=null, pendingReview=[], importing=false, syncing=false, purging=false, timer, onlineError='', storageError=false, toastTimer, retryTimer, syncAgain=false;
function persist(){try{localStorage.setItem(scope,JSON.stringify(records));storageError=false;return true}catch(e){storageError=true;toast('Device storage failed. Keep this page open and export your report.');return false}}
function toast(s){$('toast').textContent=s;$('toast').classList.add('show');clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').classList.remove('show'),4500)}
let view='receiving', choosing=false, selected=new Set(), displayed=[], actionId=null;
function dayKey(i){
 const m=String(i.date||'').trim().match(/^(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})$/);
 if(!m)return null;const month=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'].indexOf(m[2].slice(0,3).toLowerCase())+1,day=Number(m[1]),year=Number(m[3]);if(!month||day<1||day>31)return null;
 const d=new Date(Date.UTC(year,month-1,day));if(d.getUTCMonth()!==month-1||d.getUTCDate()!==day)return null;return d.toISOString().slice(0,10)
}
function dailyGroups(){const groups=new Map();for(const r of Object.values(records)){const i=r.data;if(i.deletedAt)continue;const day=dayKey(i),id=day?'day:'+day:i.id;if(!groups.has(id))groups.set(id,[]);groups.get(id).push(i)}return groups}
function dailyInvoice(id,members){if(!members?.length)return null;const date=members[0].date;return {id,date,supplier:'Hyperpure',members,total:members.every(i=>i.total!=null)?members.reduce((s,x)=>s+Number(x.total),0):null,createdAt:id.startsWith('day:')?id.slice(4):members[0].createdAt,completedAt:members.every(i=>i.completedAt)?members.map(i=>i.completedAt).sort().at(-1):null,items:members.flatMap(i=>i.items.map(it=>({...it,key:i.id+':'+it.key,sourceKey:it.key,invoiceId:i.id}))).sort((a,b)=>a.name.localeCompare(b.name)||a.invoiceId.localeCompare(b.invoiceId))}}
function inv(){if(active?.startsWith('day:'))return dailyInvoice(active,dailyGroups().get(active));return records[active]?.data}
function groupMode(){return active?.startsWith('day:')}
function activeMembers(i=inv()){return i?.members|| (i?[i]:[])}
function activeConflict(i=inv()){return activeMembers(i).some(x=>records[x.id]?.conflict)}
function realItem(key){const i=inv(),it=i?.items.find(x=>x.key===key);if(!it)return null;const id=it.invoiceId||i.id,r=records[id],item=r?.data.items.find(x=>x.key===(it.sourceKey||it.key));if(!item||r.conflict||r.data.completedAt||r.data.deletedAt||purging)return null;return {id,it:item}}

function switchView(next){view=next;choosing=false;selected.clear();$('invoiceSearch').value='';$('statusFilter').value=next==='receiving'?'open':'all';go('home')}
function ask(title,message,label,fn){$('confirmTitle').textContent=title;$('confirmMessage').textContent=message;$('confirmAction').textContent=label;$('confirmAction').classList.toggle('danger',label==='Delete'||label==='Delete forever');$('confirmAction').onclick=()=>{$('confirmDialog').close();fn()};$('confirmDialog').showModal()}
$('cancelAction').onclick=()=>$('confirmDialog').close();
function trash(ids,restore=false){if(purging){toast('Wait for permanent deletion to finish.');return}const affected=ids.filter(id=>records[id]&&!!records[id].data.deletedAt===restore&&!records[id].conflict);if(!affected.length){toast('No eligible invoices. Resolve cloud conflicts first.');return}ask(restore?'Restore invoices?':'Delete invoices?',restore?'Move '+affected.length+' invoice(s) back to your lists.':'Move '+affected.length+' invoice(s) to Trash. You can restore them later.',restore?'Restore':'Delete',()=>{for(const id of affected)update(id,i=>{if(restore)delete i.deletedAt;else i.deletedAt=new Date().toISOString()});selected.clear();choosing=false;if(active)go('home');else renderHome();toast(affected.length+' invoice(s) '+(restore?'restored':'moved to Trash'))})}
function purgeInvoices(ids){
 if(purging||importing||syncing){toast('Please wait for the current operation to finish.');return}
 const candidates=ids.map(id=>({id,createdAt:records[id]?.data.createdAt,deletedAt:records[id]?.data.deletedAt})).filter(x=>x.deletedAt&&!records[x.id].conflict);
 if(!candidates.length){toast('No eligible invoices in Trash.');return}
 if(session&&!navigator.onLine){toast('Connect to the internet to permanently delete cloud invoices.');return}
 ask('Permanently delete '+candidates.length+' invoice(s)?','This permanently removes the invoice, its checks and remarks. It cannot be restored. You can upload the same PDF again as a fresh invoice.','Delete forever',async()=>{
  if(purging||importing||syncing){toast('Please wait for sync or import to finish, then try again.');return}
  const startScope=scope;let removed=0,failed=0;
  if(session){await syncCloud();if(scope!==startScope||onlineError||!navigator.onLine){toast('Cloud sync unavailable. No permanent deletion attempted.');return}}
  purging=true;document.body.setAttribute('aria-busy','true');status();
  try{
   for(const x of candidates){
    const r=records[x.id];if(!r){removed++;continue}
    if(!r.data.deletedAt||r.data.createdAt!==x.createdAt||r.data.deletedAt!==x.deletedAt||r.conflict||(session&&(r.dirty||r.rev==null))){failed++;continue}
    try{
     if(session){const q='/rest/v1/stock_invoices?invoice_no=eq.'+encodeURIComponent(x.id)+'&revision=eq.'+r.rev+'&payload->>createdAt=eq.'+encodeURIComponent(x.createdAt)+'&payload->>deletedAt=eq.'+encodeURIComponent(x.deletedAt)+'&select=invoice_no';const result=await req(q,{method:'DELETE',headers:{Prefer:'return=representation'}});if(!Array.isArray(result)||result.length!==1){failed++;continue}}
     delete records[x.id];if(!persist()){records[x.id]=r;failed++;continue}removed++;
    }catch(e){failed++;console.warn('Permanent deletion failed',e.message)}
   }
  }finally{purging=false;document.body.removeAttribute('aria-busy');selected.clear();choosing=false;refreshView();if(session)schedule();toast(removed+' permanently deleted'+(failed?' · '+failed+' not deleted; sync and try again':' · You can upload these PDFs again.'))}
 });
}
function downloadBackup(ids){const data=ids.filter(id=>records[id]).map(id=>structuredClone(records[id].data));if(!data.length){toast('No invoices to export');return}const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([JSON.stringify({version:1,exportedAt:new Date().toISOString(),invoices:data},null,2)],{type:'application/json'}));a.download='stock-receive-backup-'+new Date().toISOString().slice(0,10)+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)}
function resetInvoice(id){const r=records[id];if(!r||r.conflict||r.data.deletedAt)return;ask('Reset receiving?','All checked units, issue statuses and remarks for this invoice will be cleared. The invoice and quantities are retained.','Reset',()=>{update(id,i=>{i.completedAt=null;for(const it of i.items){it.notes='';if(it.measured){it.received=0;it.missing=0;it.damaged=0}else it.units.fill('pending')}});refreshView();toast('Receiving progress reset')})}
function openActions(id){if(purging){toast('Wait for permanent deletion to finish.');return}const i=records[id]?.data;if(!i)return;actionId=id;$('actionsTitle').textContent=i.id;$('actionsList').innerHTML=i.deletedAt?'<button data-action="restore">Restore invoice</button><button class="danger-text" data-action="purge">Delete forever</button><button data-action="csv">Export CSV</button><button data-action="backup">Download invoice JSON</button>':'<button data-action="open">'+(i.completedAt?'View daily report':'Open daily checklist')+'</button><button data-action="csv">Export CSV</button><button data-action="backup">Download invoice JSON</button>'+(i.completedAt?'<button data-action="reopen">Reopen completed invoice</button>':'')+'<button data-action="reset">Reset receiving progress</button><button class="danger-text" data-action="delete">Delete invoice (move to Trash)</button>';if(records[id].conflict)$('actionsList').insertAdjacentHTML('afterbegin','<button data-action="resolve">Resolve cloud conflict</button>');$('actionsDialog').showModal()}
$('closeActions').onclick=()=>$('actionsDialog').close();
$('actionsList').onclick=e=>{const a=e.target.closest('[data-action]')?.dataset.action,id=actionId;if(!a||!records[id])return;$('actionsDialog').close();if(a==='open')go(dayKey(records[id].data)?'day:'+dayKey(records[id].data):id);if(a==='csv')exportCsv(records[id].data);if(a==='backup')downloadBackup([id]);if(a==='delete')trash([id]);if(a==='restore')trash([id],true);if(a==='purge')purgeInvoices([id]);if(a==='resolve')resolveConflict(id);if(a==='reset')resetInvoice(id);if(a==='reopen'&&!records[id].conflict){update(id,i=>i.completedAt=null);refreshView();toast('Invoice reopened')}};

function itemCounts(it){
 if(it.measured){let p=Math.max(0,it.qty-it.received-it.missing-it.damaged);return {total:1,received:p<1e-7&&it.received>=it.qty-1e-7?1:0,missing:p<1e-7&&it.missing>0?1:0,damaged:p<1e-7&&it.damaged>0?1:0,pending:p>1e-7?1:0,verified:p<1e-7?1:0}}
 const c={total:it.units.length,received:0,missing:0,damaged:0,pending:0,verified:0};for(const s of it.units){c[s]++;if(s!=='pending')c.verified++}return c
}
function counts(i){return i.items.map(itemCounts).reduce((a,c)=>{for(const k of Object.keys(a))a[k]+=c[k];return a},{total:0,received:0,missing:0,damaged:0,pending:0,verified:0})}
function percent(c){return c.total?Math.round(c.verified/c.total*100):0}
function badge(i){return i.completedAt?'<span class="badge done">Completed</span>':'<span class="badge">In progress</span>'}
function status(){const dirty=Object.values(records).filter(x=>x.dirty).length, conflict=Object.values(records).filter(x=>x.conflict).length;const label=storageError?'Storage error':!session?'Local mode':conflict?conflict+' conflict(s)':syncing?'Syncing…':dirty?'Pending sync ('+dirty+')':onlineError?'Cloud unavailable':'Cloud synced';$('syncBadge').textContent=label;$('syncBadge').classList.toggle('warn',storageError||!!onlineError||dirty>0||conflict>0);$('saveLabel').textContent=storageError?'Not saved to device':!session?'Saved on device':dirty?'Saved on device · sync pending':onlineError?'Saved on device':'All changes saved';configureSettings()}
function update(id,fn){if(purging)return;const r=records[id];if(!r)return;fn(r.data);r.dirty=!!session;r.changedAt=new Date().toISOString();persist();schedule();status()}
function route(){const hash=decodeURIComponent(location.hash.slice(1));active=hash.startsWith('day:')&&dailyGroups().has(hash)?hash:records[hash]&&!records[hash].data.deletedAt?hash:null;$('bottomNav').hidden=!!active;$('home').hidden=!!active;$('detail').hidden=!active;if(active){$('itemSearch').value='';$('itemFilter').value='all';renderDetail()}else renderHome();window.scrollTo(0,0)}
function go(id){if(location.hash==='#'+id)route();else location.hash=id}
function renderHome(){
 const allLive=Object.values(records).map(r=>r.data).filter(i=>!i.deletedAt), trashed=Object.values(records).map(r=>r.data).filter(i=>i.deletedAt), daily=view==='receiving', all=daily?[...dailyGroups()].map(([id,members])=>dailyInvoice(id,members)):view==='trash'?trashed:allLive;
 $('homeTitle').textContent=view==='trash'?'Trash':view==='history'?'Invoice history':'Receiving';
 $('homeEyebrow').textContent=view==='trash'?'DATA MANAGEMENT':'STOCK RECEIVE';
 $('uploadBtn').hidden=view==='trash';document.querySelector('.stats').hidden=view==='trash';$('trashHint').hidden=view!=='trash';
 for(const b of document.querySelectorAll('[data-view]')){if(b.dataset.view===view)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current')}
 const statsData=daily?all:allLive;$('statAll').textContent=statsData.length;$('statOpen').textContent=statsData.filter(x=>!x.completedAt).length;$('statDone').textContent=statsData.filter(x=>x.completedAt).length;document.querySelector('[data-status=all] span').textContent=daily?'All days':'All invoices';$('selectMode').hidden=daily;if(daily){choosing=false;selected.clear()}
 const q=$('invoiceSearch').value.toLowerCase().trim(), status=$('statusFilter').value,sort=$('sortInvoices').value;
 for(const b of document.querySelectorAll('[data-status]'))b.setAttribute('aria-pressed',String(b.dataset.status===status));
 const shown=all.filter(i=>(view==='trash'||status==='all'||(status==='done')===!!i.completedAt)&&(!q||[i.id,i.supplier,i.date,...(i.members||[]).map(x=>x.id),...i.items.map(x=>x.name+' '+x.hsn+' '+x.uom)].join(' ').toLowerCase().includes(q))).sort((a,b)=>sort==='high'?(b.total||0)-(a.total||0):sort==='low'?(a.total||0)-(b.total||0):sort==='old'?String(a.createdAt).localeCompare(String(b.createdAt)):String(b.createdAt).localeCompare(String(a.createdAt)));
 displayed=shown.map(i=>i.id);$('resultCount').textContent=shown.length+(daily?' receiving day':' invoice')+(shown.length!==1?'s':'');$('selectMode').textContent=choosing?'Done':'Select';
 $('invoiceList').innerHTML=shown.length?shown.map(i=>{const c=counts(i);if(daily){const ids=i.members.map(x=>x.id).join(' · ');return '<article class="invoice-card"><div class="invoice-top"><div class="doc-icon" aria-hidden="true">▤</div><div class="invoice-info"><div class="invoice-number">'+esc(i.date||'Date not detected')+'</div><div class="invoice-meta">'+i.members.length+' invoice(s) · '+i.items.length+' product lines</div></div>'+badge(i)+'</div><div class="invoice-meta">'+esc(ids)+'</div><div class="invoice-value"><strong>'+money(i.total)+'</strong></div><div class="progress"><span style="width:'+percent(c)+'%"></span></div><div class="progress-line"><span>'+c.verified+' of '+c.total+' checks</span><strong>'+percent(c)+'%</strong></div><button class="primary invoice-action" data-open="'+esc(i.id)+'">'+(i.completedAt?'View daily report':c.verified?'Resume daily checklist':'Start daily checklist')+' →</button></article>'}return '<article class="invoice-card"><div class="invoice-top">'+(choosing?'<input class="invoice-check" type="checkbox" aria-label="Select '+esc(i.id)+'" data-select="'+esc(i.id)+'"'+(selected.has(i.id)?' checked':'')+'>':'<div class="doc-icon" aria-hidden="true">▤</div>')+'<div class="invoice-info"><div class="invoice-number">'+esc(i.id)+'</div><div class="invoice-meta">'+esc(i.date||'Date not detected')+' · '+i.items.length+' products</div></div><button class="more-button" data-actions="'+esc(i.id)+'" aria-label="Controls for '+esc(i.id)+'">⋮</button></div><div class="invoice-value"><strong>'+money(i.total)+'</strong>'+(i.deletedAt?'<span class="badge issue">Deleted</span>':badge(i))+'</div><div class="progress"><span style="width:'+percent(c)+'%"></span></div><div class="progress-line"><span>'+c.verified+' of '+c.total+' checks</span><strong>'+percent(c)+'%</strong></div><div class="card-actions">'+(i.deletedAt?'<button class="secondary" data-restore="'+esc(i.id)+'">Restore invoice</button><button class="delete-button" data-purge="'+esc(i.id)+'" aria-label="Permanently delete '+esc(i.id)+'">Delete forever</button>':'<button class="primary invoice-action" data-open="'+esc(dayKey(i)?'day:'+dayKey(i):i.id)+'">'+(i.completedAt?'View daily report':'Open daily checklist')+' →</button><button class="delete-button" data-delete="'+esc(i.id)+'" aria-label="Delete '+esc(i.id)+'">Delete</button>')+'</div></article>'}).join(''):'<div class="empty"><strong>'+ (all.length?'No matching invoices':view==='trash'?'Trash is empty':'No invoices yet')+'</strong>'+ (all.length?'Try a different search or filter.':view==='trash'?'Deleted invoices will appear here.':'Upload a PDF to start receiving.')+'</div>';
 updateBulk();
}
function updateBulk(){for(const id of selected)if(!displayed.includes(id))selected.delete(id);$('bulkBar').hidden=!choosing;$('selectedCount').textContent=selected.size+' selected';$('selectAll').textContent=displayed.length&&displayed.every(id=>selected.has(id))?'Clear selection':'Select all shown';$('bulkDelete').textContent=view==='trash'?'Restore':'Delete';$('bulkDelete').classList.toggle('danger-text',view!=='trash');$('bulkDelete').disabled=!selected.size;$('bulkExport').disabled=!selected.size;$('bulkPurge').hidden=view!=='trash';$('bulkPurge').disabled=!selected.size||purging}
$('selectMode').onclick=()=>{choosing=!choosing;selected.clear();renderHome()};
$('selectAll').onclick=()=>{if(displayed.every(id=>selected.has(id)))selected.clear();else displayed.forEach(id=>selected.add(id));renderHome()};
$('bulkExport').onclick=()=>downloadBackup([...selected]);$('bulkDelete').onclick=()=>trash([...selected],view==='trash');$('bulkPurge').onclick=()=>purgeInvoices([...selected]);
$('sortInvoices').onchange=renderHome;$('backupAll').onclick=()=>downloadBackup(Object.keys(records));
$('bottomNav').onclick=e=>{const b=e.target.closest('[data-view]');if(b)switchView(b.dataset.view);else if(e.target.closest('#navSettings'))$('settingsBtn').click()};
function renderHead(){
 const i=inv();if(!i)return;const c=counts(i),group=groupMode(),conflict=activeConflict(i);$('detailHead').innerHTML='<div class="detail-title"><div><p class="eyebrow">'+esc(i.supplier)+(group?' DAILY RECEIVING':' INVOICE')+'</p><h1>'+esc(group?i.date:i.id)+'</h1><p>'+(group?i.members.length+' invoices':esc(i.date||'Date not detected'))+' · '+money(i.total)+' · '+i.items.length+' product lines</p>'+(group?'<p class="small">'+esc(i.members.map(x=>x.id).join(' · '))+'</p>':'')+'</div>'+badge(i)+'</div>'+
 (conflict?'<div class="sync-conflict"><strong>Cloud conflict: a different version exists.</strong><p>Your local edits are preserved. Export them before replacing with the cloud version.</p><button id="resolveConflict" class="secondary">'+(group?'Manage conflicts in History':'Load cloud version')+'</button></div>':'')+
 '<div class="summary-card"><div class="summary-top"><strong>'+c.verified+' of '+c.total+' checked</strong><strong>'+percent(c)+'%</strong></div><div class="progress"><span style="width:'+percent(c)+'%"></span></div><div class="summary-counts"><div><strong>'+c.received+'</strong><small>Received</small></div><div><strong>'+c.pending+'</strong><small>Pending</small></div><div><strong>'+c.missing+'</strong><small>Missing</small></div><div><strong>'+c.damaged+'</strong><small>Damaged</small></div></div></div>'+
 '<div class="report-actions"><button class="secondary" id="exportCsv">CSV</button><button class="secondary" id="printReport">Print / PDF</button><button class="secondary" id="detailActions">'+(group?'Invoice history':'⋮ Controls')+'</button>'+(i.completedAt?'<button class="secondary" id="reopen">'+(group?'Reopen day':'Reopen invoice')+'</button>':'')+'</div><p class="print-only">Status: '+(i.completedAt?'Completed '+esc(i.completedAt):'In progress')+'</p><br>';
 $('footerRemaining').textContent=i.completedAt?'Receiving complete':c.pending+' remaining';$('finishBtn').textContent=i.completedAt?'Completed':'Complete receiving';$('finishBtn').disabled=!!i.completedAt||c.pending>0||conflict;
}
function renderItems(){
 const i=inv();if(!i)return;const q=$('itemSearch').value.toLowerCase().trim(),f=$('itemFilter').value;
 const itemHtml=i.items.filter(it=>{const c=itemCounts(it);return (!q||(it.name+' '+it.hsn+' '+it.uom+' '+(it.invoiceId||'')).toLowerCase().includes(q))&&(f==='all'||(f==='pending'&&c.pending)||(f==='issues'&&(it.measured?(it.missing+it.damaged>0):c.missing+c.damaged>0))||(f==='received'&&c.received===c.total))}).map(it=>{
 const c=itemCounts(it);const locked=!!records[it.invoiceId||i.id]?.data.completedAt||!!records[it.invoiceId||i.id]?.conflict;const disabled=locked?' disabled':'';
 let rows=it.measured?'<div class="measured">'+['received','missing','damaged'].map(s=>'<label>'+s[0].toUpperCase()+s.slice(1)+' ('+esc(it.uom)+')<input type="number" inputmode="decimal" min="0" max="'+it.qty+'" step="any" data-measured="'+s+'" data-key="'+esc(it.key)+'" value="'+it[s]+'"'+disabled+'></label>').join('')+'</div><p class="muted" style="margin-top:8px">Pending: '+Math.max(0,it.qty-it.received-it.missing-it.damaged).toFixed(3).replace(/\.?0+$/,'')+' '+esc(it.uom)+'</p>':
 '<div class="unit-list">'+it.units.map((s,j)=>'<div class="unit-row '+s+'"><label class="unit-toggle"><input type="checkbox" data-check="'+j+'" data-key="'+esc(it.key)+'"'+(s==='received'?' checked':'')+disabled+'>'+esc(/^pack$/i.test(it.uom)?'Pack':'Unit')+' '+(j+1)+'</label><select aria-label="Status for '+esc(it.name)+' unit '+(j+1)+'" data-unit="'+j+'" data-key="'+esc(it.key)+'"'+disabled+'>'+['pending','received','missing','damaged'].map(v=>'<option value="'+v+'"'+(s===v?' selected':'')+'>'+v[0].toUpperCase()+v.slice(1)+'</option>').join('')+'</select></div>').join('')+'</div>';
 return '<article class="item-card"><div class="item-head"><div><h3>'+esc(it.name)+'</h3><div class="item-meta"><span class="qty-label">Qty '+it.qty+' '+esc(it.uom)+'</span><span>'+money(it.unitPrice)+' / '+esc(it.uom)+'</span></div><p class="hsn-label">HSN '+esc(it.hsn)+(it.invoiceId?' · '+esc(it.invoiceId):'')+'</p></div><span class="badge '+(c.verified===c.total?(c.missing+c.damaged?'issue':'done'):'')+'">'+c.verified+' / '+c.total+'</span></div>'+(!locked&&c.pending?'<button class="mark-product" data-mark-product="'+esc(it.key)+'">Receive all pending</button>':'')+rows+'<label class="note-label">Remarks (optional)<input data-note="'+esc(it.key)+'" placeholder="Shortage, damage or quality issue…" value="'+esc(it.notes)+'"'+disabled+'></label></article>'
 }).join('');
 $('itemList').innerHTML=itemHtml||'<div class="empty"><strong>No matching products</strong>Try a different search or filter.</div>';
}
function renderDetail(){renderHead();renderItems();status()}
function refreshView(){if(active&&inv()&&!inv().deletedAt){renderHead();if(!$('itemList').contains(document.activeElement))renderItems()}else if(active){go('home')}else renderHome();status()}
document.querySelector('.stats').addEventListener('click',e=>{const b=e.target.closest('[data-status]');if(b){$('statusFilter').value=b.dataset.status;renderHome()}});
$('invoiceSearch').addEventListener('input',renderHome);$('statusFilter').addEventListener('change',renderHome);$('itemSearch').addEventListener('input',renderItems);$('itemFilter').addEventListener('change',renderItems);
$('invoiceList').addEventListener('click',e=>{const b=e.target.closest('[data-open]');if(b)go(b.dataset.open);const a=e.target.closest('[data-actions]'),d=e.target.closest('[data-delete]'),r=e.target.closest('[data-restore]');if(a)openActions(a.dataset.actions);if(d)trash([d.dataset.delete]);if(r)trash([r.dataset.restore],true);const p=e.target.closest('[data-purge]');if(p)purgeInvoices([p.dataset.purge])});
$('invoiceList').addEventListener('change',e=>{const id=e.target.dataset.select;if(id){if(e.target.checked)selected.add(id);else selected.delete(id);updateBulk()}});
$('backBtn').onclick=()=>go('home');
$('itemList').addEventListener('click',e=>{const b=e.target.closest('[data-mark-product]');if(!b)return;const target=realItem(b.dataset.markProduct);if(!target)return;const {id,it}=target;update(id,()=>{if(it.measured)it.received=Math.max(0,it.qty-it.missing-it.damaged);else it.units=it.units.map(s=>s==='pending'?'received':s)});renderDetail();toast('Pending units marked received')});
$('itemList').addEventListener('change',e=>{const el=e.target,target=realItem(el.dataset.key);if(!target)return;const {id,it}=target;
 if(el.dataset.check!==undefined||el.dataset.unit!==undefined){const index=Number(el.dataset.check??el.dataset.unit);update(id,()=>{it.units[index]=el.dataset.check!==undefined?(el.checked?'received':'pending'):el.value});renderHead();renderItems()}
 else if(el.dataset.measured){const prop=el.dataset.measured,v=Number(el.value),other=['received','missing','damaged'].filter(p=>p!==prop).reduce((s,p)=>s+it[p],0);if(!Number.isFinite(v)||v<0||v+other>it.qty+1e-7){el.value=it[prop];toast('Total received, missing and damaged cannot exceed '+it.qty+' '+it.uom);return}update(id,()=>it[prop]=v);renderHead();renderItems()}
});
$('itemList').addEventListener('input',e=>{const target=realItem(e.target.dataset.note);if(target)update(target.id,()=>target.it.notes=e.target.value)});
$('finishBtn').onclick=()=>{const i=inv();if(!i||counts(i).pending||i.completedAt||activeConflict(i))return;const time=new Date().toISOString();for(const member of activeMembers(i))if(!member.completedAt)update(member.id,x=>x.completedAt=time);renderDetail();toast('Receiving completed')};
$('detailHead').addEventListener('click',e=>{const id=e.target.id;if(id==='reopen'){for(const member of activeMembers())if(!records[member.id].conflict)update(member.id,x=>x.completedAt=null);renderDetail();toast('Receiving reopened')}if(id==='exportCsv')exportCsv(inv());if(id==='printReport')window.print();if(id==='resolveConflict'){if(groupMode())switchView('history');else resolveConflict()}if(id==='detailActions'){if(groupMode())switchView('history');else openActions(active)}});
function exportCsv(i){
 const cells=[['Invoice','Invoice date','Product','HSN','Invoiced qty','UoM','Unit','Status','Quantity','Remarks','Completed at']];
 for(const source of (i.members||[i]))for(const it of source.items) if(it.measured){for(const s of ['received','missing','damaged','pending']){const v=s==='pending'?Math.max(0,it.qty-it.received-it.missing-it.damaged):it[s];if(v)cells.push([source.id,source.date,it.name,it.hsn,it.qty,it.uom,'',s,v,it.notes,source.completedAt||''])}}else it.units.forEach((s,j)=>cells.push([source.id,source.date,it.name,it.hsn,it.qty,it.uom,j+1,s,1,it.notes,source.completedAt||'']));
 const quote=v=>{let t=String(v??'');if(/^[=+\-@\t\r]/.test(t))t="'"+t;return '"'+t.replaceAll('"','""')+'"'};
 const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['\ufeff'+cells.map(r=>r.map(quote).join(',')).join('\r\n')],{type:'text/csv;charset=utf-8'}));a.download=i.id.replace('day:','daily-')+'-receiving.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000)
}
for(const id of ['uploadBtn','chooseBtn'])$(id).onclick=()=>$('fileInput').click();
$('fileInput').onchange=()=>{const files=[...$('fileInput').files];$('fileInput').value='';importFiles(files)};
const zone=$('dropZone');zone.addEventListener('dragover',e=>{e.preventDefault();zone.classList.add('drag')});zone.addEventListener('dragleave',()=>zone.classList.remove('drag'));zone.addEventListener('drop',e=>{e.preventDefault();zone.classList.remove('drag');importFiles([...e.dataTransfer.files])});
async function importFiles(files){
 if(importing||purging||!files.length)return;importing=true;for(const id of ['uploadBtn','chooseBtn'])$(id).disabled=true;
 const startScope=scope;let imported=[],messages=[],seen=new Set(Object.keys(records));$('importStatus').innerHTML='<p class="notice">Reading '+files.length+' PDF(s)…</p>';
 try{if(session)await syncCloud();seen=new Set(Object.keys(records));
 for(const f of files){
  try{if(!/\.pdf$/i.test(f.name)&&f.type!=='application/pdf')throw Error('Only PDF files are supported.');if(f.size>40*1024*1024)throw Error('PDF exceeds 40 MB.');const parsed=await parsePDF(f);for(const i of parsed){if(seen.has(i.id)){messages.push(records[i.id]?.data.deletedAt?'Invoice already in Trash; restore it: '+i.id:'Skipped duplicate: '+i.id);continue}seen.add(i.id);imported.push(i)}}catch(e){messages.push(f.name+': '+e.message)}
 }
 if(scope!==startScope)throw Error('Account changed during import; try again.');
 pendingReview=imported;
 $('importStatus').innerHTML=messages.length?'<div class="notice warn">'+messages.map(esc).join('<br>')+'</div>':'';
 if(imported.length){$('reviewContent').innerHTML=imported.map(i=>'<div class="review-invoice"><strong>'+esc(i.id)+'</strong><p class="small">'+esc(i.date)+' · '+esc(i.source)+'</p>'+i.items.map(it=>'<div class="review-item"><span>'+esc(it.name)+'</span><strong>'+it.qty+' '+esc(it.uom)+'</strong></div>').join('')+'</div>').join('');$('confirmImport').textContent='Import '+imported.length+' invoice'+(imported.length>1?'s':'');$('reviewDialog').showModal()}else toast('No new invoices to import.');
 }catch(e){$('importStatus').innerHTML='<p class="notice error">'+esc(e.message)+'</p>'}finally{importing=false;for(const id of ['uploadBtn','chooseBtn'])$(id).disabled=false}
}
$('cancelImport').onclick=()=>{pendingReview=[];$('reviewDialog').close()};
$('confirmImport').onclick=()=>{let n=0;for(const i of pendingReview){if(records[i.id])continue;records[i.id]={data:i,rev:null,dirty:!!session,changedAt:new Date().toISOString()};n++}pendingReview=[];$('reviewDialog').close();persist();renderHome();schedule();status();toast(n+' invoice(s) added')};
$('reviewDialog').addEventListener('close',()=>pendingReview=[]);
function configureSettings(){const connected=!!session;$('cloudState').textContent=connected?'Signed in as '+(session.user?.email||'stock receiving user')+(onlineError?' · '+onlineError:''):'Local mode stores records in this browser only.';for(const id of ['syncBtn','signOutBtn','migrateBtn'])$(id).hidden=!connected;for(const id of ['cloudUrl','cloudKey','cloudEmail','cloudPassword','connectBtn','signupBtn'])$(id).disabled=connected}
$('settingsBtn').onclick=()=>{$('cloudUrl').value=config?.url||'';$('cloudKey').value=config?.key||'';$('cloudEmail').value=session?.user?.email||'';$('cloudPassword').value='';$('cloudError').textContent='';configureSettings();$('settings').showModal()};
$('closeSettings').onclick=()=>$('settings').close();
function validKey(k){if(k.startsWith('sb_publishable_'))return true;try{const p=k.split('.')[1].replace(/-/g,'+').replace(/_/g,'/');return JSON.parse(atob(p)).role==='anon'}catch{return false}}
function saveConfig(){try{localStorage.setItem(CONFIG,JSON.stringify({...config,session}));return true}catch{toast('Could not persist cloud sign-in on this device.');return false}}
async function req(path,opts={},auth=true){const headers={'apikey':config.key,'Content-Type':'application/json',...opts.headers};if(auth){await ensureToken();headers.Authorization='Bearer '+session.access_token}const res=await fetch(config.url+path,{...opts,headers,signal:AbortSignal.timeout(12000)});if(!res.ok){let m;try{const j=await res.json();m=j.msg||j.message||j.error_description||j.error}catch{}throw Error(m||'Server error '+res.status)}const t=await res.text();return t?JSON.parse(t):null}
let refreshing=null;
async function ensureToken(){if(!session)throw Error('Not signed in');if((session.expires_at||0)>Math.floor(Date.now()/1000)+60)return;if(!refreshing){refreshing=(async()=>{const s=await req('/auth/v1/token?grant_type=refresh_token',{method:'POST',body:JSON.stringify({refresh_token:session.refresh_token})},false);session={...s,expires_at:s.expires_at||Math.floor(Date.now()/1000)+s.expires_in};saveConfig()})().finally(()=>refreshing=null)}await refreshing}
$('connectBtn').onclick=async()=>{const b=$('connectBtn');b.disabled=true;$('cloudError').textContent='';try{const url=new URL($('cloudUrl').value.trim());if(url.protocol!=='https:'||url.pathname!=='/'||url.search||url.hash||!url.hostname.endsWith('.supabase.co'))throw Error('Use your HTTPS Supabase project URL (…supabase.co).');const key=$('cloudKey').value.trim();if(!validKey(key))throw Error('Use a Supabase publishable or legacy anon key, not a secret key.');config={url:url.origin,key};const s=await req('/auth/v1/token?grant_type=password',{method:'POST',body:JSON.stringify({email:$('cloudEmail').value.trim(),password:$('cloudPassword').value})},false);session={...s,expires_at:s.expires_at||Math.floor(Date.now()/1000)+s.expires_in};saveConfig();scope='stockreceive.v1.'+config.url+'.'+session.user.id;records=read(scope,{});selected.clear();choosing=false;$('cloudPassword').value='';go('home');await syncCloud();configureSettings();toast('Signed in. '+(onlineError?'Cloud setup needs attention.':'Cloud ready.'))}catch(e){$('cloudError').textContent=e.message}finally{b.disabled=!!session;status()}};
$('signupBtn').onclick=async()=>{
 const b=$('signupBtn');b.disabled=true;$('cloudError').textContent='';
 try{
  const url=new URL($('cloudUrl').value.trim()),key=$('cloudKey').value.trim(),email=$('cloudEmail').value.trim(),password=$('cloudPassword').value;
  if(url.protocol!=='https:'||url.pathname!=='/'||url.search||url.hash||!url.hostname.endsWith('.supabase.co')||!validKey(key))throw Error('Valid Supabase URL and publishable key required.');
  if(!email||!email.includes('@')||password.length<8)throw Error('Enter your email and a password of at least 8 characters.');
  config={url:url.origin,key};
  await req('/auth/v1/signup?redirect_to='+encodeURIComponent(location.origin+location.pathname),{method:'POST',body:JSON.stringify({email,password})},false);
  $('cloudPassword').value='';$('cloudError').textContent='Check your email to confirm your account (if required), then return and sign in.';toast('Account request submitted');
 }catch(e){$('cloudError').textContent=e.message}finally{b.disabled=!!session}
};
$('syncBtn').onclick=()=>syncCloud();
$('migrateBtn').onclick=async()=>{const local=Object.values(read(LOCAL,{}));if(!local.length){toast('No local invoices to copy.');return}if(!confirm('Copy local receiving records into this signed-in account? Existing invoice numbers are skipped.'))return;await syncCloud();let n=0;for(const r of local){if(records[r.data.id])continue;records[r.data.id]={data:structuredClone(r.data),rev:null,dirty:true,changedAt:new Date().toISOString()};n++}persist();refreshView();schedule();toast(n+' local invoice(s) copied')};
$('signOutBtn').onclick=async()=>{if(syncing||purging){toast('Wait until sync finishes before signing out.');return}if(Object.values(records).some(r=>r.dirty)&&!confirm('Some changes are not synced. They remain in this account’s device cache. Sign out?'))return;clearTimeout(timer);clearTimeout(retryTimer);try{await req('/auth/v1/logout',{method:'POST'})}catch{}session=null;saveConfig();scope=LOCAL;records=read(scope,{});selected.clear();choosing=false;onlineError='';go('home');status();toast('Signed out')};
function schedule(){if(!session)return;clearTimeout(timer);timer=setTimeout(syncCloud,400)}
async function getRemote(){let rows=[],offset=0;while(true){let batch=await req('/rest/v1/stock_invoices?select=invoice_no,payload,revision&order=invoice_no.asc&limit=500&offset='+offset);rows.push(...batch);if(batch.length<500)return rows;offset+=batch.length}}
function accept(row){records[row.invoice_no]={data:row.payload,rev:row.revision,dirty:false,changedAt:new Date().toISOString()}}
function flagConflict(r,row){r.conflict=true;r.remote=row||null;persist()}
async function syncCloud(){
 if(!session||!navigator.onLine||purging)return;if(syncing){syncAgain=true;return}syncing=true;onlineError='';status();let scopeAtStart=scope;
 try{const rows=await getRemote();if(scope!==scopeAtStart)return;const remote=new Map(rows.map(r=>[r.invoice_no,r]));for(const row of rows){const local=records[row.invoice_no];if(!local||!local.dirty)accept(row);else if(local.rev!==row.revision||local.data.createdAt!==row.payload.createdAt)flagConflict(local,row)}
 for(const [id,r] of Object.entries(records)){if(r.rev!=null&&!remote.has(id)){if(r.dirty)flagConflict(r,null);else delete records[id]}}
 for(const [id,r] of Object.entries(records)){
  if(!r.dirty||r.conflict)continue;
  const data=structuredClone(r.data), version=r.changedAt;
  let result;
  if(r.rev==null){
   if(remote.has(id)){flagConflict(r,remote.get(id));continue}
   result=await req('/rest/v1/stock_invoices?on_conflict=owner_id,invoice_no',{method:'POST',headers:{Prefer:'resolution=ignore-duplicates,return=representation'},body:JSON.stringify({owner_id:session.user.id,invoice_no:id,payload:data,revision:1})});
   if(!result.length){const rows=await req('/rest/v1/stock_invoices?invoice_no=eq.'+encodeURIComponent(id)+'&select=invoice_no,payload,revision');flagConflict(r,rows[0]);continue}
  }else{
   result=await req('/rest/v1/stock_invoices?invoice_no=eq.'+encodeURIComponent(id)+'&revision=eq.'+r.rev+'&payload->>createdAt=eq.'+encodeURIComponent(data.createdAt),{method:'PATCH',headers:{Prefer:'return=representation'},body:JSON.stringify({payload:data,revision:r.rev+1})});
   if(!result.length){const rows=await req('/rest/v1/stock_invoices?invoice_no=eq.'+encodeURIComponent(id)+'&select=invoice_no,payload,revision');flagConflict(r,rows[0]);continue}
  }
  if(scope!==scopeAtStart)return;r.rev=result[0].revision;if(r.changedAt===version&&JSON.stringify(r.data)===JSON.stringify(data))r.dirty=false;else syncAgain=true;persist();
 }
 persist();clearTimeout(retryTimer);
 }catch(e){onlineError=e.message;clearTimeout(retryTimer);retryTimer=setTimeout(syncCloud,15000)}
 finally{syncing=false;refreshView();if(syncAgain){syncAgain=false;schedule()}}
}
async function resolveConflict(id=active){const r=records[id];if(!r?.conflict||!session)return;if(!confirm('Discard local changes to this invoice and load the latest cloud version? Export local CSV first if needed.'))return;try{const rows=await req('/rest/v1/stock_invoices?invoice_no=eq.'+encodeURIComponent(id)+'&select=invoice_no,payload,revision');if(rows.length)accept(rows[0]);else {delete records[id];if(active===id)go('home')}persist();refreshView();schedule()}catch(e){toast(e.message)}}
window.addEventListener('hashchange',route);window.addEventListener('online',()=>{status();syncCloud()});window.addEventListener('offline',()=>{onlineError='Offline';status()});window.addEventListener('storage',e=>{if(e.key===scope&&!syncing&&!purging){records=read(scope,{});refreshView()}});window.addEventListener('focus',()=>{if(session)syncCloud()});setInterval(()=>{if(session&&!document.hidden)syncCloud()},60000);
$('statusFilter').value='open';route();status();if(session)syncCloud();
