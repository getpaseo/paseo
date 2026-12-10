// The preview frame has an opaque origin, so reading `localStorage` throws on web and is null or
// throws in a WebView. One unguarded read at the top of a page script aborts the whole script and
// leaves its buttons dead. This swaps in a per-document in-memory Storage: nothing persists, nothing
// is shared, and the sandbox stays as it is.
const SCRIPT = `(function(){function m(){var d=new Map();return{get length(){return d.size},key:function(i){var k=Array.from(d.keys())[i];return k===undefined?null:k},getItem:function(k){k=String(k);return d.has(k)?d.get(k):null},setItem:function(k,v){d.set(String(k),String(v))},removeItem:function(k){d.delete(String(k))},clear:function(){d.clear()}}}["localStorage","sessionStorage"].forEach(function(n){try{if(window[n])return}catch(e){}try{Object.defineProperty(window,n,{value:m(),configurable:true,writable:true})}catch(e){}})})();`;

export const PREVIEW_STORAGE_SHIM = `<script>${SCRIPT}</script>`;
