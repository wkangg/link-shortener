// Site events: the script that collects them on a tracked site's pages, and the parser
// for what it (or the site's server) posts to EVENTS_PATH.
import {
    EVENT_NAME_RE,
    type EventBatch,
    MAX_EVENTS_PER_VIEW,
    SERVER_EVENTS,
    type SiteEvent
} from '../shared/events.ts';
import { SLUG_RE } from '../shared/slug.ts';
import { isSecretParam, scrub } from './scrub.ts';

/** Where pages and sites' servers post events. Not a valid slug, so it can't shadow a link. */
export const EVENTS_PATH = '/_/events';

const MAX_EVENTS = 20;
const MAX_PROPS = 20;
const MAX_TEXT = 200;
const MAX_URL = 1000;
const DAY = 86_400_000;
const ID_RE = /^[\w-]{1,128}$/;
const PROP_RE = /^[\w.-]{1,40}$/;

function record(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
}

function text(value: unknown): string | null {
    return typeof value === 'string' ? value.trim().slice(0, MAX_TEXT) || null : null;
}

/** A web address without its secrets; for `mailto:` and the like only the scheme. */
function linkTarget(value: unknown): string | null {
    const url = typeof value === 'string' ? URL.parse(value.slice(0, MAX_URL)) : null;
    if (!url) return null;
    return url.protocol === 'https:' || url.protocol === 'http:' ? scrub(url).href : url.protocol;
}

function parseEvent(value: unknown, now: number): SiteEvent | null {
    const e = record(value);
    if (!e || typeof e.n !== 'string' || !EVENT_NAME_RE.test(e.n)) return null;
    if (typeof e.i !== 'string' || !ID_RE.test(e.i)) return null;
    const { label, value: amount, currency, ...rest } = record(e.p) ?? {};
    const props: Record<string, string | number | boolean> = {};
    for (const [key, raw] of Object.entries(rest).slice(0, MAX_PROPS)) {
        if (!PROP_RE.test(key) || isSecretParam(key)) continue;
        const kept = key === 'url' ? linkTarget(raw) : typeof raw === 'string' ? text(raw) : raw;
        if (
            typeof kept === 'string' ||
            typeof kept === 'boolean' ||
            (typeof kept === 'number' && Number.isFinite(kept))
        ) {
            props[key] = kept;
        }
    }
    // How long ago it happened, not when: a visitor's clock can be wrong.
    const age = typeof e.a === 'number' && e.a > 0 ? Math.min(e.a, DAY) : 0;
    return {
        id: e.i,
        name: e.n,
        ts: Math.round(now - age),
        label: labelText(label),
        value: Number.isSafeInteger(amount) && Number(amount) >= 0 ? Number(amount) : null,
        currency:
            typeof currency === 'string' && /^[a-z]{3}$/i.test(currency)
                ? currency.toUpperCase()
                : null,
        props: Object.keys(props).length > 0 ? JSON.stringify(props) : null
    };
}

/** A label that is itself a web address (link text often is) loses its secrets too. */
function labelText(value: unknown): string | null {
    const label = text(value);
    return label && /^https?:\/\//i.test(label) ? (linkTarget(label) ?? label) : label;
}

/**
 * The posted JSON, validated; null when it isn't a batch. Events it can't use are left out,
 * but a server's batch is refused whole, so it hears that a purchase wasn't stored.
 */
export function parseEvents(body: string, now: number, trusted: boolean): EventBatch | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        return null;
    }
    const b = record(parsed);
    if (!b || typeof b.v !== 'string' || !ID_RE.test(b.v)) return null;
    if (trusted && !Array.isArray(b.e)) return null;
    const list: unknown[] = Array.isArray(b.e) ? b.e : [];
    const events = list
        .slice(0, MAX_EVENTS)
        .map(e => parseEvent(e, now))
        .filter(e => e !== null);
    if (trusted && events.length < list.length) return null;
    // Stored without its amount, an order couldn't be corrected: its id counts once.
    if (
        trusted &&
        events.some(e => SERVER_EVENTS.has(e.name) && (e.value === null || !e.currency))
    ) {
        return null;
    }
    return {
        view: b.v,
        session: typeof b.s === 'string' && ID_RE.test(b.s) ? b.s : null,
        engagedMs: typeof b.d === 'number' && b.d >= 0 ? Math.round(Math.min(b.d, DAY)) : null,
        trusted,
        ts: now,
        events: events.filter(e => trusted || !SERVER_EVENTS.has(e.name))
    };
}

