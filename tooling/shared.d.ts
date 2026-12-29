/// <reference path="../wallets/platform.d.ts" />
// Only the dependency APIs exercised by the offline QR and browser checks.
declare module 'pngjs' {
  interface Bitmap { width:number; height:number; data:Buffer }
  export const PNG: { sync: { read(bytes:Buffer):Bitmap; write(image:Bitmap):Buffer } };
}
declare module 'qrcode' {
  const qr: { toBuffer(text:string, options:{width:number;margin:number}): Promise<Buffer> };
  export default qr;
}
declare module 'qrcode/lib/core/regex.js' {
  const patterns: { KANJI:RegExp; testKanji(value:string):boolean };
  export default patterns;
}
