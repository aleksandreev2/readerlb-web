"use strict";

// The archive keeps the scan bytes. EPUB/FB2 need a portable image and PDF
// can include 8-bit grayscale or RGB JPEGs directly, without a canvas round trip.
function mangaJpeg(data) {
  for(let p=2;p+4<=data.length && data[p]===255;){
    while(data[p]===255) p++;
    const marker=data[p++], length=data[p]*256+data[p+1];
    if(marker===218 || marker===217 || length<2 || p+length>data.length) break;
    if([192,193,194].includes(marker) && length>=11 && data[p+2]===8){
      const height=data[p+3]*256+data[p+4], width=data[p+5]*256+data[p+6], channels=data[p+7];
      if(width && height && (channels===1 || channels===3)) return {width,height,channels};
      break;
    }
    p+=length;
  }
}

async function mangaImage(image,format) {
  const data=image.data;
  const ext=picture(data)?.ext || (image.ext==="avif" && String.fromCharCode(...data.subarray(4,8))==="ftyp"?"avif":"");
  if(!ext || data.length>48*MB) problem("Повреждённая или слишком большая страница манги.");
  if(format!=="pdf" && format!=="epub" && format!=="fb2") return {data,ext};
  if(ext==="jpg"){
    const frame=mangaJpeg(data);
    if(frame) return {data,ext,...frame};
  }
  if(ext==="png" && data.length>=33 && format!=="pdf"){
    const header=new DataView(data.buffer,data.byteOffset,data.byteLength);
    const width=header.getUint32(16), height=header.getUint32(20);
    if(width && height) return {data,ext,width,height};
  }
  let bitmap;
  try{
    bitmap=await createImageBitmap(new Blob([data],{type:"image/"+(ext==="jpg"?"jpeg":ext)}));
  }catch{
    problem("Не удалось декодировать страницу манги. Попробуйте сохранить её в CBZ.");
  }
  const canvas=document.createElement("canvas");
  try{
    const {width,height}=bitmap;
    if(width*height>32000000 || Math.max(width,height)>32767)
      problem("Слишком большое разрешение страницы. Выберите CBZ, чтобы сохранить оригинал.");
    canvas.width=width;canvas.height=height;
    const ctx=canvas.getContext("2d",{alpha:false});
    if(!ctx) problem("Не хватает памяти для обработки страницы. Выберите CBZ.");
    ctx.fillStyle="white";ctx.fillRect(0,0,width,height);
    ctx.drawImage(bitmap,0,0);
    const pdf=format==="pdf";
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,pdf?"image/jpeg":"image/png",0.95));
    if(!blob || blob.size>48*MB) problem("Не удалось сохранить страницу. Выберите CBZ для исходных изображений.");
    return {data:new Uint8Array(await blob.arrayBuffer()),ext:pdf?"jpg":"png",width,height,channels:3};
  }finally{
    bitmap.close();canvas.width=canvas.height=1;
  }
}

// A separate cover is optional. Validate it once even for archive formats
// that otherwise copy compressed bytes directly. A corrupt cover must not
// replace a readable page or leak an underlying file error into the output.
async function mangaFront(book,format,first) {
  try{
    const image=await book.cover?.();
    if(!image) return null;
    const data=image.data;
    if(!(data instanceof Uint8Array) || !data.length || data.length>48*MB) throw Error();
    const ext=picture(data)?.ext;
    if(!ext && !(image.ext==="avif" && String.fromCharCode(...data.subarray(4,8))==="ftyp")) throw Error();
    if(ext==="jpg" && (data[data.length-2]!==255 || data[data.length-1]!==217)) throw Error();
    if(ext==="png" && (data.length<45 || String.fromCharCode(...data.subarray(-8,-4))!=="IEND")) throw Error();
    const bitmap=await createImageBitmap(new Blob([data]));
    const {width,height}=bitmap;
    bitmap.close();
    if(!width || !height || width*height>32000000 || Math.max(width,height)>32767) throw Error();
    const cover=await mangaImage(image,format);
    if(cover.data.length===first.data.length && cover.data.every((b,i)=>b===first.data[i])) return null;
    return cover;
  }catch(error){
    if(error?.name==="AbortError") throw error;
    const warning="Не удалось прочитать обложку манги. Вместо неё использована первая страница.";
    if(book.warnings && !book.warnings.includes(warning)) book.warnings.push(warning);
    return null;
  }
}

