import * as pdfjs from './pdf.min.mjs';
pdfjs.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.min.mjs', import.meta.url).href;
const clean = s => (s || '').replace(/\s+/g,' ').trim();
const num = s => Number(String(s).replace(/,/g,''));
const money = s => /^\d[\d,]*(?:\.\d+)?$/.test(s);
export async function parsePDF(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({data:bytes, wasmUrl:new URL('./',import.meta.url).href, isEvalSupported:false}).promise;
  try {
    const invoices = new Map(), pageSignatures = new Map();
    let current = null;
    for(let n=1;n<=doc.numPages;n++){
      const page=await doc.getPage(n);
      const width=page.view[2]-page.view[0], scale=612/width;
      const {items}=await page.getTextContent();
      const words=items.filter(a=>a.str?.trim()).map(a=>({s:clean(a.str),x:a.transform[4]*scale,y:a.transform[5]*scale}));
      if(!words.length) throw Error('Page '+n+' is scanned or has no readable text. Use a digital Hyperpure invoice.');
      const text=words.map(a=>a.s).join(' ');
      const ids=[...new Set(text.match(/\bZH[A-Z0-9]+-\d{5,}\b/gi)||[])].map(s=>s.toUpperCase());
      if(ids.length>1) throw Error('Page '+n+' contains more than one invoice number; split the PDF first.');
      const id=ids[0];
      if(id){
        current=invoices.get(id);
        if(!current){
          const invoiceDate=text.match(/\b\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{4}\b/i)?.[0]||'';
          current={id,date:invoiceDate,supplier:'Hyperpure',total:null,items:[],source:file.name,createdAt:new Date().toISOString(),completedAt:null};
          invoices.set(id,current);
        }
      }
      if(!current) throw Error('Hyperpure invoice number not found on page '+n+'.');
      const header=words.find(w=>/Description of Goods/i.test(w.s));
      if(!header) throw Error('Product table not found on page '+n+'. Check the PDF format.');
      const below=words.filter(w=>w.y<header.y-10);
      const stop=below.filter(w=>/^(Other Charges|Total|Amount Chargeable|Invoice Declaration)$/i.test(w.s)).sort((a,b)=>b.y-a.y)[0];
      const body=below.filter(w=>!stop||w.y>stop.y+2);
      const anchors=body.filter(w=>w.x>=36&&w.x<60&&/^\d+$/.test(w.s)).sort((a,b)=>b.y-a.y);
      const hsnCount=body.filter(w=>w.x>=213&&w.x<259&&/^\d{4,8}$/.test(w.s)).length;
      if(hsnCount!==anchors.length) throw Error('Product row count mismatch on page '+n+'. Review the PDF format.');
      if(!anchors.length && !current.items.length) throw Error('No readable product rows on page '+n+'.');
      const signature=body.map(w=>w.s).join('|');
      const seenPages=pageSignatures.get(current.id)||new Set();
      if(seenPages.has(signature)) continue;
      seenPages.add(signature);pageSignatures.set(current.id,seenPages);
      function band(anchor,i){
        const upper=i===0?header.y-10:(anchors[i-1].y+anchor.y)/2;
        const lower=i===anchors.length-1?(stop?stop.y+1:-Infinity):(anchor.y+anchors[i+1].y)/2;
        return body.filter(w=>w.y<=upper&&w.y>lower);
      }
      for(let i=0;i<anchors.length;i++){
        const a=anchors[i], row=band(a,i);
        const col=(lo,hi)=>clean(row.filter(w=>w.x>=lo&&w.x<hi).sort((a,b)=>Math.abs(a.y-b.y)>2?b.y-a.y:a.x-b.x).map(w=>w.s).join(' '));
        const name=col(60,213), hsn=col(213,259), quantity=col(259,289), price=col(289,337), uom=col(337,380);
        const amount=col(535,612);
        if(!name||!/^\d{4,8}$/.test(hsn)||!money(quantity)||num(quantity)<=0||!uom||!money(price)) throw Error('Could not safely read row '+a.s+' on page '+n+'. No records imported from this PDF.');
        const qty=num(quantity), measured=/^(kg|kgs|kilograms?|g|grams?|l|ltr|litres?|liters?|ml|meter|m)$/i.test(uom)||!Number.isInteger(qty);
        if(!measured&&qty>5000) throw Error('Quantity too large to generate individual checks; review row '+a.s+'.');
        const unitPrice=num(price);
        const item={key:n+'-'+a.s,serial:a.s,name,hsn,qty,uom,unitPrice,amount:money(amount)?num(amount):null,measured,notes:'',units:measured?[]:Array(qty).fill('pending'),received:0,missing:0,damaged:0};
        current.items.push(item);
      }
      const totalLabel=below.find(w=>w.x>=60&&w.x<150&&w.s==='Total');
      if(totalLabel){
        const total=words.find(w=>w.x>535&&Math.abs(w.y-totalLabel.y)<3&&money(w.s));
        if(total) current.total=num(total.s);
      }
    }
    for(const inv of invoices.values()) if(!inv.items.length) throw Error('No products in '+inv.id);
    return [...invoices.values()];
  } finally { await doc.destroy(); }
}
