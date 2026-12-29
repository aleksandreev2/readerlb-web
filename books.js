"use strict";

const sliceBytes = async (file,start,end)=>new Uint8Array(await file.slice(start,end).arrayBuffer());
const plain = (node,tag)=>clean(node.getElementsByTagNameNS("*",tag)[0]?.textContent);
const list = (node,tag)=>Array.from(node.getElementsByTagNameNS("*",tag));
const first = (node,tag)=>node.getElementsByTagNameNS("*",tag)[0];
const attr = (n,key)=>n?.getAttribute(key)||"";
const href = n=>attr(n,"href")||attr(n,"l:href")||attr(n,"xlink:href");
const service = /^(обложка|титульная страница|оглавление|содержание|о переводе|о документе|начало книги|table of contents|cover|contents)$/iu;
function xml(source) {
  if (/<!ENTITY\s/i.test(source)) problem("В книге есть неподдерживаемые XML-сущности.");
  const inert=source.replace(/&nbsp;/g,"&#160;").replace(/(<[^>]*?)\sstyle\s*=/gi,"$1 data-book-style=");
  const doc = new DOMParser().parseFromString(inert,"application/xml");
  if (doc.getElementsByTagName("parsererror").length) problem("Повреждена разметка книги. Попробуйте другой формат.");
  return doc;
}
function textEncoding(prefix) {
  const encoding = /encoding\s*=\s*["']([^"']+)["']/i.exec(prefix)?.[1]||"utf-8";
  return new TextDecoder(encoding);
}
function decode(data) {
  return textEncoding(new TextDecoder().decode(data.subarray(0,160))).decode(data);
}
function binary64(text) {
  const src=text.replace(/\s+/g,"");
  if(src.length>64*MB) problem("Одна из иллюстраций слишком велика.");
  const raw=atob(src), data=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++) data[i]=raw.charCodeAt(i);
  return data;
}
async function readBlocks(root, chapter, getImage, maker=false, omit=new Set()) {
  let line="";
  const flush=(center,quote)=>{chapter.text(line,center,quote);line="";};
  async function walk(node,center,quote,depth) {
    if(depth>100) problem("Слишком сложная вложенность текста.");
    if(node.nodeType===3 || node.nodeType===4){line+=node.nodeValue;return;}
    if(node.nodeType!==1 || omit.has(node)) return;
    const tag=node.localName.toLowerCase(), cls=attr(node,"class");
    if(/^(script|style|nav|head|noscript|iframe|object|title|binary|audio|video|form)$/.test(tag) ||
       /\b(opener-mark|chapter-ornament|kicker-rule|footnote-backref)\b/.test(cls) ||
       attr(node,"aria-hidden")==="true" || node.hasAttribute("hidden")) return;
    if(tag==="hr" || /(?:^|\s)(?:scene-break|divider|scene-divider|separator)(?:\s|$)/.test(cls)){
      flush(center,quote);chapter.blocks.push(rule());return;
    }
    if(tag==="img" || tag==="image"){
      const src=attr(node,"src")||href(node);
      if(!src || /pdef-ornament-opener/i.test(src)) return;
      const glyph=/pdef-glyph-([0-9a-f]{2,6}(?:-[0-9a-f]{2,6})*)\.png$/i.exec(src);
      if(glyph) {
        const points=glyph[1].split("-").map(s=>parseInt(s,16));
        if(points.length<20 && points.every(n=>n<=0x10ffff)) {line+=String.fromCodePoint(...points);return;}
      }
      flush(center,quote);
      if(/pdef-ornament-divider/i.test(src)) chapter.blocks.push(rule());
      else await chapter.image(await getImage(src),attr(node,"alt"),maker);
      return;
    }
    const block=/^(p|v|br|empty-line|div|section|article|li|td|tr|subtitle|h[1-6]|figcaption|blockquote|cite|pre|poem|stanza|text-author|figure|aside)$/.test(tag);
    if(block) flush(center,quote);
    const centered=center || /text-align\s*:\s*center/i.test(attr(node,"data-book-style")) || /\b(centered|center)\b/.test(cls);
    const quoted=quote || tag==="blockquote" || tag==="cite";
    for(let child=node.firstChild;child;child=child.nextSibling) await walk(child,centered,quoted,depth+1);
    if(block) flush(centered,quoted);
  }
  await walk(root,false,false,0);
  flush(false,false);
}

