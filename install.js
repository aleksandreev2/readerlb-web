"use strict";

// Store a user-selected directory reference and its purpose, never book contents.
function bookPreference(action, handle) {
  return new Promise((resolve,reject)=>{
    const open=indexedDB.open("pereplet",1);
    open.onupgradeneeded=()=>open.result.createObjectStore("folders");
    open.onerror=()=>reject(open.error);
    open.onsuccess=()=>{
      const db=open.result;
      try {
        const tx=db.transaction("folders",action==="get"?"readonly":"readwrite");
        const store=tx.objectStore("folders");
        const req=action==="put"?store.put(handle,"book"):store[action]("book");
        tx.oncomplete=()=>resolve(req.result);
        tx.onabort=()=>reject(tx.error);
      } catch(error) {reject(error);}
      finally {db.close();}
    };
  });
}

async function writeNewBook(root, slug, files, progress) {
  // Check only this exact title. Never scan the library or merge into a previous edition.
  try {
    await root.getDirectoryHandle(slug);
    return false;
  } catch(error) {
    if(error.name==="TypeMismatchError") return false;
    if(error.name!=="NotFoundError") throw error;
  }
  const dir=await root.getDirectoryHandle(slug,{create:true});
  if(dir.name!==slug || !(await dir.keys().next()).done) return false;
  const created=[];
  try {
    for(const {name,blob} of files) {
      const file=await dir.getFileHandle(name,{create:true});
      if(file.name!==name || (await file.getFile()).size!==0) {
        throw new Error("Unexpected file in new directory");
      }
      created.push(file);
      const writer=await file.createWritable();
      try {
        await writer.write(blob);
        await writer.close();
      } catch(error) {
        await writer.abort().catch(()=>{});
        throw error;
      }
      if((await file.getFile()).size!==blob.size) throw new Error("Incomplete write");
      progress(created.length,files.length);
    }
    return true;
  } catch(error) {
    // No recursive removal. Roll back our own entries only, then the empty directory.
    try {
      for(const file of created.reverse()) {
        if(await file.isSameEntry(await dir.getFileHandle(file.name))) await dir.removeEntry(file.name);
      }
      if(await dir.isSameEntry(await root.getDirectoryHandle(slug))) await root.removeEntry(slug);
    } catch {
      throw new Error("partial",{cause:error});
    }
    throw error;
  }
}

