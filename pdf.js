"use strict";

async function pdfEngine(){
  const source=window.inlinePDF || {lib:"./vendor/pdf.min.js",worker:"./vendor/pdf.worker.min.js"};
  const engine=await import(source.lib);
  engine.GlobalWorkerOptions.workerSrc=source.worker;
  return engine;
}
const pdfKey=str=>str.toLowerCase().replace(/[^\p{L}\d]/gu,"");
function pdfLines(items,height) {
  const lines=[];
  for(const item of items.filter(i=>i.str?.trim()).sort((a,b)=>b.transform[5]-a.transform[5] || a.transform[4]-b.transform[4])){
    const x=item.transform[4],y=item.transform[5],size=item.height||12;
    let row=lines[lines.length-1];
    if(!row || Math.abs(row.y-y)>size*0.27) {
      row={x,y,size,text:"",right:x};
      lines.push(row);
    }
    if(row.text && x-row.right>size*0.15) row.text+=" ";
    row.text+=item.str;
    row.right=x+item.width;
  }
  return lines.filter(row=>{
    row.text=clean(row.text);
    return !((row.y<height*0.08 || row.y>height*0.94) && /^[—–\s\d-]+$/.test(row.text));
  });
}
async function raster(data) {
  const {width,height,bitmap}=data;
  if(!width || !height || width*height>25e6) return null;
  const canvas=document.createElement("canvas");
  canvas.width=width; canvas.height=height;
  const ctx=canvas.getContext("2d");
  if(bitmap) ctx.drawImage(bitmap,0,0);
  else if(data.data) {
    const pixels=ctx.createImageData(width,height);
    const raw=data.data;
    if(raw.length===width*height*4) pixels.data.set(raw);
    else if(raw.length===width*height*3) {
      for(let i=0,j=0;i<raw.length;i+=3,j+=4){
        pixels.data[j]=raw[i];pixels.data[j+1]=raw[i+1];pixels.data[j+2]=raw[i+2];pixels.data[j+3]=255;
      }
    } else return null;
    ctx.putImageData(pixels,0,0);
  } else return null;
  const blob=await new Promise(resolve=>canvas.toBlob(resolve,"image/jpeg",0.92));
  canvas.width=canvas.height=1;
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}
async function pdfArt(page,OPS,lines,warnings) {
  const ops=await page.getOperatorList();
  const stack=[];
  let matrix=new DOMMatrix();
  for(let i=0;i<ops.fnArray.length;i++){
    const op=ops.fnArray[i],args=ops.argsArray[i];
    if(op===OPS.save) stack.push(matrix);
    if(op===OPS.restore) matrix=stack.pop()||new DOMMatrix();
    if(op===OPS.transform) matrix=matrix.multiply(new DOMMatrix(args));
    if(op===OPS.constructPath && ops.fnArray[i+1]===OPS.clip && args[2]){
      const [x,y,x1,y1]=args[2];
      const w=Math.abs(matrix.a*(x1-x)), h=Math.abs(matrix.d*(y1-y));
      const center=matrix.f+matrix.d*(y+y1)/2;
      if(w>page.view[2]*0.3 && Math.abs(h/w-0.16)<0.002 && !lines.some(l=>Math.abs(l.y-center)<h/2)) {
        lines.push({y:center,rule:true});
      }
    }
    if(op!==OPS.paintImageXObject && op!==OPS.paintInlineImageXObject) continue;
    try {
      const image=op===OPS.paintInlineImageXObject ? args[0] :
        await new Promise(resolve=>(args[0].startsWith("g_")?page.commonObjs:page.objs).get(args[0],resolve));
      const data=image && await raster(image);
      if(data) lines.push({image:data,y:matrix.f+matrix.d/2});
      else warnings.add("Часть изображений PDF не удалось извлечь.");
    } catch {warnings.add("Часть изображений PDF не удалось извлечь.");}
  }
}
function stripTitle(lines,label) {
  const {number,name}=heading(label);
  const text=lines.filter(l=>l.text).slice(0,12);
  if(!text.length) return lines;
  let start=0;
  if(number!==null && /^(?:глава|chapter|гл\.?)?\s*№?\s*\d+(?:[.,]\d+)?\.?$/i.test(text[0].text) && heading(text[0].text).number===number) start=1;
  const targets=[pdfKey(label),pdfKey(name)].filter(Boolean);
  let accum="",skip=start;
  for(let i=start;i<text.length;i++){
    accum+=pdfKey(text[i].text);
    if(targets.includes(accum)) {skip=i+1;break;}
    if(!targets.some(t=>t.startsWith(accum))) break;
  }
  const omit=new Set(text.slice(0,skip));
  return lines.filter(l=>!omit.has(l));
}
async function pdfChapter(doc,engine,chapter,row,report,warnings,headers) {
  let buffer="",prev;
  const flush=()=>{chapter.text(buffer);buffer="";prev=null;};
  for(let p=row.start;p<row.end;p++){
    await report("Читаю PDF · страница "+p+" из "+doc.numPages,(p-1)/doc.numPages);
    const page=await doc.getPage(p);
    try {
      const height=page.view[3], width=page.view[2];
      let lines=pdfLines((await page.getTextContent()).items,height).filter(l=>
        !((l.y<height*0.07 || l.y>height*0.94) && headers.has(l.text)));
      await pdfArt(page,engine.OPS,lines,warnings);
      lines.sort((a,b)=>b.y-a.y);
      if(p===row.start) lines=stripTitle(lines,row.label);
      const text=lines.filter(l=>l.text);
      const left=Math.min(width*0.09,...text.map(l=>l.x));
      const right=Math.max(width*0.90,...text.map(l=>l.right));
      for(const line of lines){
        if(line.image){flush();await chapter.image(line.image);continue;}
        if(line.rule){flush();chapter.blocks.push(rule());continue;}
        const {size,x,y,text}=line;
        if(prev){
          const breakHere=x-left>size*0.66 || (prev.p===p && prev.y-y>size*1.8) ||
            /^[—–]\s|^[\[【]/.test(text) || (prev.right<right-size*1.35 && !/^[\p{Ll}]/u.test(text));
          if(breakHere) flush();
        }
        if(/[\p{L}][\u00ad-]$/u.test(buffer) && /^\p{Ll}/u.test(text)) buffer=buffer.slice(0,-1)+text;
        else buffer+=(buffer?" ":"")+text;
        prev={...line,p};
      }
    } finally {page.cleanup();}
  }
  flush();
}
async function openPdf(file,warnings,report) {
  const engine=await pdfEngine();
  if(!(await file.slice(0,1024).text()).includes("%PDF-")) problem("Это не PDF. Выберите другой файл.");
  const loading=engine.getDocument({data:await file.arrayBuffer(),isEvalSupported:false,disableFontFace:true,
    useSystemFonts:true, maxImageSize:25000000,verbosity:0});
  try {
    const doc=await loading.promise;
    const title=clean((await doc.getMetadata()).info.Title);
    const outline=await doc.getOutline();
    const rows=[];
    async function visit(nodes){
      for(const node of nodes||[]){
        if(node.items?.length){await visit(node.items);continue;}
        const dest=typeof node.dest==="string" ? await doc.getDestination(node.dest) : node.dest;
        if(!dest?.length) continue;
        const start=1+(typeof dest[0]==="number" ? dest[0] : await doc.getPageIndex(dest[0]));
        if(start>0 && start<=doc.numPages) rows.push({start,label:clean(node.title)});
        await report("Проверяю закладки PDF",0.01);
      }
    }
    await visit(outline);
    if(!rows.some(r=>!service.test(r.label))){
      warnings.add("Нет закладок PDF. Разделы определены по заголовкам в начале страниц.");
      rows.length=0;
      for(let p=1;p<=doc.numPages;p++){
        const page=await doc.getPage(p);
        try{
          const line=pdfLines((await page.getTextContent()).items,page.view[3])[0];
          if(line && /^(глава|chapter|гл\.)\s*№?\s*\d/i.test(line.text)) rows.push({start:p,label:line.text});
        } finally {page.cleanup();}
        await report("Ищу главы · страница "+p+" из "+doc.numPages,p/doc.numPages*0.2);
      }
      if(!rows.length) rows.push({start:1,label:title||"Книга"});
    }
    rows.sort((a,b)=>a.start-b.start);
    const headers=new Set([title]);
    const counts=new Map();
    const firstPage=rows.find(r=>!service.test(r.label))?.start||1;
    for(let n=firstPage;n<Math.min(firstPage+7,doc.numPages+1);n++){
      const page=await doc.getPage(n),height=page.view[3];
      for(const l of pdfLines((await page.getTextContent()).items,height)) {
        if(l.y>height*0.94 || l.y<height*0.07) counts.set(l.text,(counts.get(l.text)||0)+1);
      }
      page.cleanup();
    }
    for(const [text,count] of counts) if(count>=4) headers.add(text);
    const sections=[];
    rows.forEach((row,i)=>{
      row.end=rows[i+1]?.start || doc.numPages+1;
      if(row.end===row.start) warnings.add("Несколько закладок на одной странице PDF объединены.");
      // Some PDFMaker editions label an entire art gallery "Обложка".
      if(row.end<=row.start || (service.test(row.label) && !/^(обложка|cover)$/i.test(row.label))) return;
      sections.push({...heading(row.label),read:chapter=>pdfChapter(doc,engine,chapter,row,report,warnings,headers)});
    });
    let cover=null;
    if(firstPage>1) {
      const page=await doc.getPage(1),art=[];
      await pdfArt(page,engine.OPS,art,warnings);
      cover=picture(art.find(l=>l.image)?.image);
      page.cleanup();
    }
    warnings.add("PDF хранит строки по страницам. Проверьте переносы слов и границы абзацев.");
    return {title,cover,sections,close:()=>loading.destroy()};
  } catch(error) {
    await loading.destroy();
    if(error.name==="PasswordException") problem("У PDF есть пароль. Выберите незашифрованную копию.");
    throw error;
  }
}