// Only load entries referenced from the spine and their images.
async function epubArchive(file) {
  const fail=()=>problem("Повреждён EPUB. Выберите исходную книгу без пароля и защиты.");
  const tail=await sliceBytes(file,Math.max(0,file.size-65557));
  const end=new DataView(tail.buffer);
  let at=tail.length-22;
  while (at>=0 && end.getUint32(at,true)!==0x06054b50) at--;
  if(at<0) fail();
  const count=end.getUint16(at+10,true), size=end.getUint32(at+12,true), offset=end.getUint32(at+16,true);
  if(count>40000 || size>16*MB || offset+size>file.size) fail();
  const dir=await sliceBytes(file,offset,offset+size);
  const view=new DataView(dir.buffer), members=new Map();
  let p=0,total=0;
  for(let i=0;i<count;i++){
    if(p+46>size || view.getUint32(p,true)!==0x02014b50) fail();
    const u16=n=>view.getUint16(p+n,true), u32=n=>view.getUint32(p+n,true);
    const path=new TextDecoder().decode(dir.subarray(p+46,p+46+u16(28)));
    const entry={pos:u32(42),length:u32(20),size:u32(24),method:u16(10),crc:u32(16)};
    total+=entry.size;
    if(!path || /(^|\/)\.\.(\/|$)|^\/|[:\\\x00]/.test(path) || members.has(path) ||
        (u16(8)&1) || total>1500*MB || entry.pos+entry.length>offset) fail();
    members.set(path,entry);
    p+=46+u16(28)+u16(30)+u16(32);
  }
  let used=0;
  async function read(path) {
    const item=members.get(path);
    if(!item) problem("В EPUB нет нужного файла «"+path.slice(0,90)+"».");
    used+=item.size;
    if(used>1800*MB || item.size>48*MB || item.length>50*MB) problem("Содержимое EPUB слишком велико для обработки.");
    const head=new DataView((await sliceBytes(file,item.pos,item.pos+30)).buffer);
    if(head.getUint32(0,true)!==0x04034b50) fail();
    const start=item.pos+30+head.getUint16(26,true)+head.getUint16(28,true);
    const raw=await sliceBytes(file,start,start+item.length);
    const data=item.method===0 ? raw : item.method===8 ?
      fflate.inflateSync(raw,{out:new Uint8Array(item.size+1)}) : fail();
    if(data.length!==item.size || crc32(data)!==item.crc) fail();
    return data;
  }
  return {members,read,doc:async path=>xml(decode(await read(path)))};
}
function relative(path,link) {
  if(!link || /^(?:[a-z]+:|\/|\\)/i.test(link)) return "";
  const parts=path.split("/"); parts.pop();
  for(const bit of decodeURIComponent(link.split(/[?#]/)[0]).split("/")){
    if(bit===".."){if(!parts.length)return "";parts.pop();}
    else if(bit && bit!==".") parts.push(bit);
  }
  return parts.join("/");
}
function epubHeader(body,label) {
  const head=body.querySelector("h1,h2,h3,h4,.chapter-title");
  const kicker=body.querySelector(".kicker,.chapter-no");
  const name=body.querySelector(".chapter-name");
  const headingText=clean(head?.textContent);
  const k=heading(kicker?.textContent), h=heading(headingText), nav=heading(label);
  const number=k.number??nav.number??h.number;
  const title=clean(name?.textContent)||nav.name||h.name;
  return {number,name:title,omit:new Set([head,kicker])};
}
async function openEpub(file,warnings,report) {
  const zip=await epubArchive(file);
  const path=attr(first(await zip.doc("META-INF/container.xml"),"rootfile"),"full-path");
  const opf=await zip.doc(path), meta=first(opf,"metadata")||opf;
  const title=plain(meta,"title"), author=plain(meta,"creator");
  const items=new Map(list(opf,"item").map(n=>[attr(n,"id"),{path:relative(path,href(n)),props:attr(n,"properties"),type:attr(n,"media-type")}]));
  const entries=Array.from(items.values()), labels=new Map();
  const toc=entries.find(i=>/\bnav\b/.test(i.props))||entries.find(i=>i.type==="application/x-dtbncx+xml");
  if(toc && zip.members.has(toc.path)){
    try {
      const nav=await zip.doc(toc.path);
      for(const n of [...list(nav,"a"),...list(nav,"navPoint")]){
        const url=relative(toc.path,href(n)||attr(first(n,"content"),"src"));
        if(url && !labels.has(url)) labels.set(url,clean(n.textContent));
      }
    } catch {warnings.add("Оглавление повреждено. Использованы заголовки из текста.");}
  }
  const legacyCover=list(meta,"meta").find(n=>attr(n,"name")==="cover");
  const coverItem=entries.find(i=>/\bcover-image\b/.test(i.props))||items.get(attr(legacyCover,"content"))||
    entries.find(i=>/(^|\/)cover\.(?:png|jpe?g|webp)$/i.test(i.path));
  const cover=coverItem && zip.members.has(coverItem.path) ? picture(await zip.read(coverItem.path)) : null;
  const sections=[], spine=list(opf,"itemref");
  let i=0;
  for(const ref of spine){
    i++;
    const item=items.get(attr(ref,"idref"));
    if(!item) problem("В книге повреждён порядок чтения EPUB.");
    const src=item.path;
    if (/\bnav\b/.test(item.props) || /(^|\/)(cover|toc|nav|titlepage|title|about|translation|copyright)\.x?html?$/i.test(src)) continue;
    await report("Проверяю оглавление · "+i+" из "+spine.length,i/spine.length*0.25);
    let label=labels.get(src);
    if(!label) {
      const doc=await zip.doc(src), body=first(doc,"body")||doc.documentElement;
      const h=epubHeader(body,plain(doc,"title")===title?"":plain(doc,"title"));
      label=h.number==null ? h.name : h.number+". "+h.name;
    }
    if(service.test(label) && !/\/ch\d+\.xhtml$/i.test(src)) continue;
    sections.push({...heading(label),async read(chapter){
      const doc=await zip.doc(src),body=first(doc,"body")||doc.documentElement;
      const h=epubHeader(body,label);
      const image=async link=>{
        if(/^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(link)) return binary64(link.split(",")[1]);
        const key=relative(src,link);
        return zip.members.has(key) ? zip.read(key) : null;
      };
      await readBlocks(body,chapter,image,false,h.omit);
    }});
  }
  return {title,author,cover,sections,lang:plain(meta,"language"),description:plain(meta,"description")};
}

// Index XML byte ranges without converting hundreds of megabytes of base64 to a DOM.
// ISO-8859-1 decoding preserves one JS code unit per byte, including split UTF-8.
async function fbIndex(file,report) {
  const decoder=new TextDecoder("iso-8859-1");
  const ranges=[], binaries=new Map(), stack=[];
  let carry="",body=false,seen=false,headEnd=0,bin=null;
  for(let from=0;from<file.size;from+=MB){
    const data=carry+decoder.decode(await sliceBytes(file,from,from+MB));
    const base=from-carry.length;
    const pattern=/<(\/?)(body|section|binary)\b[^>]*>/gi;
    for(let match;(match=pattern.exec(data));){
      const [tag,close,raw]=match, type=raw.toLowerCase(), start=base+match.index, end=base+pattern.lastIndex;
      if(type==="body"){
        if(!close && !seen && !/\bname\s*=\s*['"](?:notes|comments)/i.test(tag)){
          headEnd=start;body=true;seen=true;
        } else if(close) body=false;
      } else if(type==="section" && body){
        if(!close) {
          if(stack.length) stack[stack.length-1].nested=true;
          stack.push({start});
        } else {
          const row=stack.pop();
          if(!row) problem("Повреждены разделы FB2.");
          if(!row.nested) ranges.push({...row,end});
        }
      } else if(type==="binary"){
        if(!close) bin={id:tag.match(/\bid\s*=\s*["']([^"']+)/i)?.[1],start:end};
        else if(bin?.id) {binaries.set(bin.id,{start:bin.start,end:start});bin=null;}
      }
    }
    const last=data.lastIndexOf("<");
    carry=last>data.lastIndexOf(">") ? data.slice(last) : "";
    if(carry.length>8192 || ranges.length>20000 || binaries.size>40000 || stack.length>100) problem("Слишком сложная структура FB2.");
    await report("Ищу главы и иллюстрации",(from/file.size)*0.2);
  }
  if(!seen || stack.length || bin || headEnd>8*MB || !ranges.length) problem("Не удалось прочитать FB2. Нужна книга с разделами и текстом.");
  return {headEnd,ranges,binaries};
}
async function openFb2(file,warnings,report) {
  const {headEnd,ranges,binaries}=await fbIndex(file,report);
  const header=await sliceBytes(file,0,headEnd);
  const decoder=textEncoding(new TextDecoder().decode(header.subarray(0,160)));
  const head=decoder.decode(header);
  if(!/<FictionBook\b/i.test(head)) problem("Это не книга FB2.");
  const meta=xml(head+"</FictionBook>"), info=first(meta,"title-info")||meta;
  const authorNode=first(info,"author");
  const author=authorNode ? plain(authorNode,"nickname")||["first-name","middle-name","last-name"].map(k=>plain(authorNode,k)).filter(Boolean).join(" ") : "";
  const maker=/PDFMaker/i.test(plain(meta,"program-used"));
  const getImage=async src=>{
    const range=binaries.get(src.replace(/^#/,""));
    if(!range) return null;
    if(range.end-range.start>64*MB) problem("Изображение в FB2 слишком велико.");
    return binary64(await file.slice(range.start,range.end).text());
  };
  const coverLink=href(first(first(info,"coverpage")||xml("<empty/>"),"image"));
  const cover=coverLink ? picture(await getImage(coverLink)) : null;
  const sections=[];
  const wrapper='<root xmlns:l="http://www.w3.org/1999/xlink" xmlns:xlink="http://www.w3.org/1999/xlink">';
  for (const {start,end} of ranges){
    if(end-start>24*MB) problem("Один раздел FB2 больше 24 МБ. Разделите его на главы.");
    const prefix=decoder.decode(await sliceBytes(file,start,Math.min(end,start+4096)));
    const label=clean(prefix.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.replace(/<[^>]*>/g," ").replace(/&amp;/g,"&").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&quot;/g,'"'));
    if (/^(?:о документе|оглавление|содержание|о переводе)$/i.test(label)) continue;
    sections.push({...heading(label),async read(chapter){
      const doc=xml(wrapper+decoder.decode(await sliceBytes(file,start,end))+"</root>");
      await readBlocks(first(doc,"section"),chapter,getImage,maker);
    }});
    await report("Проверяю названия глав",0.2+0.1*sections.length/ranges.length);
  }
  return {title:plain(info,"book-title"),author,cover,sections,lang:plain(info,"lang"),description:plain(info,"annotation")};
}
