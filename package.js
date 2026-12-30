"use strict";

const bytes = s => new TextEncoder().encode(s);
const json = obj => bytes(JSON.stringify(obj));
const clean = s => (s || "").replace(/\s+/g, " ").trim();
const MB = 1024 * 1024;
const problem = message => { throw new Error(message); };
const paragraph = (text, center = false) => ({
  type: "paragraph", ...(center ? {attrs:{textAlign:"center"}} : {}),
  content: [{type:"text",text}]
});
const rule = () => ({type:"horizontalRule"});
const crcTable = Uint32Array.from({length:256}, (_, n) => {
  for (let k=0; k<8; k++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
  return n;
});
function crc32(data) {
  let n = -1;
  for (let i=0; i<data.length; i++) n = (n >>> 8) ^ crcTable[(n ^ data[i]) & 255];
  return (n ^ -1) >>> 0;
}

// Java's ZipInputStream needs the CRC and sizes up front for stored entries.
// Keep each finished chapter as a Blob instead of joining large image buffers.
class StoredZip {
  parts = [];
  directory = [];
  size = 0;
  directorySize = 0;
  flushed = 0;
  constructor(sink) {
    this.sink=sink;
  }
  add(name, data, crc) {
    const path = bytes(name);
    // Reserve both headers and the end record before writing any part of an
    // entry. The all-ones values are reserved for ZIP64.
    if(this.sink) {
      const total=this.size+data.size+30+path.length+this.directorySize+46+path.length+22;
      if(total>0xfffffffe || this.directory.length>=65534 || path.length>65535)
        problem("Превышен предел ZIP32. Сохраните книгу по томам или главам.");
    }
    const header = new Uint8Array(30 + path.length);
    const h = new DataView(header.buffer);
    h.setUint32(0, 0x04034b50, true);
    h.setUint16(4, 20, true);
    h.setUint16(6, 2048, true);
    h.setUint16(12, 33, true);
    h.setUint32(14, crc, true);
    h.setUint32(18, data.size, true);
    h.setUint32(22, data.size, true);
    h.setUint16(26, path.length, true);
    header.set(path, 30);
    const central = new Uint8Array(46 + path.length);
    const c = new DataView(central.buffer);
    c.setUint32(0, 0x02014b50, true);
    c.setUint16(4, 20, true);
    central.set(header.subarray(4,30), 6);
    c.setUint32(42, this.size, true);
    central.set(path, 46);
    this.directory.push(central);
    this.directorySize+=central.length;
    this.parts.push(header,data);
    this.size += header.length + data.size;
    if (!this.sink && this.size > 1500 * MB) problem("Пакет слишком большой. Разделите книгу на тома.");
  }
  // Streaming callers drain after each page. Only the small central records
  // survive a drain. Never queue a second write until the sink accepts the first.
  async flush(end) {
    if(!this.sink || (!end && this.size-this.flushed<MB)) return;
    const batch=new Blob(end?[...this.parts,...this.directory,end]:this.parts);
    this.parts=[];
    for(let i=0;i<batch.size;i+=MB) {
      const chunk=batch.slice(i,i+MB);
      await this.sink(chunk);
      this.flushed+=chunk.size;
    }
    if(end) return {size:this.flushed,streamed:true};
  }
  finish() {
    const end = new Uint8Array(22);
    const view = new DataView(end.buffer);
    view.setUint32(0, 0x06054b50, true);
    for (const offset of [8,10]) view.setUint16(offset, this.directory.length, true);
    view.setUint32(12, this.directorySize, true);
    view.setUint32(16, this.size, true);
    if(this.sink) return this.flush(end);
    return new Blob([...this.parts,...this.directory,end],{type:"application/zip"});
  }
}

async function idFor(text) {
  if (!crypto.subtle) problem("Откройте конвертер через HTTPS или на localhost для создания идентификатора книги.");
  const hash = await crypto.subtle.digest("SHA-256", bytes(text));
  return new DataView(hash).getUint32(0) & 0x7fffffff;
}
function slugify(title) {
  const from = "абвгдеёжзийклмнопрстуфхцчшщъыьэюя";
  const to = "a b v g d e e zh z i y k l m n o p r s t u f h c ch sh sch  y  e yu ya".split(" ");
  return Array.from(title.toLowerCase(), c => from.includes(c) ? to[from.indexOf(c)] :
    /[a-z0-9]/.test(c) ? c : "-").join("").replace(/-+/g,"-").replace(/^-|-$/g,"").slice(0,90);
}
function heading(label) {
  const text = clean(label);
  const match = text.match(/^(?:(?:том|vol\.?)\s*\d+\s*[.:—-]?\s*)?(?:(?:глава|гл\.?|chapter|ch\.?)\s*№?\s*)?(\d{1,9}(?:[.,]\d{1,6})?)(?=$|[\s.:)—–-])[\s.:)—–-]*(.*)$/iu);
  return match ? {number:String(Number(match[1].replace(",","."))), name:match[2]} : {number:null,name:text};
}
function assignNumbers(sections,warnings) {
  const reserved = new Set();
  let duplicates=0, last=-1, order=false;
  for (const item of sections) {
    if (item.number == null) continue;
    if (reserved.has(item.number)) {
      item.name = [item.number,item.name].filter(Boolean).join(". ");
      item.number = null;
      duplicates++;
    } else {
      if (+item.number < last) order = true;
      last = +item.number;
      reserved.add(item.number);
    }
  }
  if (duplicates) warnings.add("Повторы номеров ("+duplicates+") сохранены как отдельные главы.");
  if (order) warnings.add("Главы в файле шли не по порядку. В пакете они отсортированы по номеру.");
  const anchors = sections.filter(s => s.number != null);
  if (!anchors.length) warnings.add("В книге нет номеров глав. Разделы пронумерованы по порядку.");
  let prev=-1;
  for (let i=0; i<sections.length;) {
    if (sections[i].number !== null) {prev=+sections[i++].number;continue;}
    let end=i;
    while (end<sections.length && sections[end].number===null) end++;
    const count = end-i;
    const next = end===sections.length ? Infinity : +sections[end].number;
    let base=prev;
    if (prev===-1) base=next===Infinity ? 0 : Math.max(-1, next-count-1);
    let step=1;
    if (next <= base+count || (prev>=0 && next===Infinity && duplicates)) {
      if (base<0) base=0;
      step=0.1;
      while (step*count>=next-base && next>base && step>1e-7) step/=10;
    }
    for (let k=1; i<end; i++,k++) {
      let n=+(base + step*k).toFixed(8);
      while (reserved.has(String(n))) n=+(n+step).toFixed(8);
      sections[i].number=String(n);
      reserved.add(String(n));
    }
  }
  sections.sort((a,b)=>+a.number-+b.number);
  const gaps=[];
  for(let i=1;i<sections.length;i++){
    const lo=Math.floor(+sections[i-1].number)+1, hi=Math.ceil(+sections[i].number)-1;
    if(lo<=hi) gaps.push(lo===hi ? lo : lo+"–"+hi);
  }
  if (gaps.length) warnings.add("В исходнике не найдены номера "+gaps.slice(0,8).join(", ")+(gaps.length>8?" и другие.":"."));
}
function picture(data) {
  if (!data || !data.length) return null;
  const sig = String.fromCharCode(...data.subarray(0,12));
  const ext = sig.startsWith("\x89PNG\r\n\x1a\n") ? "png" : sig.startsWith("\xff\xd8\xff") ? "jpg" :
    sig.startsWith("GIF8") ? "gif" : sig.startsWith("RIFF") && sig.endsWith("WEBP") ? "webp" : "";
  return ext ? {data,ext} : null;
}
class Chapter {
  constructor(warnings) {
    this.warnings=warnings;
    this.blocks=[];
    this.files={};
    this.imageCount=0;
    this.size=0;
  }
  text(str,center=false,quote=false) {
    const text=clean(str);
    if(!text) return;
    if (/^(?:\*\s*){3,}$/.test(text)) {this.blocks.push(rule());return;}
    const block=paragraph(text,center);
    this.blocks.push(quote ? {type:"blockquote",content:[block]} : block);
  }
  async image(source,alt="",isMaker=false) {
    const img=picture(source);
    if (!img) {
      this.warnings.add("Часть иллюстраций недоступна или имеет неподдерживаемый формат.");
      if (alt) this.text(alt,true);
      return;
    }
    if (isMaker && img.ext==="png" && source.length>=24) {
      const view=new DataView(source.buffer,source.byteOffset,source.length);
      const width=view.getUint32(16), height=view.getUint32(20);
      if (width===1000 && height===280) return;
      if (width===1000 && height===160) { this.blocks.push(rule());return; }
    }
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256",source));
    hash[6]=(hash[6]&15)|64;
    hash[8]=(hash[8]&63)|128;
    const id=Array.from(hash.subarray(0,16),(v,i)=>([4,6,8,10].includes(i)?"-":"")+v.toString(16).padStart(2,"0")).join("");
    const key=id+"."+img.ext;
    if (!this.files[key]) {
      this.size+=source.length;
      if (this.size>180*MB) problem("В одной главе больше 180 МБ иллюстраций. Разделите её на части.");
      this.files[key]=[source,{level:0}];
    }
    this.imageCount++;
    this.blocks.push({type:"image",attrs:{description:clean(alt)||null,images:[{image:id}]}});
  }
  zip() {
    this.files["data.txt"]=json({type:"doc",content:this.blocks});
    return fflate.zipSync(this.files,{level:5});
  }
}

