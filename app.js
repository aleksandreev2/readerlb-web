"use strict";

const $=id=>document.getElementById(id);
const installer=makeInstaller($);
function show(id) {
  for(const name of ["welcome","busy","result"]) $(name).hidden=name!==id;
  if(!$("importView").hidden) document.body.classList.toggle("focused",id!=="welcome");
}
let active=null, output=null, preview=null;
const humanSize=size=>size<1048576 ? Math.max(1,Math.round(size/1024))+" КБ" :
  (size/1048576).toLocaleString("ru",{maximumFractionDigits:1})+" МБ";

function reset(){
  installer.reset();
  active?.abort();
  active=null;
  if(output) {
    URL.revokeObjectURL($("download").href);
    URL.revokeObjectURL($("transfer").href);
  }
  if(preview) URL.revokeObjectURL(preview);
  preview=null;
  output=null;
  $("file").value="";
  $("chapters").textContent="";
  for(const details of document.querySelectorAll("#result details")) details.open=false;
  $("contents").ontoggle=null;
  $("download").removeAttribute("href");
  $("cover").removeAttribute("src");
  $("error").hidden=true;
  show("welcome");
}
function message(text) {
  $("error").hidden=false;
  $("error").textContent=text;
}
function ready(result) {
  installer.prepare(result);
  output=result.portable;
  const m=result.manifest;
  $("title").textContent=m.title;
  $("stats").textContent=(m.chapterCount===1 ? "Глава "+m.firstChapter :
    "Главы "+m.firstChapter+"–"+m.lastChapter+" · Всего "+m.chapterCount)+
      (result.images?" · Иллюстраций "+result.images:"");
  $("cover").hidden=!result.cover;
  if(result.cover) {
    preview=URL.createObjectURL(new Blob([result.cover.data],{type:"image/"+result.cover.ext}));
    $("cover").src=preview;
  }
  $("notes").textContent="";
  for(const warning of result.warnings.slice(0,8)) {
    const p=document.createElement("p");
    p.textContent=warning;
    $("notes").append(p);
  }
  $("contents").ontoggle=()=>{
    if(!$("contents").open || $("chapters").childElementCount) return;
    for(const c of result.chapters) {
      const li=document.createElement("li");
      li.textContent="Глава "+c.number+(c.name?" · "+c.name:"");
      $("chapters").append(li);
    }
  };
  $("folder").textContent=m.slugUrl;
  $("archiveNumber").textContent=m.slugUrl.split("--")[0];
  $("bookPicker").hidden=typeof window.showDirectoryPicker!=="function";
  $("pickerHint").textContent="";
  $("noExplorer").hidden=location.hash!=="#noExplorer";
  $("download").download=result.file.name;
  $("download").href=URL.createObjectURL(result.file);
  $("download").textContent="Скачать ZIP · "+humanSize(result.file.size);
  $("transfer").download=output.name;
  $("transfer").href=URL.createObjectURL(output);
  const canShare=navigator.share && navigator.canShare?.({files:[output]});
  $("share").hidden=!canShare;
  $("next").textContent=canShare?
    "Выберите ReaderLB в меню «Поделиться» и подтвердите импорт. Если его нет в списке, скачайте пакет и откройте его в ReaderLB.":
    "В ReaderLB нажмите «Добавить новеллу» и выберите файл .readerlb.zip.";
  show("result");
}
async function processBook(file) {
  if(!file || active) return;
  reset();
  const controller=active=new AbortController();
  $("filename").textContent=file.name;
  $("bar").value=0;
  $("status").textContent="Читаю книгу";
  show("busy");
  try {
    const result=await convert(file,(text,value)=>{
      if(active!==controller)return;
      $("status").textContent=text;
      $("bar").value=value;
    },controller.signal);
    if(!controller.signal.aborted) ready(result);
  } catch(error) {
    if(!controller.signal.aborted) {
      console.error(error);
      reset();
      message(/[а-яё]/i.test(error.message) ? error.message : "Не удалось открыть книгу. Проверьте файл или попробуйте другой формат.");
    }
  } finally {if(active===controller)active=null;}
}
$("pick").onclick=()=>$("file").click();
$("file").onchange=e=>processBook(e.target.files[0]);
$("drop").onclick=e=>{if(!e.target.closest("button,input")) $("file").click();};
for(const t of ["dragover","drop","dragleave"]) window.addEventListener(t,e=>{
  e.preventDefault();
  if($("importView").hidden) return;
  $("drop").classList.toggle("over", t==="dragover");
  if(t==="drop" && !$("welcome").hidden) {
    if(e.dataTransfer.files.length!==1) message("Выберите одну книгу.");
    else processBook(e.dataTransfer.files[0]);
  }
});
$("share").onclick=async()=>{
  try {await navigator.share({files:[output]});}
  catch(error){if(error.name!=="AbortError") $("next").textContent="Браузер не смог передать ZIP. Скачайте пакет и откройте через «Добавить новеллу» в ReaderLB.";}
};
$("cancel").onclick=$("again").onclick=()=>{reset();$("pick").focus();};
$("help").onclick=()=>$("guide").showModal();
$("blocked").onclick=$("exportBlocked").onclick=()=>$("accessGuide").showModal();
$("closeAccess").onclick=()=>$("accessGuide").close();
// Chrome can launch Xiaomi's file manager. The app decides which folder to show.
if(/Android/i.test(navigator.userAgent) && /^https?:$/.test(location.protocol)){
  const fallback=new URL("#noExplorer",location.href);
  $("xiaomi").href="intent://fe.miui.com/open?path=/storage/emulated/0/"+$("path").textContent+
    "#Intent;scheme=fe;package=com.mi.android.globalFileexplorer;S.browser_fallback_url="+
    encodeURIComponent(fallback.href)+";end";
  $("xiaomi").hidden=false;
  window.addEventListener("hashchange",()=>{
    if(location.hash==="#noExplorer") $("noExplorer").hidden=false;
  });
}
// startIn is only a hint. Keep the selected handle in this tab, never read or write files.
let bookFolder;
$("openBook").onclick=async()=>{
  try {
    const options={id:"ranobelib-book",mode:"read"};
    if(bookFolder) options.startIn=bookFolder;
    const chosen=await window.showDirectoryPicker(options);
    if(chosen.name!=="book"){
      $("pickerHint").textContent="Выберите именно book внутри Android/data/ru.libappc/files.";
      return;
    }
    bookFolder=chosen;
    $("openBook").textContent="Снова открыть выбор папки";
    $("pickerHint").textContent="Папка book выбрана. Для распаковки откройте ZIP в проводнике.";
  } catch(error) {
    $("pickerHint").textContent=error.name==="AbortError" ?
      "Для установки достаточно открыть ZIP в проводнике и выбрать «Извлечь в…»." :
      "Браузер не открыл папку. Скопируйте путь и перейдите по нему в проводнике.";
  }
};
$("copy").onclick=async()=>{
  try {
    await navigator.clipboard.writeText($("path").textContent);
    $("copyLabel").textContent="Скопировано";
  } catch {
    const range=document.createRange();
    range.selectNodeContents($("path"));
    const selection=getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    $("copyLabel").textContent="Выделено";
  }
  setTimeout(()=>$("copyLabel").textContent="Копировать",2200);
};
$("close").onclick=()=>$("guide").close();
$("guide").onclick=e=>{if(e.target===$("guide") && !e.target.matches(":hover")) $("guide").close();};

