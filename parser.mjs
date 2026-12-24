import * as pdfjs from './pdf.min.mjs';
pdfjs.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.min.mjs', import.meta.url).href;
const clean = s => (s || '').replace(/\s+/g,' ').trim();
const num = s => Number(String(s).replace(/,/g,''));
const money = s => /^\d[\d,]*(?:\.\d+)?$/.test(s);
export async function parsePDF(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjs.getDocument({data:bytes, wasmUrl:new URL('./',import.meta.url).href, isEvalSupported:false}).promise;
  try {
    const invoices = new Map(), pageSignatures = new Map(), sections = new Map();
    let current = null;
    for(let n=1;n<=doc.numPages;n++){
      const page=await doc.getPage(n);
      const width=page.view[2]-page.view[0], scale=612/width;
      const {items}=await page.getTextContent();
      const words=items.filter(a=>a.str?.trim()).map(a=>({s:clean(a.str),x:a.transform[4]*scale,y:a.transform[5]*scale}));
      if(!words.length) throw Error('Page '+n+' is scanned or has no readable text. Use a digital Hyperpure invoice.');
      const text=words.map(a=>a.s).join(' ');
      const ids=[...new Set(text.match(/\bZ(?:H|B)[A-Z0-9]+-\d{5,}\b/gi)||[])].map(s=>s.toUpperCase());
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
      const header=words.find(w=>/Description of Goods/i.test(w.s)) ||
        words.find(w=>w.x>=60&&w.x<213&&/^Description$/i.test(w.s)&&words.some(v=>Math.abs(v.y-w.y)<4&&/Goods/i.test(v.s)));
      const below=header?words.filter(w=>w.y<header.y-10):words;
      const stop=below.filter(w=>w.x<535&&/^(Other Charges|Total|Amount Chargeable(?:.*)?|Invoice Declaration|Registered Office|Digitally signed(?:.*)?|Terms and Conditions)$/i.test(w.s)).sort((a,b)=>b.y-a.y)[0];
      // Totals and declarations can continue onto a page without a product header.
      const totalLabel=below.find(w=>w.x>=60&&w.x<150&&w.s==='Total');
      if(totalLabel){
        const total=words.find(w=>w.x>535&&Math.abs(w.y-totalLabel.y)<3&&money(w.s));
        if(total) current.total=num(total.s);
      }
      const previousSection=sections.get(current.id)||'products';
      const footer=!!stop||/invoice declaration|amount chargeable|digitally signed|registered office|terms and conditions|authorised signatory/i.test(text);
      // A preceding Other Charges/Total ends the product section. Do not turn
      // subsequent charge rows into products even when they have HSN and quantity.
      if(!header&&previousSection==='closed'){
        if(!current.items.length) throw Error('No product rows found before page '+n+'.');
        continue;
      }
      let body=below.filter(w=>!stop||w.y>stop.y+2);
      const hsnWords=body.filter(w=>w.x>=213&&w.x<259&&/^\d{4,8}$/.test(w.s));
      const possible=body.filter(w=>w.x>=36&&w.x<60&&/^\d+$/.test(w.s));
      const anchors=(header?possible:possible.filter(a=>hsnWords.some(h=>Math.abs(h.y-a.y)<5))).sort((a,b)=>b.y-a.y);
      if(hsnWords.length!==anchors.length) throw Error('Product row count mismatch on page '+n+'. Review the PDF format.');
      if(!anchors.length){
        if(current.items.length&&footer){sections.set(current.id,'closed');continue;}
        if(current.items.length&&header&&previousSection==='closed') continue;
        throw Error('No readable product rows on page '+n+'. Please check the PDF or send it for format support.');
      }
      // Continuation pages sometimes omit the header. Use the first aligned
      // serial/HSN row to locate the top, preserving wrapped descriptions.
      const upperBound=header?header.y-10:anchors[0].y+24;
      body=body.filter(w=>w.y<=upperBound);
      if(!header&&!current.items.length) throw Error('Product table not found for the first page of invoice '+current.id+'.');
      if(stop) sections.set(current.id,'closed'); else sections.set(current.id,'products');
      const signature=body.map(w=>w.s).join('|');
      const seenPages=pageSignatures.get(current.id)||new Set();
      if(seenPages.has(signature)) continue;
      seenPages.add(signature);pageSignatures.set(current.id,seenPages);
      function band(anchor,i){
        const upper=i===0?upperBound:(anchors[i-1].y+anchor.y)/2;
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
    }
    for(const inv of invoices.values()) if(!inv.items.length) throw Error('No products in '+inv.id);
    return [...invoices.values()];
  } finally { await doc.destroy(); }
}
