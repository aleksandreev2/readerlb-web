"use strict";

// All book strings are hex-encoded. PDF dictionaries contain only literals,
// our own numeric object references and measured geometry.
async function exportPDF(book, progress=()=>{}, signal) {
  const manga=book.manga===true;
  const WIDTH=360, HEIGHT=576, LEFT=26, BODY=WIDTH-2*LEFT, BOTTOM=HEIGHT-36;
  const ink="0.08 0.11 0.18", blue="0.12 0.26 0.48", muted="0.32 0.37 0.45";
  const check=()=>{if(signal?.aborted) throw new DOMException("Отменено","AbortError");};
  check();
  if(!book.chapters.length) problem("Выберите хотя бы одну главу.");
  const rounded=n=>Math.round(n*100)/100;
  const hex=n=>n.toString(16).padStart(4,"0");
  function utf16(s){
    let result="";
    for(let i=0;i<s.length;i++) result+=hex(s.charCodeAt(i));
    return result;
  }
  const label=s=>"<feff"+utf16(String(s||""))+">";

  // Emit objects as they become available, keeping only the current page's
  // layout and the cross-reference table in memory during long conversions.
  const offsets=[0], chunks=[];
  let length=0, parts=[];
  function append(value){
    const data=typeof value==="string"?bytes(value):value;
    length+=data.length;
    if(length>512*MB) problem("PDF больше 512 МБ. Выберите меньше глав.");
    // A single scan can be a view into a whole chapter's buffer. Detach it
    // before moving on, otherwise the next 128 writes retain earlier ZIPs.
    parts.push(manga && typeof value!=="string"?new Blob([data]):data);
    if(parts.length>=128){chunks.push(new Blob(parts));parts=[];}
  }
  append("%PDF-1.7\n%éééé\n");
  const reserve=()=>offsets.push(null)-1;
  const ref=id=>id+" 0 R";
  function object(id,dict,data){
    offsets[id]=length;
    append(id+" 0 obj\n<< "+dict+(data?" /Length "+data.length:"")+" >>\n");
    if(data){append("stream\n");append(data);append("\nendstream\n");}
    append("endobj\n");
    return id;
  }
  function compressed(data,dict=""){
    return object(reserve(),dict+" /Filter /FlateDecode",fflate.zlibSync(data,{level:4}));
  }
  const catalog=reserve(), pageTree=reserve(), outlines=reserve(), font=manga?null:reserve();
  const pages=[], marks=[];

  // Identity-H character codes map to a glyph for display and the original
  // UTF-16 sequence for copying. Keep code points distinct even for ligatures.
  const chars=new Map(), serif=manga?null:pdfSerif;
  const system=document.createElement("canvas");
  const sys=system.getContext("2d",{willReadFrequently:true});
  function glyph(ch){
    if(chars.has(ch)) return chars.get(ch);
    if(chars.size>=65534) problem("Слишком много разных символов. Выберите меньше глав.");
    const info=serif.glyphs[ch.codePointAt(0)];
    const item={ch,code:hex(chars.size+1),gid:info?.[0]||serif.glyphs[32][0],width:info?.[1]};
    if(!info){
      // Supplement the embedded Cyrillic/Latin face with individual system
      // glyphs (including emoji), leaving the searchable text underneath.
      sys.font="48px sans-serif";
      const width=Math.min(144,Math.ceil(sys.measureText(ch).width));
      item.width=Math.round(width/48*1000);
      if(width>0){
        system.width=width;system.height=64;
        sys.fillStyle="white";sys.fillRect(0,0,width,64);
        sys.font="48px sans-serif";sys.fillStyle="#152036";sys.fillText(ch,0,48);
        const rgba=sys.getImageData(0,0,width,64).data, rgb=new Uint8Array(width*64*3);
        for(let i=0,j=0;i<rgba.length;i+=4){rgb[j++]=rgba[i];rgb[j++]=rgba[i+1];rgb[j++]=rgba[i+2];}
        item.image=compressed(rgb,"/Type /XObject /Subtype /Image /Width "+width+
          " /Height 64 /ColorSpace /DeviceRGB /BitsPerComponent 8");
      }
    }
    chars.set(ch,item);
    return item;
  }
  function finishFont(){
    const ttf=object(reserve(),"/Length1 "+serif.length+" /Filter /FlateDecode",binary64(serif.data));
    const face="/"+serif.name;
    const descriptor=object(reserve(),"/Type /FontDescriptor /FontName "+face+
      " /Flags 6 /FontBBox ["+serif.bbox.join(" ")+"] /Ascent "+serif.asc+" /Descent "+serif.desc+
      " /CapHeight "+serif.cap+" /ItalicAngle 0 /StemV 80 /FontFile2 "+ref(ttf));
    const gids=new Uint8Array(2*(chars.size+1)), table=new DataView(gids.buffer);
    const widths=[], pairs=[];
    for(const g of chars.values()){
      widths.push(g.width);
      table.setUint16(widths.length*2,g.gid);
      pairs.push("<"+g.code+"> <"+utf16(g.ch)+">");
    }
    const cid=object(reserve(),"/Type /Font /Subtype /CIDFontType2 /BaseFont "+face+
      " /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >>"+
      " /FontDescriptor "+ref(descriptor)+" /CIDToGIDMap "+ref(compressed(gids))+
      " /W [1 ["+widths.join(" ")+"]]");
    let map="/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n"+
      "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n"+
      "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n"+
      "<0000> <FFFF>\nendcodespacerange\n";
    for(let i=0;i<pairs.length;i+=100){
      const group=pairs.slice(i,i+100);
      map+=group.length+" beginbfchar\n"+group.join("\n")+"\nendbfchar\n";
    }
    map+="endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend";
    object(font,"/Type /Font /Subtype /Type0 /BaseFont "+face+" /Encoding /Identity-H"+
      " /DescendantFonts ["+ref(cid)+"] /ToUnicode "+ref(compressed(bytes(map))));
  }

  let y=0, commands=[], images=new Set();
  function drawImage(id,x,top,w,h){
    images.add(id);
    commands.push("q "+[w,0,0,h,x,HEIGHT-top-h].map(rounded).join(" ")+" cm /I"+id+" Do Q");
  }
  function put(line,x,top,size,color){
    let codes="", shift=0;
    for(const g of line){
      codes+=g.code;
      const w=g.width*size/1000;
      if(g.image) drawImage(g.image,x+shift,top,w,64*size/48);
      shift+=w;
    }
    commands.push("BT "+color+" rg /F "+size+" Tf "+rounded(x)+" "+rounded(HEIGHT-top-size)+
      " Td <"+codes+"> Tj ET");
  }
  const measure=(line,size)=>line.reduce((sum,g)=>sum+g.width,0)*size/1000;
  function lines(text,size,max){
    const result=[], space=glyph(" "), limit=1000*max/size;
    let line=[], used=0;
    function flush(){if(line.length) result.push(line);line=[];used=0;}
    for(const word of clean(String(text)).split(" ")){
      const run=Array.from(word,glyph);
      const width=run.reduce((sum,g)=>sum+g.width,0);
      if(line.length && used+space.width+width>limit) flush();
      if(line.length){line.push(space);used+=space.width;}
      for(const g of run){
        if(used+g.width>limit) flush();
        line.push(g);used+=g.width;
      }
    }
    flush();
    return result;
  }
  function beginPage(){
    pages.push(reserve());
    commands=[];images=new Set();y=24;
  }
  function endPage(){
    if(pages.length>1){
      const line=Array.from(String(pages.length),glyph);
      put(line,(WIDTH-measure(line,10))/2,HEIGHT-29,10,muted);
    }
    const graphics=Array.from(images,id=>"/I"+id+" "+ref(id)).join(" ");
    const content=compressed(bytes(commands.join("\n")));
    object(pages[pages.length-1],"/Type /Page /Parent "+ref(pageTree)+
      " /MediaBox [0 0 "+WIDTH+" "+HEIGHT+"] /Contents "+ref(content)+
      " /Resources << /Font << /F "+ref(font)+" >> /XObject << "+graphics+" >> >>");
  }
  function ensure(space){if(y+space>BOTTOM){endPage();beginPage();}}
  function paragraphText(text,{size=14,lead=21,gap=8,center=false,color=ink,inset=0}={}){
    if(!text) return;
    const wrapped=lines(text,size,BODY-2*inset);
    ensure(Math.min(wrapped.length,2)*lead);
    for(const line of wrapped){
      ensure(lead);
      put(line,center?(WIDTH-measure(line,size))/2:LEFT+inset,y,size,color);
      y+=lead;
    }
    y+=gap;
  }
  async function art(image,height){
    const detected=picture(image?.data);
    let bitmap;
    if(detected){
      const type="image/"+(detected.ext==="jpg"?"jpeg":detected.ext);
      try {bitmap=await createImageBitmap(new Blob([image.data],{type}));}
      catch(error){
        if(error.name!=="InvalidStateError" && error.name!=="NotSupportedError") throw error;
      }
    }
    if(!bitmap){
      const note="Браузер не смог прочитать часть изображений. Они пропущены в PDF.";
      if(book.warnings && !book.warnings.includes(note)) book.warnings.push(note);
      return false;
    }
    const canvas=document.createElement("canvas");
    try {
      const scale=Math.min(BODY/bitmap.width,height/bitmap.height,1);
      const w=bitmap.width*scale,h=bitmap.height*scale;
      const factor=Math.min(1,1800/Math.max(bitmap.width,bitmap.height));
      canvas.width=Math.max(1,Math.round(bitmap.width*factor));
      canvas.height=Math.max(1,Math.round(bitmap.height*factor));
      const ctx=canvas.getContext("2d",{alpha:false});
      ctx.fillStyle="white";ctx.fillRect(0,0,canvas.width,canvas.height);
      ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
      const jpeg=await new Promise(resolve=>canvas.toBlob(resolve,"image/jpeg",0.92));
      if(!jpeg) problem("Не удалось сохранить иллюстрацию в PDF.");
      const id=object(reserve(),"/Type /XObject /Subtype /Image /Width "+canvas.width+
        " /Height "+canvas.height+" /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode",
        new Uint8Array(await jpeg.arrayBuffer()));
      ensure(h);
      drawImage(id,(WIDTH-w)/2,y,w,h);
      y+=h+12;
      return true;
    } finally {
      bitmap.close();canvas.width=canvas.height=1;
    }
  }

  const title=clean(book.title)||"Книга", author=clean(book.author), chapters=book.chapters;
  const volumes=chapters.some(c=>c.volume && c.volume!=="1");
  const chapterName=c=>(volumes && c.volume?"Том "+c.volume+". ":"")+"Глава "+c.number+(c.name?". "+clean(c.name):"");
  if(manga){
    await eachMangaPage(book,"pdf",progress,signal,(image,c,i,chapterPage)=>{
      const {data,width,height,channels}=image;
      const scan=object(reserve(),"/Type /XObject /Subtype /Image /Width "+width+
        " /Height "+height+" /ColorSpace /"+(channels===1?"DeviceGray":"DeviceRGB")+
        " /BitsPerComponent 8 /Filter /DCTDecode",data);
      const scale=Math.min(1,14400/Math.max(width,height));
      const w=rounded(width*scale),h=rounded(height*scale);
      const content=object(reserve(),"",bytes("q "+w+" 0 0 "+h+" 0 0 cm /Scan Do Q"));
      const page=object(reserve(),"/Type /Page /Parent "+ref(pageTree)+" /MediaBox [0 0 "+w+" "+h+
        "] /Contents "+ref(content)+" /Resources << /XObject << /Scan "+ref(scan)+" >> >>");
      pages.push(page);
      // A separate cover is chapterPage 0. Bookmarks target the scans.
      if(chapterPage===1)marks.push({id:reserve(),page,name:chapterName(c)});
    });
  }else{
    const cover=await book.cover?.();
    check();
    beginPage();
    y=36;
    if(cover && await art(cover,302)) y+=7;
    else y=HEIGHT*0.31;
    paragraphText(title,{size:23,lead:30,gap:15,color:blue,center:true});
    paragraphText(author,{size:14,center:true,color:muted});
    endPage();
  }
  let lastYield=performance.now();
  for(let i=0;!manga && i<chapters.length;i++){
    check();
    const c=chapters[i];
    const name=chapterName(c);
    beginPage();
    marks.push({id:reserve(),page:pages[pages.length-1],name});
    paragraphText(name,{size:20,lead:26,gap:19,color:blue});
    const blocks=await c.read();
    for(const block of blocks){
      check();
      if(performance.now()-lastYield>65){
        await new Promise(resolve=>setTimeout(resolve,0));lastYield=performance.now();
        check();
      }
      if(block.type==="image"){
        if(!await art(block.image,BOTTOM-24))
          paragraphText("[Иллюстрация недоступна]",{size:12,color:muted,center:true});
      }
      else if(block.type==="rule") paragraphText("* * *",{center:true,color:blue});
      else if(block.type==="heading") paragraphText(block.text,{size:17,lead:23,center:block.center,color:blue});
      else if(block.type==="quote") paragraphText(block.text,{color:blue,inset:15,center:block.center});
      else paragraphText(block.text,{center:block.center});
    }
    endPage();
    await progress(i+1,chapters.length);
  }
  check();
  if(!manga)finishFont();
  for(let i=0;i<marks.length;i++){
    const mark=marks[i];
    object(mark.id,"/Title "+label(mark.name)+" /Parent "+ref(outlines)+
      (i?" /Prev "+ref(marks[i-1].id):"")+(i+1<marks.length?" /Next "+ref(marks[i+1].id):"")+
      " /Dest ["+ref(mark.page)+" /Fit]");
  }
  object(outlines,"/Type /Outlines /First "+ref(marks[0].id)+" /Last "+ref(marks[marks.length-1].id)+" /Count "+marks.length);
  object(pageTree,"/Type /Pages /Count "+pages.length+" /Kids ["+pages.map(ref).join(" ")+"]");
  object(catalog,"/Type /Catalog /Lang (ru) /Pages "+ref(pageTree)+" /Outlines "+ref(outlines));
  const info=object(reserve(),"/Title "+label(title)+" /Author "+label(author)+" /Creator "+label("Переплёт"));
  const xref=length;
  append("xref\n0 "+offsets.length+"\n0000000000 65535 f \n"+
    offsets.slice(1).map(n=>String(n).padStart(10,"0")+" 00000 n \n").join("")+
    "trailer\n<< /Size "+offsets.length+" /Root "+ref(catalog)+" /Info "+ref(info)+" >>\n"+
    "startxref\n"+xref+"\n%%EOF\n");
  return new Blob([...chunks,...parts],{type:"application/pdf"});
}
