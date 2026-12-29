"use strict";

// Reads chapters one at a time. Only the finished pieces of the output remain in memory.
async function exportBook(book,format,progress=()=>{},signal) {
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
  check();
  if(!chapters?.length) problem("Выберите хотя бы одну главу.");
  if(chapters.length>19996) problem("Слишком много глав. Сохраните книгу по частям.");
  if(!["epub","fb2","txt"].includes(format)) problem("Выберите EPUB, FB2 или TXT.");
  const title=clean(plainText(book.title))||"Без названия", author=clean(plainText(book.author));
  const volumeOf=c=>clean(plainText(c.volume))||"1";
  const group=chapters.some(c=>volumeOf(c)!=="1");
  const xmlStart='<?xml version="1.0" encoding="UTF-8"?>\n';
  const now=new Date().toISOString().slice(0,19)+"Z";
  const id=crypto.randomUUID?.()||Array.from(crypto.getRandomValues(new Uint8Array(16)),
    n=>n.toString(16).padStart(2,"0")).join("");
  const cover=format==="txt"?null:await book.cover?.();
  check();

  function checkSize(size) {
    if(size>512*MB) problem("Книга больше 512 МБ. Выберите меньше глав.");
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
    const zip=new StoredZip(),items=[],spine=[],toc=[];
    const firstVolume=volumeOf(chapters[0]);
    const multi=chapters.some(c=>volumeOf(c)!==firstVolume);
    let section=toc;
    let images=0;
    function add(path,contents) {
      const data=typeof contents==="string"?bytes(contents):contents;
      checkSize(zip.size+data.length);
      if(zip.directory.length>=40000) problem("Слишком много файлов в EPUB. Сохраните книгу по частям.");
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
    function page(label,body,base="../") {
      return xmlStart+'<!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" '+
        'xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="ru" lang="ru"><head><title>'+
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
      ".volume ol{padding-left:0}.volume h1{margin-top:2em}");
    const html="application/xhtml+xml";
    if(cover) {
      const path=image(cover,true);
      item("coverpage","Text/cover.xhtml",html,page(title,'<figure epub:type="cover"><img src="../'+path+'" alt="'+escape(title)+'"/></figure>'));
      spine.push('<itemref idref="coverpage"/>');
    }
    return {
      chapter(index,label,volume,startsVolume,blocks) {
        const key="chapter-"+index,path="Text/"+key+".xhtml";
        if(multi && startsVolume){
          const part="part"+(toc.length+1);
          section=[];
          toc.push({key:part,path:"Text/"+part+"/titlepage.xhtml",label:volume,children:section});
          spine.push('<itemref idref="'+part+'"/>');
        }
        section.push({key,path,label});
        const kicker=!multi && startsVolume?'<p class="kicker">'+escape(volume)+"</p>":"";
        const body='<section epub:type="chapter">'+kicker+"<h1>"+escape(label)+"</h1>"+
          blocks.map(block).join("")+"</section>";
        item(key,path,html,page(group?volume+". "+label:label,body));
        spine.push('<itemref idref="'+key+'"/>');
      },
      finish() {
        if(multi) for(const part of toc) {
          const body='<section class="volume" epub:type="part"><h1>'+escape(part.label)+"</h1>"+
            links(part.children,"../../")+"</section>";
          item(part.key,part.path,html,page(part.label,body,"../../"));
        }
        item("nav","nav.xhtml",html,page("Оглавление",'<nav epub:type="toc" id="toc"><h1>Оглавление</h1>'+
          links(toc)+"</nav>",""),"nav");
        item("ncx","toc.ncx","application/x-dtbncx+xml",ncx());
        add("OEBPS/content.opf",xmlStart+'<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="ru">'+
          '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">'+id+"</dc:identifier>"+
          "<dc:title>"+escape(title)+"</dc:title><dc:language>ru</dc:language>"+
          (author?"<dc:creator>"+escape(author)+"</dc:creator>":"")+
          (cover?'<meta name="cover" content="cover"/>':"")+
          '<meta property="dcterms:modified">'+now+"</meta></metadata><manifest>"+items.join("")+
          '</manifest><spine toc="ncx">'+spine.join("")+"</spine></package>");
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
      "</nickname></author><book-title>"+escape(title)+"</book-title>"+
      (cover?"<coverpage>"+image(cover)+"</coverpage>":"")+
      "<lang>ru</lang></title-info><document-info><author><nickname>Переплёт</nickname></author>"+
      "<program-used>Переплёт</program-used><date>"+now.slice(0,10)+"</date><id>"+id+
      "</id><version>1.0</version></document-info></description><body>"+label(title));
    return {
      chapter(index,name,volume,startsVolume,blocks) {
        if(startsVolume) parts.push((index>1?"</section>":"")+"<section>"+label(volume));
        const data=new Blob(['<section id="ch'+index+'">'+label(name)+blocks.map(block).join("")+"</section>"]);
        size+=data.size;
        checkSize(size);
        parts.push(data);
      },
      finish() {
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
  let lastVolume="", lastYield=performance.now();
  for(let i=0;i<chapters.length;i++) {
    check();
    const chapter=chapters[i], name=clean(plainText(chapter.name)), volume=volumeOf(chapter);
    const label="Глава "+plainText(chapter.number)+(name?". "+name:"");
    const blocks=await chapter.read();
    check();
    if(!blocks?.length) problem(label+" пуста. Выберите другой диапазон.");
    writer.chapter(i+1,label,"Том "+volume,group && volume!==lastVolume,blocks);
    lastVolume=volume;
    await progress(i+1,chapters.length);
    if(performance.now()-lastYield>80){
      await new Promise(resolve=>setTimeout(resolve,0));
      lastYield=performance.now();
    }
  }
  check();
  const result=writer.finish();
  checkSize(result.size);
  return result;
}
