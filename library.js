"use strict";

// Index ordinary downloads by metadata alone. Only an ambiguous media source
// needs one chapter's directory to tell a comic from an illustrated novel.
async function openLibrary(input, signal, {shelf=false,progress,singleBook=false,manga:hint=false,fetchCover}={}) {
  const check = () => { if (signal?.aborted) throw new DOMException("Чтение отменено", "AbortError"); };
  const fail = text => { throw new Error(text); };
  const str = value => typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  const utf8 = new TextDecoder("utf-8",{fatal:true});
  const text = data => {
    try {return utf8.decode(data);}
    catch {fail("Текст в книге повреждён или сохранён в неподдерживаемой кодировке.");}
  };
  const parse = (source,name) => {
    try {return JSON.parse(source);}
    catch {fail("Не удалось прочитать "+name+". Проверьте целостность файлов книги.");}
  };
  const limits = {metadata: 16*MB, chapter: 192*MB, image: 48*MB, text: 12*MB, files: 40000};
  const archiveName = /^v(\d+)-n(\d+(?:[.,]\d+)?)-(\d+)(?:-b(-?\d+))?\.zip$/i;
  const pageName = /^p(\d{1,9})-\d+(?:\.(?:png|jpe?g|webp|gif|avif))?$/i;
  function safePath(path) {
    const parts=path.split("/");
    if(path.length>1024 || parts.length>20 || /[\\:\x00-\x1f]/.test(path) ||
       parts.some(s=>!s || s===".." || s===".")) fail("Недопустимый путь внутри библиотеки.");
    return path;
  }
  async function bounded(getFile,limit,asBlob=false) {
    check();
    const file=await getFile();
    if(file.size>limit) fail("Файл книги превышает допустимый размер.");
    if(asBlob) return file;
    const data=await sliceBytes(file,0,file.size);
    check();
    if(data.length!==file.size) fail("Не удалось прочитать файл книги целиком.");
    return data;
  }

  // Supports stored and deflated ZIP32. Larger MangaLib chapters are indexed
  // as Blobs so page readers don't hold two chapter-sized buffers on the JS heap.
  async function indexZip(source, chapter=false) {
    const bad=()=>fail(chapter ? "Повреждён ZIP главы." : "Повреждён ZIP. Выберите архив с папкой скачанной книги.");
    const length=source.size ?? source.byteLength;
    const part=async(start,size)=>{
      check();
      if(start<0 || start+size>length) bad();
      const data=source instanceof Uint8Array ? source.subarray(start,start+size) :
        await sliceBytes(source,start,start+size);
      if(data.length!==size) bad();
      check();
      return data;
    };
    async function chapterBlob(start,packed,method,raw,crc) {
      const blobs=[], parts=[];
      let size=0, checksum=-1, buffered=0;
      const accept=block=>{
        size+=block.length;
        if(size>raw) bad();
        for(let i=0;i<block.length;i++) checksum=(checksum>>>8)^crcTable[(checksum^block[i])&255];
        if(!method || !block.length) return;
        parts.push(block);
        buffered+=block.length;
        if(buffered>=MB) {
          blobs.push(new Blob(parts));
          parts.length=buffered=0;
        }
      };
      // Android's transfer ZIP uses Deflate level 0 for nested chapter ZIPs.
      // Bound the compressed input to each inflate call even for malformed files.
      const stream=method?new fflate.Inflate(accept):null;
      for(let offset=0;offset<packed;offset+=MB) {
        const block=await part(start+offset,Math.min(MB,packed-offset));
        if(!stream) {accept(block);continue;}
        try {
          for(let i=0;i<block.length;i+=16384) {
            const chunk=block.subarray(i,i+16384);
            stream.push(chunk,offset+i+chunk.length===packed);
          }
        } catch {bad();}
      }
      if(size!==raw || ((checksum^-1)>>>0)!==crc) bad();
      if(parts.length) blobs.push(new Blob(parts));
      return method?new Blob(blobs):source.slice(start,start+packed);
    }
    const view=data=>new DataView(data.buffer,data.byteOffset,data.length);
    const tailSize=Math.min(65557,length);
    const tail=view(await part(length-tailSize,tailSize));
    let end=tailSize-22;
    while(end>=0 && (tail.getUint32(end,true)!==0x06054b50 || end+22+tail.getUint16(end+20,true)!==tailSize)) end--;
    if(end<0) bad();
    const count=tail.getUint16(end+10,true), offset=tail.getUint32(end+16,true), size=tail.getUint32(end+12,true);
    if(tail.getUint32(end+4,true) || tail.getUint16(end+8,true)!==count || count===65535 ||
       offset===0xffffffff || size===0xffffffff) fail("Многотомные ZIP и ZIP64 не поддерживаются.");
    if(count>(chapter?4096:limits.files) || size>16*MB) fail("В ZIP слишком много файлов.");
    if(offset+size!==length-tailSize+end) bad();
    const directory=await part(offset,size), dir=view(directory);
    const entries=new Map(), names=new Set();
    let pos=0,total=0;
    for(let i=0;i<count;i++){
      const p=pos;
      if(p+46>size || dir.getUint32(p,true)!==0x02014b50) bad();
      const short=n=>dir.getUint16(p+n,true), long=n=>dir.getUint32(p+n,true);
      const flags=short(8), method=short(10), crc=long(16), packed=long(20), raw=long(24), start=long(42);
      const len=short(28);
      pos+=46+len+short(30)+short(32);
      if(pos>size || !len || start+30+packed>offset || short(34)) bad();
      if((flags&0x41) || ![0,8].includes(method)) fail("Выберите обычный ZIP без пароля со сжатием Deflate или без сжатия.");
      if((long(38)>>>16&0xf000)===0xa000) fail("Ссылки на другие файлы внутри ZIP не поддерживаются.");
      const path=text(directory.subarray(p+46,p+46+len));
      const name=safePath(path.replace(/\/$/,""));
      if(names.has(name)) fail("В ZIP повторяется один и тот же путь.");
      names.add(name);
      total+=raw;
      if(total>(chapter?limits.chapter:2*1024*MB)) fail("Содержимое ZIP слишком велико. Выберите отдельную книгу.");
      if(path.endsWith("/")) continue;
      entries.set(path,async (limit,asBlob=false)=>{
        if(raw>limit || packed>limit+MB) fail("Слишком большой файл внутри ZIP.");
        const head=view(await part(start,30));
        if(head.getUint32(0,true)!==0x04034b50 || head.getUint16(6,true)!==flags ||
           head.getUint16(8,true)!==method || head.getUint16(26,true)!==len) bad();
        if(!(flags&8) && (head.getUint32(14,true)!==crc || head.getUint32(18,true)!==packed ||
            head.getUint32(22,true)!==raw)) bad();
        const dataStart=start+30+len+head.getUint16(28,true);
        if(dataStart+packed>offset || text(await part(start+30,len))!==path) bad();
        if(asBlob && raw>8*MB && source instanceof Blob)
          return chapterBlob(dataStart,packed,method,raw,crc);
        const data=await part(dataStart,packed);
        let result;
        try { result=method===0 ? data : fflate.inflateSync(data,{out:new Uint8Array(raw+1)}); }
        catch {bad();}
        if(result.length!==raw || crc32(result)!==crc) bad();
        return result;
      });
    }
    if(pos!==size) bad();
    return entries;
  }

  const folders=new Map(), previews=[];
  const titleOf=(media,leaf)=>str(media?.rusName)||str(media?.name)||str(media?.engName)||leaf;
  function add(path,load) {
    const slash=path.lastIndexOf("/"), folder=path.slice(0,slash+1), filename=path.slice(slash+1);
    if(!/^(info\.json|chapters\.json|.*\.(?:jpe?g|webp|png|gif))$/i.test(filename) && !archiveName.test(filename)) return;
    if(!folders.has(folder)) folders.set(folder,new Map());
    const files=folders.get(folder), key=filename.toLowerCase();
    if(files.has(key)) fail("В выбранной папке совпадают имена файлов. Выберите одну папку книги.");
    files.set(key,{filename,load});
  }
  let scanned=0;
  const next=()=>{
    check();
    if(++scanned>limits.files) fail("Выбрано слишком много файлов. Откройте одну папку книги.");
  };
  async function scanFolder(handle,prefix="") {
    const children=[];
    for await (const [name,entry] of handle.entries()) {
      next();
      if(name.startsWith(".")) continue;
      const path=safePath(prefix+name);
      if(entry.kind==="file") add(path,(n,asBlob)=>bounded(()=>entry.getFile(),n,asBlob));
      // Keep legacy "id--" names and accept "id-title" in any alphabet.
      else if(!singleBook && !prefix && entry.kind==="directory" && /^\d+-[-\p{L}\p{N}]/u.test(name)) {
        children.push([entry,name+"/"]);
      }
    }
    if(!folders.get(prefix)?.has("info.json")) {
      // Android's directory picker can take seconds to enumerate thousands of
      // chapter ZIPs. Show the shelf from info.json first, then open one title.
      if(shelf && children.length>1) {
        for(const [child] of children) {
          check();
          let title=child.name;
          try {
            const info=await bounded(async()=>(await child.getFileHandle("info.json")).getFile(),limits.metadata);
            title=titleOf(parse(text(info),"info.json")?.media,child.name);
          } catch(error) {
            if(error.name==="AbortError") throw error;
            // Keep the entry selectable so the full reader can explain any error.
          }
          previews.push({title,load:async signal=>(await openLibrary(child,signal,{singleBook:true,manga:hint,fetchCover}))[0]});
          progress?.(previews.length,children.length);
        }
        return;
      }
      for(const [child,path] of children) await scanFolder(child,path);
    }
  }
  check();
  if(Array.isArray(input) || input instanceof FileList) {
    for(const file of input) {
      next();
      add(safePath(file.webkitRelativePath||file.name),(n,asBlob)=>bounded(()=>file,n,asBlob));
    }
  } else if(input?.kind==="directory") {
    await scanFolder(input);
    if(previews.length) return previews;
  } else if(input instanceof Blob) {
    for(const [path,read] of await indexZip(input)) add(path,read);
  } else fail("Выберите папку book, папку скачанной книги или ZIP с её файлами.");

  const books=[];
  const issues=[];
  for(const [path,files] of folders) {
    if(!files.has("info.json") && !files.has("chapters.json")) continue;
    check();
    try {
      const load=async name=>{
        if(!files.has(name)) fail("Нет файла "+name+". Скопируйте папку книги целиком.");
        return parse(text(await files.get(name).load(limits.metadata)),name);
      };
      const media=(await load("info.json"))?.media, rows=await load("chapters.json");
      if(!media || !Array.isArray(rows)) fail("Неизвестный формат описания книги или оглавления.");
      const leaf=path.split("/").slice(-2)[0] || (input.kind==="directory"?input.name:"");
      const slugUrl=str(media.slugUrl)||leaf;
      const title=titleOf(media,leaf);
      if(!title) fail("В описании книги нет названия.");
      const authors=Array.isArray(media.authors)?media.authors:[];
      const author=[...new Set(authors.map(a=>str(a?.name??a)).filter(Boolean))].join(", ");
      const warnings=[], seenWarnings=new Set();
      const warn=message=>{
        if(!seenWarnings.has(message) && warnings.length<50) {
          warnings.push(message);
          seenWarnings.add(message);
        }
      };
      const imageUrl=typeof media.imageUrl==="string"?media.imageUrl.trim():"";
      const imageName=imageUrl.split(/[?#]/)[0].split("/").pop().toLowerCase();
      const coverKeys=new Set([imageName,"cover.jpg","cover.png","cover.jpeg","cover.webp","cover.gif"]
        .filter(name=>/\.(?:png|jpe?g|webp|gif)$/i.test(name) && files.has(name)));
      async function loadCover() {
        for(const name of coverKeys) {
          try {
            const image=pageImage(await files.get(name).load(limits.image));
            if(image) return image;
          } catch {check();}
        }
        // Only the Android host may supply this fallback. The web reader
        // never fetches URLs taken from imported metadata on its own.
        if(imageUrl && typeof fetchCover==="function") {
          try {
            const image=await fetchCover(imageUrl);
            if(image?.data instanceof Uint8Array && image.data.length<=limits.image &&
               image.ext==="jpg" && pageImage(image.data)?.ext==="jpg") return image;
          } catch {check();}
        }
        if(coverKeys.size) warn("Не удалось прочитать обложку книги.");
        return null;
      }
      let coverTask;
      async function cover() {
        check();
        // The preview and export can request the same image concurrently.
        if(!coverTask) coverTask=loadCover().then(image=>{
          if(!image) coverTask=null;
          return image;
        });
        const image=await coverTask;
        check();
        return image;
      }
      const manga=await isManga(media,files);
      const {chapters,archiveCount}=matchChapters(rows,files,warn,manga);
      if(!chapters.length) fail("В папке «"+title+"» нет скачанных глав из оглавления.");
      books.push({title,author,slugUrl,chapters,cover,warnings,archiveCount,manga});
    } catch(error) {
      if(error.name==="AbortError") throw error;
      issues.push(error.message);
    }
  }
  if(!books.length) fail(issues[0]||"Не найдена скачанная книга. Выберите папку с info.json, chapters.json и архивами глав.");
  if(issues.length) for(const book of books) book.warnings.push("Пропущено папок с ошибками: "+issues.length+". "+issues[0]);
  return books;

  async function isManga(media,files) {
    // RanobeLib novels share model="manga" with MangaLib. An explicit Android
    // source is also needed for index-only ZIPs containing empty placeholders.
    const source=str(media.sourceId);
    if(hint || source==="1") return true;
    if(source==="3" || (media.model!=="manga" && source!=="4")) return false;
    for(const {filename,load} of files.values()) {
      if(!archiveName.test(filename)) continue;
      const data=await load(limits.chapter,true);
      if(!(data.size??data.length)) break;
      const entries=await indexZip(data,true);
      return !entries.has("data.txt") && Array.from(entries.keys()).some(name=>pageName.test(name));
    }
    return false;
  }

  function matchChapters(rows,files,warn,manga) {
    if(rows.length>limits.files) fail("Слишком много записей в оглавлении.");
    const index=new Map(), used=new Set(), chapters=[];
    const key=(volume,number)=>volume+":"+number.replace(",",".");
    // Native range selection counts every matching archive, including other translations
    // and files absent from chapters.json. Sort the original case-sensitive names.
    const names=Array.from(files.values(),entry=>entry.filename).filter(name=>archiveName.test(name)).sort();
    const positions=new Map(names.map((name,i)=>[name,i]));
    for(const {filename:name,load:read} of files.values()) {
      const match=archiveName.exec(name);
      if(!match) continue;
      const [,volume,number,id,branch]=match;
      const k=key(volume,number);
      if(!index.has(k)) index.set(k,[]);
      index.get(k).push({id,branch,read,name});
    }
    const volumeOf=row=>str(row?.volume)||"1";
    const order=rows.every(row=>str(row?.itemNumber) && Number.isFinite(+row.itemNumber));
    if(order) {
      rows.sort((a,b)=>+a.itemNumber-+b.itemNumber);
      // Some catalogues restart itemNumber in each volume. Group only when
      // positions collide across volumes, preserving the order within each.
      const restarts=rows.some((row,i)=>i && +row.itemNumber===+rows[i-1].itemNumber &&
        volumeOf(row)!==volumeOf(rows[i-1]));
      if(restarts) rows.sort((a,b)=>(+volumeOf(a)||0)-(+volumeOf(b)||0));
    } else if(manga) rows.sort((a,b)=>+volumeOf(a)-+volumeOf(b) ||
      parseFloat(str(a?.number).replace(",","."))-parseFloat(str(b?.number).replace(",",".")));
    let missing=0, duplicates=0, alternatives=0;
    for(const row of rows) {
      const volume=volumeOf(row), number=str(row?.number);
      const k=key(volume,number), choices=index.get(k);
      if(!choices){missing++;continue;}
      if(used.has(k)){duplicates++;continue;}
      const id=str(row.id), branches=Array.isArray(row.branches)?row.branches:[];
      const branchIds=new Set(branches.map(b=>str(b?.branchId)));
      const ids=new Set(branches.map(b=>str(b?.id)));
      // A downloaded branch can keep an older archive ID after metadata updates.
      const score=c=>(c.id===id?8:ids.has(c.id)?4:0)+(c.branch ? (branchIds.has(c.branch)?2:0):1);
      const best=choices.reduce((a,b)=>score(a)>=score(b)?a:b);
      if(choices.length>1) alternatives++;
      used.add(k);
      const chapter={volume,number,name:str(row.name),id:best.id,branch:best.branch||"",
        archiveName:best.name,archiveIndex:positions.get(best.name)};
      const label="Том "+volume+", глава "+number+". ";
      if(manga) {
        chapter.pages=async function*(){
          check();
          try {
            const zip=await indexZip(await best.read(limits.chapter,true),true);
            yield* readPages(zip,message=>warn(label+message));
          } catch(error) {
            if(error.name==="AbortError") throw error;
            fail(label+error.message);
          }
        };
        chapter.read=async()=>{
          const blocks=[];
          for await(const image of chapter.pages()) blocks.push({type:"image",image});
          return blocks;
        };
      } else chapter.read=async()=>{
        check();
        try {
          const zip=await indexZip(await best.read(limits.chapter),true);
          return await readDocument(zip,warn);
        } catch(error) {
          if(error.name==="AbortError") throw error;
          fail(label+error.message);
        }
      };
      chapters.push(chapter);
    }
    if(missing) warn("В оглавлении есть главы без файлов ("+missing+"). В книгу войдут только скачанные.");
    if(duplicates) warn("Повторные записи оглавления пропущены ("+duplicates+").");
    if(alternatives) warn("Для глав с несколькими переводами выбран один архив по данным оглавления ("+alternatives+").");
    return {chapters,archiveCount:names.length};
  }

  function pageImage(data) {
    // AVIF starts with a box length, often including leading zero bytes.
    if(data.length>=16 && String.fromCharCode(...data.subarray(4,8))==="ftyp") {
      const end=new DataView(data.buffer,data.byteOffset,4).getUint32(0);
      if(end<16 || end>data.length) return null;
      for(let i=8;i<=Math.min(end,256)-4;i+=4) {
        if(i!==12 && /^avi[fs]$/.test(String.fromCharCode(...data.subarray(i,i+4))))
          return {data,ext:"avif"};
      }
    }
    const image=picture(data);
    if(!image) return null;
    if(image.ext==="jpg" && (data.length<16 || data[data.length-2]!==255 || data[data.length-1]!==217)) return null;
    if(image.ext==="png" && (data.length<45 || String.fromCharCode(...data.subarray(-8,-4))!=="IEND")) return null;
    if(image.ext==="webp" && (data.length<20 ||
        new DataView(data.buffer,data.byteOffset+4,4).getUint32(0,true)+8>data.length)) return null;
    if(image.ext==="gif" && data.length<14) return null;
    return image;
  }

  async function* readPages(zip,warn) {
    const pages=[];
    for(const [name,load] of zip) {
      const match=pageName.exec(name);
      if(match) pages.push({number:+match[1],load});
    }
    pages.sort((a,b)=>a.number-b.number);
    if(!pages.length) fail("В ZIP главы нет страниц манги.");
    let next=pages[0].number===0?0:1;
    const gaps=[];
    for(const {number} of pages) {
      if(number<next) fail("Несколько файлов страницы "+number+". Проверьте архив главы.");
      if(number>next) gaps.push(next===number-1?String(next):next+"–"+(number-1));
      next=number+1;
    }
    if(gaps.length) warn("В архиве нет страниц "+gaps.slice(0,8).join(", ")+(gaps.length>8?" и других.":"."));
    let count=0;
    for(const {number,load} of pages) {
      check();
      const data=await load(limits.image);
      let image=pageImage(data);
      if(!image && data[0]===0) {
        // Some downloads prepend zero padding to an otherwise intact JPEG.
        // Never cut past arbitrary bytes or look for embedded thumbnails.
        let start=1;
        while(start<data.length && data[start]===0) start++;
        image=pageImage(data.subarray(start));
        if(image) warn("Страница "+number+" восстановлена после пропуска нулевых байтов.");
      }
      if(!image) {
        warn("Страница "+number+" повреждена или имеет неизвестный формат и пропущена.");
        continue;
      }
      count++;
      yield {...image,number};
    }
    if(!count) fail("Нет доступных изображений. Скачайте главу ещё раз.");
  }

  async function readDocument(zip,warn) {
    const data=zip.get("data.txt");
    if(!data) fail("В архиве главы нет data.txt.");
    const source=text(await data(limits.text)).trim();
    const blocks=[], images=new Map(), cache=new Map();
    for(const [name,load] of zip) {
      if(!/\.(jpe?g|gif|png|webp)$/i.test(name)) continue;
      const leaf=name.split("/").pop().toLowerCase();
      images.set(leaf,load);
      images.set(leaf.replace(/\.[^.]+$/,""),load);
    }
    let line="", runs=null, count=0;
    // Plain paragraphs only need a string. Create runs lazily at the first emphasis.
    function append(value,bold,italic) {
      if(!value)return;
      if(bold||italic||runs){
        if(!runs)runs=line?[{text:line}]:[];
        runs.push({text:value,bold,italic});
      }
      line+=value;
    }
    function cleanRuns(parts) {
      const result=[];
      let space=false;
      for(const part of parts) {
        const text=clean(part.text);
        if(text){
          if(result.length && (space || /^\s/.test(part.text)))result.push({text:" "});
          result.push({...part,text});
        }
        space=/\s$/.test(part.text);
      }
      return result;
    }
    function emit(format) {
      const value=clean(line), parts=runs;
      line="";runs=null;
      if(!value) return;
      if(/^(?:\*\s*){3,}$/.test(value)) blocks.push({type:"rule"});
      else if(parts) blocks.push({...format,text:value,runs:cleanRuns(parts)});
      else blocks.push({...format,text:value});
    }
    async function addImage(ref) {
      check();
      const leaf=str(ref).split(/[?#]/)[0].split("/").pop().toLowerCase();
      const load=images.get(leaf)||images.get(leaf.replace(/\.[^.]+$/,""));
      if(load && !cache.has(load)) cache.set(load,picture(await load(limits.image)));
      const img=cache.get(load);
      if(img) blocks.push({type:"image",image:img});
      else warn("Некоторых иллюстраций нет на устройстве или их формат не поддерживается.");
    }
    function guard(depth) {
      if(depth>80 || ++count>200000) fail("Слишком сложная разметка главы.");
      check();
    }
    async function html(node,format,depth=0) {
      guard(depth);
      if(node.nodeType===3) {append(node.nodeValue,format.bold,format.italic);return;}
      const tag=node.localName;
      if(/^(style|link|script|template|noscript|iframe|object|audio|video|form|head|svg|math)$/.test(tag)) return;
      if(tag==="img") {
        emit(format);
        await addImage(["src","data-src","data-original","data-image"].map(k=>node.getAttribute(k)).find(Boolean));
        return;
      }
      if(tag==="hr"){emit(format);blocks.push({type:"rule"});return;}
      const boundary=/^(p|br|div|blockquote|center|h[1-6]|li|tr|td|figure|figcaption|pre|section|article)$/.test(tag);
      if(boundary) emit(format);
      const next={...format};
      if(tag==="strong"||tag==="b") next.bold=true;
      if(tag==="em"||tag==="i") next.italic=true;
      if(tag==="blockquote") next.type="quote";
      if(/^h[1-6]$/.test(tag)) next.type="heading";
      if(tag==="center" || node.getAttribute?.("align")==="center" ||
          /text-align\s*:\s*center/i.test(node.getAttribute?.("style")||"")) next.center=true;
      for(const child of node.childNodes) await html(child,next,depth+1);
      if(boundary) emit(next);
    }
    async function nodeJson(node,format,depth=0) {
      guard(depth);
      if(!node || typeof node!=="object") return;
      const {type,attrs,content}=node;
      if(type==="text") {
        if(typeof node.text!=="string")return;
        let bold=false,italic=false;
        if(Array.isArray(node.marks))for(const mark of node.marks){
          if(mark?.type==="strong"||mark?.type==="bold")bold=true;
          if(mark?.type==="em"||mark?.type==="italic")italic=true;
        }
        append(node.text,bold,italic);
        return;
      }
      if(type==="hardBreak") {emit(format);return;}
      if(type==="horizontalRule"){emit(format);blocks.push({type:"rule"});return;}
      if(type==="image"){
        emit(format);
        const refs=Array.isArray(attrs?.images)?attrs.images:[attrs];
        for(const ref of refs) await addImage(ref?.image||ref?.src||ref);
        return;
      }
      const next={...format};
      if(type==="blockquote") next.type="quote";
      if(type==="heading") next.type="heading";
      if(attrs?.textAlign==="center") next.center=true;
      const boundary=/^(heading|paragraph|blockquote|listItem|codeBlock|tableCell)$/.test(type);
      if(boundary) emit(format);
      if(Array.isArray(content)) for(const child of content) await nodeJson(child,next,depth+1);
      if(boundary) emit(next);
    }
    // A system message such as [Система] or a line of dialogue can start plain text.
    // Still report damaged structured documents instead of printing their JSON as prose.
    let doc=source;
    if(/^(?:\{|\[\s*(?:\{|\]$))/.test(source))doc=parse(source,"data.txt");
    else if(source.startsWith('"')){
      try{doc=JSON.parse(source);}catch{/* Plain quoted dialogue. */}
    }
    const body=typeof doc?.content==="string"?doc.content:doc;
    const base={type:"paragraph"};
    if(typeof body==="string") {
      if(body.trim().startsWith("<")){
        // Template contents stay inert, including external images and scripts.
        const template=document.implementation.createHTMLDocument("").createElement("template");
        template.innerHTML=body;
        await html(template.content,base);
      } else {
        for(const part of body.split(/\r?\n/)){line=part;emit(base);}
      }
    } else await nodeJson(Array.isArray(body)?{content:body}:body,base);
    emit(base);
    if(!blocks.some(b=>b.type!=="rule")) fail("Нет доступного текста или иллюстраций.");
    return blocks;
  }
}
