"use strict";

// RAR 5.0, method 0 (store). Pages are already compressed images.
// https://www.rarlab.com/technote.htm
function createRarArchive(){
  const bytes=new TextEncoder();
  const le32=x=>[x&255,x>>>8&255,x>>>16&255,x>>>24];
  function vint(n){
    if(!Number.isSafeInteger(n)||n<0)throw Error("Недопустимый размер записи RAR.");
    const result=[];
    while(n>=128){result.push(128+(n%128));n=Math.floor(n/128);}
    return [...result,n];
  }
  function header(fields){
    const data=new Uint8Array([...vint(fields.length),...fields]);
    return new Uint8Array([...le32(crc32(data)),...data]);
  }
  const parts=[new Uint8Array([82,97,114,33,26,7,1,0]),header([1,0,0])];
  const names=new Set();
  return {
    add(name,data,crc){
      const path=bytes.encode(name);
      if(!path.length||path.length>1024||/[\\:\x00-\x1f]/.test(name)||
          name.split("/").some(p=>!p||p==="."||p==="..")||names.has(name))
        throw Error("Недопустимое имя файла в RAR.");
      if(!(data instanceof Blob)||!Number.isInteger(crc))throw Error("Не удалось подготовить страницу для RAR.");
      names.add(name);
      const size=vint(data.size);
      // File header, data area, unpacked CRC32, Windows archive bit, UTF-8 name.
      parts.push(header([2,2,...size,4,...size,32,...le32(crc),0,0,...vint(path.length),...path]),data);
    },
    finish(){
      return new Blob([...parts,header([5,4,0])],{type:"application/vnd.rar"});
    }
  };
}