// Shared by the comic, book and PDF writers. Never concatenate the decoded
// images of a volume. The output owns only Blob parts and small index entries.
async function eachMangaPage(book,format,progress,signal,write,streaming=false) {
  const check=()=>{if(signal?.aborted) throw new DOMException("Отменено","AbortError");};
  let count=0, lastYield=performance.now();
  for(let i=0;i<book.chapters.length;i++){
    check();
    const chapter=book.chapters[i];
    const pages=chapter.pages ? chapter.pages() : (await chapter.read()).filter(b=>b.type==="image").map(b=>b.image);
    let n=0;
    for await(const img of pages){
      check();
      count++;
      if(!streaming && count>40000) problem("В файле больше 40 000 страниц. Сохраните мангу по томам или главам.");
      let image;
      try{image=await mangaImage(img,format);}
      catch(error){problem("Том "+chapter.volume+", глава "+chapter.number+", страница "+(img?.number||n+1)+". "+error.message);}
      check();
      // Page zero is reserved for a distinct cover. It never consumes a
      // chapter page, bookmark, progress tick or the first scan's number.
      if(count===1 && book.cover){
        const cover=await mangaFront(book,format,image);
        check();
        if(cover) await write(cover,chapter,i,0,0,0);
        check();
      }
      n++;
      await write(image,chapter,i,n,count,img.number??n);
      if(performance.now()-lastYield>65){
        await new Promise(resolve=>setTimeout(resolve,0));
        lastYield=performance.now();
      }
      check();
    }
    check();
    if(!n) problem("В главе "+chapter.number+" нет доступных страниц.");
    await progress(i+1,book.chapters.length);
  }
  check();
}