function makeInstaller($) {
  const panel=$("installPanel"), button=$("install"), bar=$("installProgress");
  const status=$("installStatus"), forget=$("forgetBook");
  const enabled=window.isSecureContext && typeof window.showDirectoryPicker==="function" &&
    typeof window.FileSystemFileHandle?.prototype.createWritable==="function";
  let folder=null, readOnly=false, files=null, slug="", saved=false, loading=true, busy=false, done=false;
  function notice(text,state="") {
    status.textContent=text;
    status.dataset.state=state;
  }
  function render() {
    $("readSaved").hidden=$("forgetSaved").hidden=!folder;
    $("pickFolderLabel").textContent=folder?"Другая папка":"Выбрать папку";
    $("pickLibrary").className=folder?"secondary":"primary";
    panel.setAttribute("aria-busy",String(busy));
    button.disabled=busy||done||loading;
    button.dataset.done=String(done);
    button.textContent=done?"✓ Книга установлена":busy?"Установка…":"Установить в RanobeLib";
    $("again").disabled=forget.disabled=$("openBook").disabled=busy;
    $("fromLib").disabled=busy;
    $("installHelp").hidden=$("installPath").hidden=busy||!!folder&&!readOnly||done;
    $("manualSteps").hidden=done;
    $("savedBook").hidden=!folder||readOnly;
    $("savedHint").textContent=saved?"Папка book сохранена":"Папка book выбрана для этой вкладки";
  }
  $("download").addEventListener("click",()=>{$("manualSteps").hidden=false;});
  const ready=bookPreference("get").then(value=>{
    // Older installations stored the handle itself.
    const handle=value?.handle || value;
    if(handle?.kind==="directory" && handle.name==="book" && typeof window.showDirectoryPicker==="function") {
      folder=handle;
      readOnly=!!value.readOnly;
      saved=true;
    }
  }).catch(()=>{}).finally(()=>{loading=false;render();});

  forget.onclick=$("forgetSaved").onclick=async()=>{
    button.disabled=forget.disabled=$("forgetSaved").disabled=true;
    try {
      if(saved) await bookPreference("delete");
      saved=false;
      folder=null;
      readOnly=false;
      bookFolder=undefined;
      $("openBook").textContent="Выбрать папку book";
      $("pickerHint").textContent="";
      if(!done) notice("Папка забыта. При установке выберите её заново.");
    } catch {
      const message="Не удалось забыть папку. Очистите данные сайта в браузере.";
      notice(message,"error");
      $("exportError").textContent=message;
      $("exportError").hidden=false;
    } finally {$("forgetSaved").disabled=false;render();}
  };

  async function remember(chosen,forReading=true) {
    if(chosen?.kind!=="directory" || chosen.name!=="book") return;
    await ready;
    if(forReading && folder && await folder.isSameEntry(chosen).catch(()=>false)) return;
    folder=chosen;
    readOnly=forReading;
    try {await bookPreference("put",{handle:chosen,readOnly});saved=true;}
    catch {saved=false;}
    render();
  }

  async function destination() {
    const access={mode:"readwrite"};
    // An export source can be a backup. Never treat it as an install destination.
    const chosen=folder && !readOnly ? folder : await window.showDirectoryPicker({id:"ranobelib-book",...access});
    if(chosen.name!=="book"){
      notice("Выберите папку book внутри Android/data/ru.libappc/files. Ничего не записано.","error");
      return null;
    }
    if(await chosen.queryPermission(access)!=="granted" &&
       await chosen.requestPermission(access)!=="granted"){
      throw new DOMException("Permission denied","NotAllowedError");
    }
    if(!folder || readOnly) await remember(chosen,false);
    return chosen;
  }

  function progress(n,total) {
    bar.hidden=false;
    bar.max=total;
    bar.value=n;
    notice("Записано файлов · "+n+" из "+total+". Не закрывайте вкладку.");
  }
  button.onclick=async()=>{
    if(busy||done||!files||loading) return;
    busy=true;
    render();
    notice("Проверяю доступ к папке book…");
    let writing=false;
    try {
      const root=await destination();
      if(!root) return;
      writing=true;
      progress(0,files.length);
      const write=()=>writeNewBook(root,slug,files,progress);
      done=navigator.locks?await navigator.locks.request("pereplet-"+slug,write):await write();
      if(done) notice("В RanobeLib заново откройте Меню → Загрузки. ZIP скачивать не нужно.","done");
      else notice("В book уже есть папка или файл с этим именем. Ничего не заменено. Проверьте «Загрузки» в RanobeLib.","error");
    } catch(error) {
      let message="Не удалось записать книгу. Проверьте папку book и свободное место или скачайте ZIP.";
      if(error.message==="partial") message="Запись прервалась. В book могла остаться неполная папка "+slug+". Проверьте её в проводнике.";
      else if(!writing && error.name==="AbortError") message="Выбор отменён. Можно повторить установку или скачать ZIP.";
      else if(error.name==="QuotaExceededError") message="Недостаточно места. Освободите память и повторите установку.";
      else if(["NotAllowedError","SecurityError","NoModificationAllowedError"].includes(error.name))
        message="Нет доступа к записи. Разрешите изменение файлов в book или скачайте ZIP.";
      else if(error.name==="NotFoundError" && folder)
        message="Папка недоступна. Нажмите «Забыть папку» и выберите book заново.";
      notice(message,"error");
    } finally {
      busy=false;
      bar.hidden=true;
      render();
    }
  };
  return {
    remember,
    getFolder(){return folder;},
    reset(){files=null;done=false;notice("");},
    prepare(result){
      if(!enabled) return;
      files=result.files;
      slug=result.manifest.slugUrl;
      panel.hidden=false;
      render();
    }
  };
}