function infoJson(book,title,id,slug,slugUrl,cover,count,time) {
  const tag=(title,id)=>({title,id,tag:null});
  const url=cover ? "file:///storage/emulated/0/Android/data/ru.libappc/files/book/"+slugUrl+"/"+cover : "";
  const country=({zh:"Китай",ko:"Корея",ja:"Япония"})[book.lang?.split("-")[0]]||"Другое";
  const author=clean(book.author);
  return {version:1,writeTime:time,media:{
    id,name:title,rusName:title,engName:title,otherNames:[],slug,slugUrl,
    imageUrl:url,backgroundUrl:url,model:"manga",sourceId:"3",
    ageRestriction:tag("Не указано","0"),type:tag(country,"0"),
    summary:clean(book.description).slice(0,1800)||"Локальная книга.",
    closeView:0,closeComments:0,releaseDate:"",views:"0",rating:{first:"0.00",second:"0",third:0},
    genres:[],tags:[],authors:author && author!==title && author!=="Автор не указан"?[{name:author.slice(0,300)}]:[],
    artists:[],uploadedCount:count,status:tag("Не указано","0"),scanlateStatus:tag("Не указано","0"),format:[tag("Веб","6")]
  }};
}
async function convert(file,progress=()=>{},signal) {
  const kind=file.name.split(".").pop().toLowerCase();
  if (!["epub","pdf","fb2"].includes(kind)) problem("Выберите книгу в формате EPUB, FB2 или PDF.");
  if (file.size>512*MB) problem("Выберите книгу размером до 512 МБ.");
  if (!file.size || !(await file.slice(0,1).arrayBuffer()).byteLength)
    problem("Браузер не смог прочитать файл. Сократите имя книги или скопируйте её в «Загрузки» и попробуйте снова.");
  const warnings=new Set(), chapters=[], ids=new Set(), zip=new StoredZip(), transfer=new StoredZip();
  const check=()=>{if(signal?.aborted) throw new DOMException("Отменено","AbortError");};
  let updated=0;
  const report=async (message,fraction=0)=>{
    check();
    if (performance.now()-updated>90 || !fraction) {
      progress(message,fraction);
      await new Promise(r=>setTimeout(r,0));
      updated=performance.now();
      check();
    }
  };
  await report("Читаю книгу");
  const book=await ({epub:openEpub,fb2:openFb2,pdf:openPdf})[kind](file,warnings,report);
  try {
    const title=clean(book.title||file.name.replace(/\.[^.]+$/,"").replace(/_/g," ")).slice(0,500);
    if(!title) problem("Не удалось определить название книги.");
    const mediaId=900000000+(await idFor(title.toLowerCase()))%90000000;
    const slug=slugify(title)||"local-book-"+mediaId;
    const slugUrl=mediaId+"--"+slug;
    const files=[];
    function add(name,data) {
      const blob=new Blob([data]), crc=crc32(data);
      // Direct installation uses the same immutable blobs, without unpacking a ZIP.
      files.push({name,blob});
      // Xiaomi's "Extract to" creates a folder using the archive's basename.
      zip.add(name,blob,crc);
      transfer.add("book/"+slugUrl+"/"+name,blob,crc);
    }
    const time=Date.now();
    const cover=book.cover?"cover."+book.cover.ext:"";
    if(cover) add(cover,book.cover.data);
    const sections=book.sections;
    if(!sections.length || sections.length>19996) problem("Не удалось выделить главы. Проверьте оглавление книги.");
    assignNumbers(sections,warnings);
    let images=0;
    for (const section of sections) {
      check();
      const {number,name}=section;
      const chapter=new Chapter(warnings);
      await section.read(chapter);
      if(!chapter.blocks.some(b=>b.type!=="horizontalRule")){
        warnings.add("Пустой раздел пропущен. Номер "+number+".");
        continue;
      }
      images+=chapter.imageCount;
      let id=await idFor(mediaId+":"+number)||1;
      while(ids.has(id)) id=id===2147483647 ? 1 : id+1;
      ids.add(id);
      add("v1-n"+number+"-"+id+".zip",chapter.zip());
      const branch={id,branchId:-1,dateMillis:time+chapters.length,teams:[],user:{id:0,username:"ReaderLB"},notify:false};
      chapters.push({id,volume:"1",number,name:name||"",itemNumber:chapters.length+1,
        branches:[branch],withBranches:false,totalBranchesSize:1});
      await report("Собираю главы · "+chapters.length+" из "+sections.length,chapters.length/sections.length);
    }
    if(!chapters.length) problem("Текст не найден. Для сканов PDF сначала понадобится распознавание текста.");
    const chapterCount=chapters.length, firstChapter=chapters[0].number, lastChapter=chapters[chapterCount-1].number;
    const manifest={format:"readerlb-local-title",version:1,title,slugUrl,chapterCount,firstChapter,lastChapter};
    add("chapters.json",json(chapters));
    // RanobeLib should only see the title after all chapter files are ready.
    add("info.json",json(infoJson(book,title,mediaId,slug,slugUrl,cover,chapterCount,time)));
    const manifestBytes=json(manifest);
    transfer.add("readerlb-transfer.json",new Blob([manifestBytes]),crc32(manifestBytes));
    const filename=Array.from(title.replace(/[\\/:*?"<>|\x00-\x1f]/g,"_")).slice(0,60).join("")+".readerlb.zip";
    const fileOptions={type:"application/zip"};
    return {files,file:new File([zip.finish()],slugUrl+".zip",fileOptions),
      portable:new File([transfer.finish()],filename,fileOptions),manifest,images,chapters,warnings:[...warnings],cover:book.cover};
  } finally {await book.close?.();}
}