// With a sink, ZIP-based formats await each output chunk and return its total
// size. The browser download path still returns a complete Blob.
async function exportBook(book,format,progress=()=>{},signal,sink) {
  const chapters=book.chapters;
  const plainText=value=>String(value??"").replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu,"");
  const escape=value=>plainText(value).replace(/&/g,"&amp;").replace(/</g,"&lt;")
    .replace(/>/g,"&gt;").replace(/"/g,"&quot;");
  // Render only recognized marks. Never insert source HTML into either format.
  function inline(block){
    if(!block.runs)return escape(block.text);
    const em=format==="fb2"?"emphasis":"em";
    return block.runs.map(run=>{
      let text=escape(run.text);
      if(run.italic)text="<"+em+">"+text+"</"+em+">";
      return run.bold?"<strong>"+text+"</strong>":text;
    }).join("");
  }
  const check=()=>{if(signal?.aborted) throw new DOMException("Отменено","AbortError");};
  const stream=typeof sink==="function" && ["epub","cbz","zip"].includes(format)
    ? async chunk=>{check();await sink(chunk);check();} : null;
  check();
  if(!chapters?.length) problem("Выберите хотя бы одну главу.");
  if(chapters.length>19996) problem("Слишком много глав. Сохраните книгу по частям.");
  const manga=book.manga===true;
  const comics={cbz:"application/vnd.comicbook+zip",zip:"application/zip",cbr:"application/vnd.comicbook-rar",rar:"application/vnd.rar"};
  const archive=Object.prototype.hasOwnProperty.call(comics,format);
  if(manga && !archive && format!=="epub" && format!=="fb2") problem("Для манги выберите CBZ или другой формат с изображениями.");
  if(!manga && !["epub","fb2","txt"].includes(format)) problem("Выберите EPUB, FB2 или TXT.");
  const title=clean(plainText(book.title))||"Без названия", author=clean(plainText(book.author));
  const volumeOf=c=>clean(plainText(c.volume))||"1";
  const group=chapters.some(c=>volumeOf(c)!=="1");
  const xmlStart='<?xml version="1.0" encoding="UTF-8"?>\n';
  const now=new Date().toISOString().slice(0,19)+"Z";
  const id=crypto.randomUUID?.()||Array.from(crypto.getRandomValues(new Uint8Array(16)),
    n=>n.toString(16).padStart(2,"0")).join("");
  const novelCover=!manga && format!=="txt" ? await book.cover?.() : null;
  check();

  function checkSize(size) {
    if(!stream && size>512*MB) problem("Книга больше 512 МБ. Выберите меньше глав.");
  }
  const chapterLabel=c=>"Глава "+plainText(c.number)+(clean(plainText(c.name))?". "+clean(plainText(c.name)):"");
  if(archive){
    // Mihon treats one archive as one chapter, even when it contains folders.
    // Global numbers sort identically in numeric and lexicographic readers.
    const container=format==="rar"||format==="cbr"?createRarArchive():new StoredZip(stream);
    const pageInfo=[];
    let size=0;
    async function add(name,data){
      checkSize(size+=data.length);
      await container.add(name,new Blob([data]),crc32(data));
      if(stream)await container.flush();
    }
    await eachMangaPage(book,format,progress,signal,async(img,c,i,n,count)=>{
      const mark=n===1?' Bookmark="'+escape("Том "+volumeOf(c)+". "+chapterLabel(c))+'"':"";
      const type=pageInfo.length?"":' Type="FrontCover"';
      pageInfo.push('<Page Image="'+pageInfo.length+'"'+type+mark+'/>');
      await add(String(count).padStart(6,"0")+"."+img.ext,img.data);
    },!!stream);
    const c=chapters[0], volume=volumeOf(c), single=chapters.length===1;
    const series=clean(plainText(book.series))||title;
    const metadata=xmlStart+"<ComicInfo><Title>"+escape(single?chapterLabel(c):title)+"</Title>"+
      "<Series>"+escape(series)+"</Series>"+(single?"<Number>"+escape(c.number)+"</Number>":"")+
      (/^\d+$/.test(volume) && +volume<=2147483647 && chapters.every(ch=>volumeOf(ch)===volume)?
        "<Volume>"+volume+"</Volume>":"")+(author?"<Writer>"+escape(author)+"</Writer>":"")+
      "<PageCount>"+pageInfo.length+"</PageCount><LanguageISO>ru</LanguageISO><Manga>Yes</Manga>"+
      "<Pages>"+pageInfo.join("")+"</Pages></ComicInfo>";
    await add("ComicInfo.xml",bytes(metadata));
    check();
    const result=await container.finish();
    if(stream)return result;
    checkSize(result.size);
    return new Blob([result],{type:comics[format]});
  }
  // The chapter reader reuses Uint8Array objects for repeated illustrations.
  // Weak keys allow a chapter's source bytes to be released after it is written.
  const imageRefs=new WeakMap();
  function imageType(img) {
    const type=picture(img?.data)?.ext;
    if(!type) problem("Не удалось прочитать иллюстрацию в книге.");
    if(img.data.length>48*MB) problem("Одна из иллюстраций больше 48 МБ.");
    return {type:type==="jpg"?"image/jpeg":"image/"+type,ext:type};
  }

  // EPUB keeps the mimetype first and uncompressed, with relative links in every document.
  function epub() {
    const zip=new StoredZip(stream),items=[],spine=[],toc=[];
    const firstVolume=volumeOf(chapters[0]);
    const multi=chapters.some(c=>volumeOf(c)!==firstVolume);
    let section=toc;
    let images=0;
    function add(path,contents) {
      const data=typeof contents==="string"?bytes(contents):contents;
      checkSize(zip.size+data.length);
      if(!stream && zip.directory.length>=40000) problem("Слишком много файлов в EPUB. Сохраните книгу по частям.");
      zip.add(path,new Blob([data]),crc32(data));
    }
    function item(key,path,type,contents,props="") {
      add("OEBPS/"+path,contents);
      items.push('<item id="'+key+'" href="'+path+'" media-type="'+type+'"'+
        (props?' properties="'+props+'"':"")+'/>');
    }
    function image(img,isCover=false) {
      if(imageRefs.has(img?.data)) return imageRefs.get(img.data);
      const {type,ext}=imageType(img);
      const key=isCover?"cover":"img"+(++images), path="Images/"+key+"."+ext;
      item(key,path,type,img.data,isCover?"cover-image":"");
      imageRefs.set(img.data,path);
      return path;
    }
    function page(label,body,base="../",viewport="") {
      return xmlStart+'<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" '+
        'xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="ru" lang="ru"><head>'+viewport+'<title>'+
        escape(label)+'</title><link href="'+base+'Styles/style.css" rel="stylesheet" type="text/css"/></head><body>'+
        body+"</body></html>";
    }
    // Use the same tree for EPUB 3, legacy readers and the in-book volume pages.
    // Each parent links to its own page, so it cannot mask the first chapter.
    function links(entries,base="") {
      return "<ol>"+entries.map(e=>'<li><a href="'+base+e.path+'">'+escape(e.label)+"</a>"+
        (e.children?links(e.children,base):"")+"</li>").join("")+"</ol>";
    }
    function ncx() {
      let order=0;
      function points(entries) {
        return entries.map(e=>{
          const start='<navPoint id="'+e.key+'" playOrder="'+(++order)+'"><navLabel><text>'+
            escape(e.label)+'</text></navLabel><content src="'+e.path+'"/>';
          return start+(e.children?points(e.children):"")+"</navPoint>";
        }).join("");
      }
      return xmlStart+'<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1" xml:lang="ru">'+
        '<head><meta name="dtb:uid" content="'+id+'"/><meta name="dtb:depth" content="'+(multi?2:1)+'"/>'+
        '<meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head>'+
        '<docTitle><text>'+escape(title)+'</text></docTitle><navMap>'+points(toc)+'</navMap></ncx>';
    }
    function block(b) {
      const t=inline(b);
      switch(b.type) {
        case "rule":return "<hr/>";
        case "image":return '<figure><img src="../'+image(b.image)+'" alt="'+t+'"/></figure>';
        case "quote":return "<blockquote><p>"+t+"</p></blockquote>";
        case "heading":return "<h2>"+t+"</h2>";
        default:return (b.center?'<p class="center">':"<p>")+t+"</p>";
      }
    }
    add("mimetype","application/epub+zip");
    add("META-INF/container.xml",xmlStart+'<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'+
      '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
    item("css","Styles/style.css","text/css",
      "body{font-family:serif;line-height:1.5}h1,h2{line-height:1.25;break-after:avoid}h1{font-size:1.6em;margin:1.5em 0}"+
      "h2{font-size:1.25em;margin:1.5em 0 .8em}p{margin:.3em 0;orphans:2;widows:2}p+p{text-indent:1.35em}"+
      "p.center,figure{text-align:center;text-indent:0}figure{margin:1em 0}img{max-width:100%;height:auto}"+
      "blockquote{margin:1em 1.5em;font-style:italic}hr{margin:1.5em auto;width:25%;border:none;border-top:1px solid}"+
      "ol{list-style-type:none;padding-left:1em}li{margin:.55em 0}a{color:inherit}"+
      ".volume ol{padding-left:0}.volume h1{margin-top:2em}"+
      (manga?"html,body{margin:0;padding:0;width:100%;height:100%}.scan{display:block;width:100%;height:100%;object-fit:contain}":""));
    const html="application/xhtml+xml";
    if(novelCover) {
      const path=image(novelCover,true);
      item("coverpage","Text/cover.xhtml",html,page(title,'<figure epub:type="cover"><img src="../'+path+'" alt="'+escape(title)+'"/></figure>'));
      spine.push('<itemref idref="coverpage"/>');
    }
    return {
      scan(img,c,i,n,count,sourceNumber) {
        const key="page"+count, path="Text/"+key+".xhtml";
        const chapter=chapterLabel(c), volume="Том "+volumeOf(c);
        let partId="";
        if(n===1){
          if(multi && (!i || volumeOf(chapters[i-1])!==volumeOf(c))){
            const part="part"+(toc.length+1);
            partId=' id="'+part+'"';
            section=[];
            toc.push({key:part,path:path+"#"+part,label:volume,children:section});
          }
          section.push({key,path,label:chapter});
        }
        const src=image(img,!spine.length);
        const desc=n===0?"Обложка. "+title:volume+". "+chapter+". Страница "+sourceNumber;
        const viewport='<meta name="viewport" content="width='+img.width+',height='+img.height+'"/>';
        const body='<img class="scan"'+(n===0?' epub:type="cover"':"")+partId+' src="../'+src+'" alt="'+escape(desc)+'"/>';
        item(key,path,html,page(desc,body,"../",viewport));
        spine.push('<itemref idref="'+key+'"/>');
        if(stream)return zip.flush();
      },
      async chapter(index,label,volume,startsVolume,blocks) {
        const key="chapter-"+index,path="Text/"+key+".xhtml";
        if(multi && startsVolume){
          const part="part"+(toc.length+1);
          section=[];
          toc.push({key:part,path:"Text/"+part+"/titlepage.xhtml",label:volume,children:section});
          spine.push('<itemref idref="'+part+'"/>');
        }
        section.push({key,path,label});
        const kicker=!multi && startsVolume?'<p class="kicker">'+escape(volume)+"</p>":"";
        const content=[];
        for(const b of blocks){
          content.push(block(b));
          if(stream && b.type==="image")await zip.flush();
        }
        const body='<section epub:type="chapter">'+kicker+"<h1>"+escape(label)+"</h1>"+
          content.join("")+"</section>";
        item(key,path,html,page(group?volume+". "+label:label,body));
        spine.push('<itemref idref="'+key+'"/>');
        if(stream)await zip.flush();
      },
      async finish() {
        if(multi && !manga) for(const part of toc) {
          const body='<section class="volume" epub:type="part"><h1>'+escape(part.label)+"</h1>"+
            links(part.children,"../../")+"</section>";
          item(part.key,part.path,html,page(part.label,body,"../../"));
          if(stream)await zip.flush();
        }
        item("nav","nav.xhtml",html,page("Оглавление",'<nav epub:type="toc" id="toc"><h1>Оглавление</h1>'+
          links(toc)+"</nav>",""),"nav");
        item("ncx","toc.ncx","application/x-dtbncx+xml",ncx());
        add("OEBPS/content.opf",xmlStart+'<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="ru">'+
          '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">'+id+"</dc:identifier>"+
          "<dc:title>"+escape(title)+"</dc:title><dc:language>ru</dc:language>"+
          (author?"<dc:creator>"+escape(author)+"</dc:creator>":"")+
          (novelCover||manga?'<meta name="cover" content="cover"/>':"")+
          (manga?'<meta property="rendition:layout">pre-paginated</meta><meta property="rendition:spread">none</meta>':"")+
          '<meta property="dcterms:modified">'+now+"</meta></metadata><manifest>"+items.join("")+
          '</manifest><spine toc="ncx">'+spine.join("")+"</spine></package>");
        if(stream)return zip.finish();
        return new Blob([zip.finish()],{type:"application/epub+zip"});
      }
    };
  }

  function fb2() {
    const parts=[],binaries=[];
    let size=0;
    function image(img) {
      if(imageRefs.has(img?.data)) return imageRefs.get(img.data);
      const {type}=imageType(img), key="image"+(binaries.length+1);
      checkSize(size+4*Math.ceil(img.data.length/3));
      // Each non-final slice is a multiple of three bytes, so only the last slice is padded.
      const encoded=['<binary id="'+key+'" content-type="'+type+'">'];
      for(let i=0;i<img.data.length;i+=24576) encoded.push(btoa(String.fromCharCode(...img.data.subarray(i,i+24576))));
      encoded.push("</binary>");
      const binary=new Blob(encoded);
      size+=binary.size;
      binaries.push(binary);
      const ref='<image l:href="#'+key+'"/>';
      imageRefs.set(img.data,ref);
      return ref;
    }
    function block(b) {
      const t=inline(b);
      switch(b.type) {
        case "rule":return "<subtitle>* * *</subtitle>";
        case "image":return image(b.image);
        case "quote":return "<cite><p>"+t+"</p></cite>";
        case "heading":return "<subtitle>"+t+"</subtitle>";
        default:return (b.center?'<p style="text-align:center">':"<p>")+t+"</p>";
      }
    }
    const label=value=>"<title><p>"+escape(value)+"</p></title>";
    parts.push(xmlStart+'<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">'+
      '<description><title-info><genre>other</genre><author><nickname>'+escape(author||"Автор не указан")+
      "</nickname></author><book-title>"+escape(title)+"</book-title>");
    const coverIndex=parts.length;
    parts.push(novelCover?"<coverpage>"+image(novelCover)+"</coverpage>":"",
      "<lang>ru</lang></title-info><document-info><author><nickname>Переплёт</nickname></author>"+
      "<program-used>Переплёт</program-used><date>"+now.slice(0,10)+"</date><id>"+id+
      "</id><version>1.0</version></document-info></description><body>"+label(title));
    return {
      scan(img,c,i,n) {
        // With no separate cover, reuse the first scan's binary reference.
        if(!parts[coverIndex]) parts[coverIndex]="<coverpage>"+image(img)+"</coverpage>";
        if(n===0) return;
        if(n===1){
          if(i) parts.push("</section>");
          if(group && (!i || volumeOf(chapters[i-1])!==volumeOf(c))){
            if(i) parts.push("</section>");
            parts.push("<section>"+label("Том "+volumeOf(c)));
          }
          parts.push('<section id="ch'+(i+1)+'">'+label(chapterLabel(c)));
        }
        parts.push("<p>"+image(img)+"</p>");
      },
      chapter(index,name,volume,startsVolume,blocks) {
        if(startsVolume) parts.push((index>1?"</section>":"")+"<section>"+label(volume));
        const data=new Blob(['<section id="ch'+index+'">'+label(name)+blocks.map(block).join("")+"</section>"]);
        size+=data.size;
        checkSize(size);
        parts.push(data);
      },
      finish() {
        if(manga) parts.push("</section>");
        parts.push((group?"</section>":"")+"</body>");
        return new Blob([...parts,...binaries,"</FictionBook>"],{type:"application/x-fictionbook+xml"});
      }
    };
  }

  function txt() {
    const line="\r\n", gap=line+line;
    const parts=["\uFEFF",title,author?line+author:""];
    let size=0;
    function block(b) {
      const t=plainText(b.text);
      if(b.type==="rule") return "* * *";
      if(b.type==="image") return t?"[Иллюстрация — "+t+"]":"[Иллюстрация]";
      return t;
    }
    return {
      chapter(index,label,volume,startsVolume,blocks) {
        if(startsVolume) parts.push(gap+volume);
        const data=new Blob([gap,label,gap,blocks.map(block).join(gap)]);
        size+=data.size;
        checkSize(size);
        parts.push(data);
      },
      finish(){return new Blob([...parts,line],{type:"text/plain;charset=utf-8"});}
    };
  }

  const writer={epub,fb2,txt}[format]();
  if(manga){
    await eachMangaPage(book,format,progress,signal,writer.scan,!!stream);
    const result=await writer.finish();
    checkSize(result.size);
    return result;
  }
  let lastVolume="", lastYield=performance.now();
  for(let i=0;i<chapters.length;i++) {
    check();
    const chapter=chapters[i], volume=volumeOf(chapter);
    const label=chapterLabel(chapter);
    const blocks=await chapter.read();
    check();
    if(!blocks?.length) problem(label+" пуста. Выберите другой диапазон.");
    await writer.chapter(i+1,label,"Том "+volume,group && volume!==lastVolume,blocks);
    lastVolume=volume;
    await progress(i+1,chapters.length);
    if(performance.now()-lastYield>80){
      await new Promise(resolve=>setTimeout(resolve,0));
      lastYield=performance.now();
    }
  }
  check();
  const result=await writer.finish();
  checkSize(result.size);
  return result;
}
