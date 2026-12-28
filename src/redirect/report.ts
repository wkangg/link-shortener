/**
 * Whether the page that loads this script is on the same site (registrable domain) as the
 * host it asks. The browser works it out, public suffixes included. Without the header
 * (plain HTTP, Safari before 16.4), after a redirect through another site, or on an http page
 * that loads the script over https, it's false.
 */
export function isSameSite(req: Request): boolean {
    return req.headers.get('sec-fetch-site') === 'same-site';
}

/**
 * `report(url, body)` for the scripts that run in visitors' browsers; they define `S`,
 * isSameSite's answer. Ad blockers stop beacons to other sites (uBlock Origin's
 * `*$ping,3p`), and sendBeacon returns true even then, so only the page's own site gets
 * one. The page's own host needs no `S`: comparing names is exact, even behind a proxy
 * that changes the Host header. Another site gets a fetch, with `keepalive` so it outlives
 * the page; a browser without that (Firefox before 133) still uses a beacon, or it would
 * lose the reports sent on leaving.
 */
export const REPORT_JS = new Bun.Transpiler({
    loader: 'js',
    minifyWhitespace: true
}).transformSync(String.raw`
function report(url,body){
  var beacon=true;
  try{beacon=S||new URL(url,location.href).hostname===location.hostname||!('keepalive' in Request.prototype)}catch(e){}
  if(beacon&&navigator.sendBeacon&&navigator.sendBeacon(url,body))return;
  // A string body and no-cors: no preflight.
  function post(keepalive){return fetch(url,{method:'POST',body:body,mode:'no-cors',keepalive:keepalive})}
  // Beacons and keepalive fetches share 64 KB of pending bytes, which a burst of replayed
  // events can fill. The server stores a repeated report once, so trying again is safe.
  post(true).catch(function(){return post(false)}).catch(function(){});
}
`);
