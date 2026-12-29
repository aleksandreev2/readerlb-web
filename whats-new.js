"use strict";

(() => {
  const release=window.perepletRelease;
  const apk=document.getElementById("getApp");
  const credit=document.querySelector("footer .credit");
  if(!apk || !credit || !Number.isSafeInteger(release?.code) || release.code<1 ||
     typeof release.version!=="string" || !release.version ||
     !Array.isArray(release.notes) || !Array.isArray(release.webNotes)) return;

  // Lucide 0.468.0, ISC (vendor/lucide.LICENSE.txt). Release text never becomes HTML.
  const icons={
    megaphone:'<path d="m3 11 18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
    globe:'<circle cx="12" cy="12" r="10"/><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"/><path d="M2 12h20"/>',
    smartphone:'<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>',
    x:'<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'
  };
  const icon=name=>'<svg class="icon lucide lucide-'+name+'" aria-hidden="true" viewBox="0 0 24 24">'+icons[name]+'</svg>';
  const entry=document.createElement("button");
  entry.className="newsTrigger link";
  entry.setAttribute("aria-haspopup","dialog");
  entry.innerHTML=icon("megaphone");
  entry.append("Что нового · "+release.version.replace(/^\d+\.\d+\.\d+-/,""));
  const row=document.createElement("div");
  row.className="newsLinks";
  credit.after(row);
  row.append(credit,entry);

  const dialog=document.createElement("dialog");
  dialog.id="releaseDialog";
  dialog.setAttribute("aria-labelledby","releaseTitle");
  dialog.innerHTML='<div class="newsHead"><div><h2 id="releaseTitle">Что нового</h2><span></span></div>'+
    '<button aria-label="Закрыть" autofocus>'+icon("x")+'</button></div>'+
    '<div class="newsText" tabindex="0" role="region" aria-label="Список изменений"></div>'+
    '<div class="newsAction"></div>';
  const head=dialog.querySelector(".newsHead");
  head.prepend(document.querySelector(".brand svg").cloneNode(true));
  head.querySelector("span").textContent="Переплёт "+release.version;
  head.querySelector("button").onclick=()=>dialog.close();

  const body=dialog.querySelector(".newsText");
  function section(title,symbol,notes) {
    if(!notes.length) return;
    const label=document.createElement("h3");
    label.innerHTML=icon(symbol);
    label.append(title);
    const list=document.createElement("ul");
    for(const text of notes) {
      const item=document.createElement("li");
      item.textContent=text;
      list.append(item);
    }
    body.append(label,list);
  }
  section("На сайте","globe",release.webNotes);
  section("В приложении для Android","smartphone",release.notes);

  const download=apk.cloneNode(false);
  download.removeAttribute("id");
  download.className="primary";
  download.append(apk.querySelector("svg").cloneNode(true),"Скачать APK для Android");
  dialog.querySelector(".newsAction").append(download);
  document.body.append(dialog);
  dialog.onclick=event=>{
    if(event.target!==dialog) return;
    const rect=dialog.getBoundingClientRect();
    if(event.clientX<rect.left || event.clientX>rect.right ||
       event.clientY<rect.top || event.clientY>rect.bottom) dialog.close();
  };

  // Store only the highest release seen on this origin. The first visit is quiet.
  const key="pereplet-release-seen";
  function seen() {
    try { return Number(localStorage.getItem(key))||0; }
    catch { return 0; }
  }
  function remember() {
    try {
      if(seen()>=release.code) return false;
      localStorage.setItem(key,String(release.code));
      return true;
    } catch { return false; } // Avoid recurring popups if storage is full or blocked.
  }
  function open() {
    dialog.showModal();
    body.scrollTop=0;
  }
  entry.onclick=()=>{
    entry.focus({preventScroll:true});
    remember();
    open();
  };
  const previous=seen();
  if(!previous) remember();
  else if(previous<release.code && !document.querySelector("dialog[open]") &&
          document.activeElement===document.body && !document.getElementById("importView").hidden &&
          !document.getElementById("welcome").hidden && remember()) open();
})();