// A complete tiny book for trying the same import path without a personal file.
async function example() {
  const canvas=document.createElement("canvas");
  canvas.width=480; canvas.height=720;
  const ctx=canvas.getContext("2d");
  ctx.fillStyle="#15376a";ctx.fillRect(0,0,480,720);
  ctx.fillStyle="#ffca69";ctx.beginPath();ctx.arc(240,340,132,0,Math.PI*2);ctx.fill();
  ctx.fillStyle="#fff";ctx.textAlign="center";ctx.font="bold 49px Georgia, serif";
  ctx.fillText("Третий маяк",240,117);
  ctx.beginPath();ctx.moveTo(220,319);ctx.lineTo(260,319);ctx.lineTo(283,555);ctx.lineTo(197,555);ctx.fill();
  ctx.fillStyle="#ed6848";ctx.fillRect(212,298,56,26);ctx.fillRect(213,381,54,32);
  ctx.beginPath();ctx.moveTo(202,297);ctx.lineTo(240,260);ctx.lineTo(278,297);ctx.fill();
  for(let i=0;i<6;i++){
    ctx.fillStyle=["#3776ab","#21568e","#122a54"][i%3];
    ctx.beginPath();ctx.moveTo(0,720);
    for(let x=0;x<=480;x+=4)ctx.lineTo(x,500+32*i+17*Math.sin(x/57+i));
    ctx.lineTo(480,720);ctx.fill();
  }
  const pic=binary64(canvas.toDataURL().split(",")[1]);
  const data=fflate.zipSync({
    "mimetype":bytes("application/epub+zip"),
    "META-INF/container.xml":bytes('<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>'),
    "book.opf":bytes('<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Третий маяк · Проверка ReaderLB</dc:title><dc:language>ru</dc:language></metadata><manifest><item id="a" href="one.xhtml"/><item id="b" href="two.xhtml"/><item id="pic" properties="cover-image" href="light.png"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>'),
    "one.xhtml":bytes('<html><body><h1>Глава 1. Свет в тумане</h1><p>На нашей карте было два маяка. В ту ночь я насчитал три.</p><p>Третий мигал медленно, будто ждал ответа. Я достал из рюкзака фонарь и повторил сигнал.</p><img src="light.png" alt="Маяк у моря"/></body></html>'),
    "two.xhtml":bytes('<html><body><h1>Глава 2. Ответ</h1><p>К утру туман рассеялся. На камнях сидел мальчишка с жестяным фонарём и сушил носки.</p><p>— Ты долго шёл, — сказал он. — Я уже думал, придётся плыть за тобой.</p></body></html>'),
    "light.png":pic
  });
  return new File([data],"Третий маяк.epub",{type:"application/epub+zip"});
}
$("example").onclick=async()=>{
  const book=await example();
  if(!$("importView").hidden && !$("welcome").hidden) processBook(book);
};