// Runs in the visitor's browser. V is the view id, U where to report, P the pixel slug.
const SCRIPT = String.raw`
var w=window,d=document,KEY='wksessid',GAP=18e5,IDLE=3e5,CHECK=3e4;
var q=[],size=0,timer=0,total=0,sent=-1,on=false,mark=performance.now(),input=mark,checked=mark,visit;
function id(){return Array.from(crypto.getRandomValues(new Uint8Array(16)),function(b){return (b+256).toString(16).slice(1)}).join('')}
function stored(){
  try{var s=JSON.parse(localStorage.getItem(KEY));if(s&&typeof s.id==='string'&&Date.now()-s.last<GAP)return s}catch(e){}
  return null;
}
function startVisit(){
  var session=(stored()||{id:id()}).id,last=Date.now();
  // All pixels on this page stay in its original visit, even after it ends or
  // another tab starts a new one. Never overwrite the newer visit.
  function touch(){
    var t=Date.now(),s=stored();
    if(s?s.id!==session:t-last>=GAP)return;
    last=t;
    try{localStorage.setItem(KEY,JSON.stringify({id:session,last:t}));return true}catch(e){}
  }
  return {id:session,touch:touch};
}
// Adds the time since the last count, if the page was in view and the visitor wasn't idle.
function count(){
  var t=performance.now();
  if(on)total+=Math.max(0,Math.min(t,input+IDLE)-mark);
  mark=t;
}
function active(){
  count();
  input=mark;
  if(mark-checked<CHECK)return;
  checked=mark;
  visit.touch();
  // The time so far, so someone still reading doesn't look like a bounce.
  if(!timer)timer=setTimeout(flush,1000);
}
function flush(reason){
  clearTimeout(timer);timer=0;
  count();
  var ms=Math.round(total),now=Date.now();
  if(!q.length&&ms===sent)return;
  var body=JSON.stringify({v:V,s:visit.id,d:ms,e:q.map(function(e){return {i:e.i,n:e.n,p:e.p,a:now-e.t}})});
  q=[];size=0;sent=ms;
  if(navigator.sendBeacon&&navigator.sendBeacon(U,body))return;
  // A refused beacon and a keepalive fetch compete for the same pending bytes.
  // A hidden tab can still be loading pixels. Reserve keepalive for an actual
  // page transition, never for a burst of replayed events.
  var keepalive=!!reason&&(reason.type==='pagehide'||!navigator.sendBeacon);
  fetch(U,{method:'POST',body:body,mode:'no-cors',keepalive:keepalive}).catch(function(){});
}
function prepare(name,props){
  try{
    // Take a snapshot once, including for scripts that load after the page changes props.
    var json=JSON.stringify(props||{});
    if(typeof name!=='string'||!${EVENT_NAME_RE}.test(name)||json.length>2000)return;
    // In bytes, with room for the event's id and time: the server refuses a body over 16 KB.
    return {n:name,p:JSON.parse(json),t:Date.now(),bytes:new TextEncoder().encode(name+json).length+100};
  }catch(e){}
}
function add(event,replay){
  if(!event)return;
  try{
    q.push({i:id(),n:event.n,p:event.p,t:event.t});
    size+=event.bytes;
    if(!replay)visit.touch();
    if(q.length>=20||size>3000)flush();
    else if(!timer)timer=setTimeout(flush,1000);
  }catch(e){}
}
function shown(change){
  count();
  on=d.visibilityState==='visible';
  if(on){input=mark;if(change)visit.touch()}else flush(change);
}
function pressed(e){
  if(e.type==='auxclick'&&e.button!==1)return;
  var el=e.target&&e.target.closest&&e.target.closest('a[href],[data-track]');
  if(!el)return;
  var url=typeof el.href==='string'?el.href:'',img=el.querySelector('img[alt]');
  var label=el.getAttribute('data-track')||el.getAttribute('aria-label')||(el.innerText||el.textContent||'').replace(/\s+/g,' ').trim()||(img&&img.alt)||el.title||(/^http/.test(url)?url.replace(/[?#].*/,''):el.protocol)||'';
  add(prepare(url?'link_click':'button_click',{label:label.slice(0,200),url:url.replace(/#.*/,'').slice(0,1000)}));
}
// One queue per page. Each pixel has its own view, timers and automatic listeners.
// Only custom events need replay: scripts are async and can load in either order.
function makeQueue(){
  var pixels=new Map(),past=[],shared;
  function push(entry){
    if(!entry)return;
    var target=entry[2];
    if(entry.length>2){
      if(typeof target!=='string'||!${SLUG_RE}.test(target))return;
      target=target.toLowerCase();
    }
    var event=prepare(entry[0],entry[1]);
    if(!event)return;
    if(target&&pixels.has(target))return pixels.get(target).add(event);
    // Keep broadcasts and undelivered events for late pixels, up to one view's limit.
    if(past.length<${MAX_EVENTS_PER_VIEW})past.push({target:target,event:event});
    if(!target)pixels.forEach(function(pixel){pixel.add(event)});
  }
  return {
    push:function(){for(var i=0;i<arguments.length;i++)push(arguments[i])},
    viewFor:function(slug){
      var pixel=typeof slug==='string'&&pixels.get(slug.toLowerCase());
      if(pixel)return pixel.view;
    },
    register:function(slug,view,connect){
      if(pixels.has(slug))return false;
      // With storage blocked, keep the existing per-view fallback.
      var current=shared||startVisit();
      if(!shared&&current.touch())shared=current;
      var send=connect(current);
      pixels.set(slug,{view:view,add:send});
      // A checkout on a multi-pixel page must pick its pixel explicitly.
      this.view=pixels.size===1?view:undefined;
      past=past.filter(function(e){
        if(!e.target||e.target===slug)send(e.event,true);
        return e.target!==slug;
      });
      return true;
    }
  };
}
var early=w.pixelq;
if(!early||typeof early.register!=='function')w.pixelq=makeQueue();
if(!w.pixelq.register(P,V,function(current){visit=current;return add}))return;
d.addEventListener('visibilitychange',shown);
w.addEventListener('pageshow',shown);
w.addEventListener('pagehide',flush);
['pointerdown','pointermove','keydown','scroll'].forEach(function(t){w.addEventListener(t,active,{passive:true,capture:true})});
d.addEventListener('click',pressed,true);
d.addEventListener('auxclick',pressed,true);
shown();
if(!timer)timer=setTimeout(flush,1000);
// Pages queue events in an array until this loads (or forever, if it's blocked).
if(Array.isArray(early))early.forEach(function(e){w.pixelq.push(e)});
`;

const MIN_SCRIPT = new Bun.Transpiler({ loader: 'js', minifyWhitespace: true }).transformSync(
    SCRIPT
);

/**
 * Collects a page's events for the view with this id: links and `data-track` elements
 * pressed, time on the page, and what the site queues with `pixelq.push`. A failure
 * (a browser without one of these APIs) never reaches the site's own code.
 */
export function collectorJs(view: string, eventsUrl: string, slug: string): string {
    return `(function(V,U,P){try{${MIN_SCRIPT}}catch(e){}})(${JSON.stringify(view)},${JSON.stringify(eventsUrl)},${JSON.stringify(slug.toLowerCase())});`;
}
