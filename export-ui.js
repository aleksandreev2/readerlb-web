"use strict";

(()=>{
  const theme=value=>{
    document.documentElement.dataset.theme=value;
    $("theme").setAttribute("aria-label",value==="dark"?"Светлая тема":"Тёмная тема");
    document.querySelector('meta[name="theme-color"]').content=value==="dark"?"#10172b":"#eff3fb";
  };
  let preferred;
  try {preferred=localStorage.getItem("pereplet-theme");} catch {}
  theme(preferred || (matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"));
  $("theme").onclick=()=>{
    const value=document.documentElement.dataset.theme==="dark"?"light":"dark";
    theme(value);
    try {localStorage.setItem("pereplet-theme",value);} catch {}
  };

  const groups=["exportStart","exportOptions","exportBusy"];
  const host=window.mobileExport;
  const begin=$("startChapter"), end=$("endChapter"), choices=$("sourceBook");
  const link=$("exportFile"), bar=$("exportProgress"), submit=$("saveExport");
  const hints={
    cbz:"Для Mihon и других читалок комиксов. Страницы в исходном качестве.",
    cbr:"Комикс в контейнере RAR. Изображения сохраняются без перекодирования.",
    zip:"Архив с пронумерованными страницами и описанием ComicInfo.xml.",
    rar:"RAR с пронумерованными страницами и описанием ComicInfo.xml.",
    pdf:"Страницы с закладками и иллюстрациями.",
    epub:"Подстраивается под экран электронной книги.",
    fb2:"Книга с оглавлением для совместимых читалок.",
    txt:"Только текст в UTF-8, без обложки и иллюстраций."
  };
  let task=null, books=[], current=null, format="pdf", imageURL=null, sourceTask=null, bookTask=null;
  const hasPicker=typeof window.showDirectoryPicker==="function";
  $("pickLibrary").hidden=!hasPicker && !("webkitdirectory" in $("directoryInput"));

  function phase(id) {
    for(const group of groups) $(group).hidden=group!==id;
    document.body.classList.toggle("focused",id!=="exportStart");
  }
  function error(text="") {
    $("exportError").textContent=text;
    $("exportError").hidden=!text;
  }
  function forgetDownload() {
    if(host){error();return;}
    if(link.hasAttribute("href")) URL.revokeObjectURL(link.href);
    link.removeAttribute("href");
    link.hidden=true;
    submit.hidden=false;
    error();
  }
  function clearCover(){
    if(imageURL) URL.revokeObjectURL(imageURL);
    imageURL=null;
    $("exportCover").hidden=true;
    $("exportCover").removeAttribute("src");
  }
  function start() {
    host?.clear();
    task?.abort();
    sourceTask?.abort();
    bookTask?.abort();
    task=sourceTask=bookTask=current=null;
    clearCover();
    forgetDownload();
    books=[];
    for(const el of [choices,begin,end,$("exportWarnings")]) el?.replaceChildren();
    $("zipInput").value=$("directoryInput").value="";
    $("exportStart").classList.remove("over");
    phase("exportStart");
  }
  function mode(reverse) {
    if($("exportView").hidden===!reverse || $("fromLib").disabled) return;
    reset();
    start();
    $("importView").hidden=reverse;
    $("exportView").hidden=!reverse;
    $("fromLib").setAttribute("aria-pressed",String(reverse));
    $("toLib").setAttribute("aria-pressed",String(!reverse));
    $("heroTitle").firstChild.nodeValue=reverse?"Главы из":"Книги для";
    $("heroHint").textContent=reverse?"Сохраните скачанные новеллы или мангу из MangaLib.":"Добавьте книгу в «Загрузки» на Android прямо из браузера.";
    window.scrollTo(0,0);
  }
  $("toLib").onclick=()=>mode(false);
  $("fromLib").onclick=()=>mode(true);
  $("changeSource").onclick=start;

  function fail(reason) {
    if(reason.name==="AbortError") return;
    const denied=reason.name==="NotAllowedError" || reason.name==="SecurityError";
    error(denied?"Нет доступа к папке. Выберите её заново или откройте ZIP с книгой.":
      /[а-яё]/i.test(reason.message)?reason.message:"Не удалось прочитать книгу. Проверьте файлы и попробуйте снова.");
  }
  function warn() {
    const notes=$("exportWarnings");
    notes.replaceChildren();
    for(const text of current.warnings.slice(0,5)) {
      const p=document.createElement("p");
      p.textContent=text;
      notes.append(p);
    }
  }
  function chapterName(c){
    const multi=current.multi;
    return (multi?"Т. "+c.volume+" · ":"")+c.number+(c.name?" — "+c.name:"");
  }
  function updateSelection() {
    forgetDownload();
    const count=end.selectedIndex-begin.selectedIndex+1;
    $("selection").textContent="Выбрано глав — "+count+" из "+current.chapters.length;
    $("allChapters").disabled=count===current.chapters.length;
  }
  function all() {
    begin.selectedIndex=0;
    end.selectedIndex=current.chapters.length-1;
    updateSelection();
  }
  function setFormat(value){
    forgetDownload();
    format=value;
    for(const item of document.querySelectorAll("[data-format]")){
      item.hidden=current.manga?item.dataset.format==="txt":!["epub","pdf","fb2","txt"].includes(item.dataset.format);
      item.setAttribute("aria-pressed",String(item.dataset.format===value));
    }
    submit.textContent="Скачать "+value.toUpperCase();
    $("formatHint").textContent=current.manga&&value==="epub"?"По одной странице на экран, с оглавлением по томам и главам.":hints[value];
  }
  if(!host){
    for(const item of document.querySelectorAll("[data-format]"))
      item.onclick=()=>{if(format!==item.dataset.format) setFormat(item.dataset.format);};
    $("allChapters").onclick=all;
    begin.onchange=()=>{
      if(begin.selectedIndex>end.selectedIndex) end.selectedIndex=begin.selectedIndex;
      updateSelection();
    };
    end.onchange=()=>{
      if(end.selectedIndex<begin.selectedIndex) begin.selectedIndex=end.selectedIndex;
      updateSelection();
    };
  }
  async function selectBook(){
    bookTask?.abort();
    clearCover();
    forgetDownload();
    current=null;
    const index=choices.selectedIndex;
    const entry=books[index];
    if(!entry) return;
    const control=bookTask=new AbortController();
    $("bookDetails").hidden=true;
    $("bookStatus").hidden=false;
    phase("exportOptions");
    if(entry.load) {
      try {
        const result=await entry.load(control.signal);
        if(control.signal.aborted) return;
        books[index]=result;
      } catch(reason) {
        if(!control.signal.aborted) fail(reason);
        return;
      } finally {
        if(bookTask===control) $("bookStatus").hidden=true;
      }
    }
    bookTask=null;
    $("bookStatus").hidden=true;
    $("bookDetails").hidden=false;
    const book=current=books[index];
    $("exportTitle").textContent=book.title;
    $("exportStats").textContent=(book.author?book.author+" · ":"")+"Скачано глав — "+book.chapters.length;
    book.multi=book.chapters.some(c=>c.volume!=="1");
    if(host)host.open(book,{phase,warn,error});
    else {
      const options=document.createDocumentFragment();
      book.chapters.forEach((c,i)=>options.append(new Option(chapterName(c),String(i))));
      begin.replaceChildren(options.cloneNode(true));
      end.replaceChildren(options);
      all();
      setFormat(book.manga?"cbz":(["pdf","epub","fb2","txt"].includes(format)?format:"pdf"));
    }
    warn();
    try {
      const cover=await book.cover();
      if(book!==current || !cover) return;
      imageURL=URL.createObjectURL(new Blob([cover.data],{type:"image/"+(cover.ext==="jpg"?"jpeg":cover.ext)}));
      $("exportCover").src=imageURL;
      $("exportCover").hidden=false;
    } catch(reason) {if(current===book) fail(reason);}
  }
  choices.onchange=selectBook;

  async function loadSource(get) {
    if(task) return;
    const control=task=new AbortController();
    error();
    $("exportStatus").textContent="Ищу скачанные главы…";
    bar.removeAttribute("value");
    phase("exportBusy");
    try {
      const source=await get();
      if(control.signal.aborted) return;
      const found=await openLibrary(source,control.signal,{shelf:true,fetchCover:host?.fetchCover,manga:host&&window.indexSlug&&window.indexManga,progress(n,total) {
        if(control.signal.aborted) return;
        bar.max=total;
        bar.value=n;
        $("exportStatus").textContent="Читаю названия книг · "+n+" из "+total;
      }});
      if(control.signal.aborted) return;
      if(source!==installer.getFolder()) await installer.remember(source);
      if(control.signal.aborted) return;
      sourceTask=control;
      books=found.sort((a,b)=>a.title.localeCompare(b.title,"ru"));
      $("shelf").hidden=books.length===1;
      choices.replaceChildren(...books.map((book,i)=>new Option(book.title,String(i))));
      selectBook();
    } catch(reason) {
      if(!control.signal.aborted){phase("exportStart");fail(reason);}
    } finally {
      if(task===control) task=null;
    }
  }
  $("pickLibrary").onclick=()=>{
    if(!hasPicker) return $("directoryInput").click();
    loadSource(()=>window.showDirectoryPicker({id:"ranobelib-export",mode:"read"}));
  };
  $("readSaved").onclick=()=>loadSource(async()=>{
    const folder=installer.getFolder(), options={mode:"read"};
    if(!folder || (await folder.queryPermission(options)!=="granted" &&
                   await folder.requestPermission(options)!=="granted"))
      throw new DOMException("Нет доступа к папке.","NotAllowedError");
    return folder;
  });
  $("directoryInput").onchange=e=>{
    const files=Array.from(e.target.files);
    e.target.value="";
    if(files.length) loadSource(()=>files);
  };
  $("zipPick").onclick=()=>$("zipInput").click();
  $("zipInput").onchange=e=>{
    const file=e.target.files[0];
    e.target.value="";
    if(file) loadSource(()=>file);
  };
  $("exportDemo").onclick=()=>loadSource(async()=>(await convert(await example())).file);
  for(const event of ["dragover","dragleave","drop"]) window.addEventListener(event,e=>{
    if($("exportView").hidden || $("exportStart").hidden) return;
    $("exportStart").classList.toggle("over",event==="dragover");
    if(event==="drop") {
      const files=Array.from(e.dataTransfer.files);
      if(!files.length) return error("Перетащите ZIP или нажмите «Выбрать папку».");
      loadSource(()=>files.length===1?files[0]:files);
    }
  });

  $("stopExport").onclick=()=>{
    task?.abort();
    task=null;
    phase(current?"exportOptions":"exportStart");
  };
  if(!host)submit.onclick=async()=>{
    if(task || !current) return;
    const control=task=new AbortController();
    const chapters=current.chapters.slice(begin.selectedIndex,end.selectedIndex+1);
    const book={...current,chapters};
    const ext=format;
    forgetDownload();
    phase("exportBusy");
    bar.max=chapters.length;
    const progress=(n,total)=>{
      if(control.signal.aborted) return;
      bar.value=n;
      $("exportStatus").textContent="Создаю "+ext.toUpperCase()+" · "+n+" из "+total;
    };
    progress(0,chapters.length);
    try {
      const blob=ext==="pdf"?await exportPDF(book,progress,control.signal):await exportBook(book,ext,progress,control.signal);
      if(control.signal.aborted) return;
      const id=c=>(book.multi?"т"+c.volume+"-":"")+c.number;
      const range=chapters.length===current.chapters.length?"":
        " — "+id(chapters[0])+(chapters.length>1?"–"+id(chapters[chapters.length-1]):"");
      const safe=s=>s.replace(/[\\/:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]/g,"_");
      const title=Array.from(safe(book.title)).slice(0,64).join("").trim()||"Книга";
      link.download=title+safe(range).slice(0,36)+"."+ext;
      link.href=URL.createObjectURL(blob);
      link.textContent="Скачать "+ext.toUpperCase()+" ещё раз · "+humanSize(blob.size);
      submit.hidden=true;
      link.hidden=false;
      phase("exportOptions");
      warn();
      link.click();
    } catch(reason) {
      if(!control.signal.aborted){phase("exportOptions");fail(reason);}
    } finally {if(task===control) task=null;}
  };
})();
