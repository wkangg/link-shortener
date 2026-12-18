// The page served instead of a 30x on links with device tracking on. It reads
// what only the browser knows and posts it to SIGNALS_PATH with the click's token.
// By default (track_mode 'speed') it starts the navigation to the destination first
// and probes while that loads, so tracking costs the visitor almost no time. In
// 'complete' mode it probes and reports first, then forwards. A meta refresh
// forwards anyway if the script fails or JS is off.
//
// The same script runs on tracked sites' own pages (trackerJs), with no destination:
// it probes once the page has painted and reports, and the visitor stays put.

import { CODECS, FONTS } from '../shared/probes.ts';

/** Where the page posts its signals. Not a valid slug, so it can't shadow a link. */
export const SIGNALS_PATH = '/_/signals';

/** Largest signals body accepted, in bytes. Voices and WebGL extensions are the big ones. */
export const MAX_SIGNALS_BODY = 16_384;

/** Key positions read from the keyboard layout map, in US QWERTY order. */
const KEY_CODES = [
    ...[...'QWERTYUIOP'].map(k => `Key${k}`),
    'BracketLeft',
    'BracketRight',
    ...[...'ASDFGHJKL'].map(k => `Key${k}`),
    'Semicolon',
    'Quote',
    ...[...'ZXCVBNM'].map(k => `Key${k}`),
    'Comma',
    'Period',
    'Slash'
];

// Runs in the visitor's browser. `D` is the destination (null on a tracked site's page,
// which isn't left), `T` the click token.
// Every probe is optional: an API that's missing or throws just leaves its field out.
const SCRIPT = String.raw`(function(){
var CODECS=${JSON.stringify(CODECS.map(([mime]) => mime))},FONTS=${JSON.stringify(FONTS)},KEYS=${JSON.stringify(KEY_CODES)};
var n=navigator,s={t:T},sent=false,left=false,probed=false,pending=0;
function tryit(f){try{return f()}catch(e){}}
function hash(t){var h=0x811c9dc5;for(var i=0;i<t.length;i++){h^=t.charCodeAt(i);h=Math.imul(h,16777619)}return (h>>>0).toString(16)}
// Speed mode starts navigation immediately, even if that stops the animation frames
// needed to measure refresh rate. The page stays up until the destination responds
// (for good, if it's a download), and pagehide sends what was collected by then.
function go(){
  if(left)return;
  left=true;
  if(D)location.replace(D);
  // The synchronous probes wait for the refresh rate's frames (they'd block them), at
  // most 0.1 s; they always wait a task, since the browser only sends the destination
  // request once this one yields.
  setTimeout(runProbe,100);
}
// The async probes get 0.5 s after the synchronous ones, which hold up the main thread.
// A prerender gets 2 s, since the browser holds some APIs until the page is shown (any
// longer and it meets the 3 s meta refresh, which would cancel it before it reports).
var cap,capTimer,capped=new Promise(function(r){cap=r});
function runProbe(){
  if(probed)return;
  probed=true;
  tryit(probe);
  capTimer=setTimeout(cap,document.prerendering?2000:500);
}
// Complete mode (C) probes and reports first, then leaves (send() calls go()); the
// timer still sends the visitor on if something stalls, before the 3 s meta refresh.
function leaveWhenReported(){
  if(sent)go();
  else setTimeout(go,1500);
}
// A prerendered page leaves only once it's shown (leaving now would cancel the prerender),
// but probes and reports right away, so a prerender that's never shown is still reported.
// Once shown, the probes the browser held get 0.5 s more, and it counts as shown.
if(document.prerendering){
  document.addEventListener('prerenderingchange',function(){
    clearTimeout(capTimer);
    setTimeout(cap,500);
    if(s.visibility==='prerender')s.visibility=document.visibilityState;
    if(C)leaveWhenReported();else go();
  },{once:true});
  setTimeout(runProbe,0);
}
else if(C){
  // After the first paint, so the visitor sees the page rather than a blank one.
  requestAnimationFrame(function(){setTimeout(runProbe,0)});
  setTimeout(runProbe,100);
  leaveWhenReported();
}
else if(!D&&document.visibilityState==='visible'){
  // Only a tracked site's own page waits for paint here. It has no destination.
  requestAnimationFrame(function(){setTimeout(go,0)});
  setTimeout(go,100);
}else go();
addEventListener('pagehide',send);
// Chromium fires freeze before it freezes or discards a background page.
document.addEventListener('freeze',send);
// A hidden page may be suspended or discarded without pagehide (an app hand-off, or a
// phone switching apps), so report then. Complete mode on desktop keeps probing
// through a tab switch instead: desktop browsers keep background tabs running.
document.addEventListener('visibilitychange',function(){
  if(document.visibilityState==='hidden'&&(!C||tryit(function(){return matchMedia('(pointer: coarse)').matches})))send();
});
var bait=document.createElement('div');
// Each class needs a generic EasyList hiding rule (##.ad_banner etc.); filter lists drop old bait names.
bait.className='ad_banner ad-slot ad-unit';
bait.style.cssText='position:absolute;left:-999px;width:1px;height:1px';
// textContent, not innerHTML: a site enforcing Trusted Types rejects HTML strings.
bait.textContent='\u00a0';
document.body.appendChild(bait);
// Started before the synchronous probes so the browser works on them meanwhile.
// Each start is wrapped: an API that throws (a stub from a privacy extension) loses only its field.
var tasks=[
  tryit(hints),
  tryit(refreshRate),
  tryit(function(){
    return window.PublicKeyCredential&&PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable
      ?PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().then(function(v){s.biometrics=v}):0;
  }),
  tryit(keyboard),
  tryit(audio),
  tryit(voices),
  tryit(devices),
  tryit(permissions),
  tryit(webgpu),
  tryit(function(){return n.getBattery?n.getBattery().then(function(b){s.battery=Math.round(b.level*100);s.charging=b.charging}):0}),
  tryit(function(){return incognito().then(function(v){if(v!==null)s.incognito=v})}),
  tryit(function(){return n.storage&&n.storage.estimate?n.storage.estimate().then(function(e){s.quota=e.quota}):0}),
  new Promise(function(r){setTimeout(r,30)}).then(function(){
    var cs=getComputedStyle(bait);
    s.adBlocker=!bait.offsetHeight||cs.display==='none'||cs.visibility==='hidden';
    // A tracked site's page stays open, so it shouldn't keep the bait.
    bait.remove();
  })
];
function track(p){
  pending++;
  return Promise.resolve(p).catch(function(){}).then(function(){pending--});
}
// Bluetooth can take seconds. In Complete mode count it for partial reports, but
// don't hold up navigation once the other checks finish.
var bluetooth=tryit(function(){
  if(n.bluetooth&&n.bluetooth.getAvailability)return n.bluetooth.getAvailability().then(function(v){s.bluetooth=v});
});
if(bluetooth){
  if(C)track(bluetooth);
  else tasks.push(bluetooth);
}
// The synchronous probes.
function probe(){
s.screen=screen.width+'x'+screen.height+'@'+(Math.round(devicePixelRatio*100)/100);
s.display=screen.availWidth+'x'+screen.availHeight+'x'+screen.colorDepth;
s.orientation=tryit(function(){return screen.orientation.type});
s.timezone=tryit(function(){return Intl.DateTimeFormat().resolvedOptions().timeZone});
s.language=n.language;
s.memory=n.deviceMemory;
s.cores=n.hardwareConcurrency;
s.touch=n.maxTouchPoints;
if(typeof n.webdriver==='boolean')s.webdriver=n.webdriver;
var c=n.connection;
if(c){
  s.connection=c.type&&c.type!=='unknown'?c.type:c.effectiveType;
  s.downlink=c.downlink;
  s.rtt=c.rtt;
  if(typeof c.saveData==='boolean')s.saveData=c.saveData;
}
s.gpu=tryit(function(){
  var g=document.createElement('canvas').getContext('webgl');
  var x=g.getExtension('WEBGL_debug_renderer_info');
  var r=g.getParameter(x?x.UNMASKED_RENDERER_WEBGL:g.RENDERER);
  lose(g);
  return r;
});
s.codecs=tryit(function(){
  var v=document.createElement('video'),a=document.createElement('audio'),M=window.MediaSource;
  return CODECS.map(function(t){
    var p=(t.indexOf('audio/')===0?a:v).canPlayType(t);
    return (p==='probably'?2:p==='maybe'?1:0)+(M&&M.isTypeSupported&&M.isTypeSupported(t)?3:0);
  }).join('');
});
s.fonts=tryit(function(){
  var x=document.createElement('canvas').getContext('2d'),base=['monospace','sans-serif','serif'],w={};
  function m(f){x.font='72px '+f;return x.measureText('mmmmmmmmmmlli10OQ@#').width}
  base.forEach(function(b){w[b]=m(b)});
  return FONTS.map(function(f){
    return base.some(function(b){return m("'"+f+"',"+b)!==w[b]})?1:0;
  }).join('');
});
// Dark mode is reported on its own, outside the fingerprint: auto dark mode flips it by time of day.
s.darkMode=tryit(function(){return matchMedia('(prefers-color-scheme: dark)').matches});
s.settings=tryit(function(){
  function q(m){return matchMedia(m).matches?1:0}
  return [
    n.cookieEnabled?1:0,
    n.doNotTrack==='1'||window.doNotTrack==='1'?1:0,
    n.globalPrivacyControl?1:0,
    n.pdfViewerEnabled?1:0,
    q('(prefers-reduced-motion: reduce)'),
    q('(prefers-contrast: more)'),
    q('(forced-colors: active)'),
    q('(prefers-reduced-transparency: reduce)'),
    q('(inverted-colors: inverted)')
  ].join('');
});
s.viewport=innerWidth+'x'+innerHeight;
if(n.languages)s.languages=Array.prototype.slice.call(n.languages,0,20);
if(typeof screen.isExtended==='boolean')s.multiMonitor=screen.isExtended;
// Regional formats. The sample date is formatted in UTC so the timezone isn't counted twice.
s.intl=tryit(function(){
  var o=Intl.DateTimeFormat().resolvedOptions();
  return {
    locale:o.locale,
    calendar:o.calendar,
    numbering:o.numberingSystem,
    hourCycle:Intl.DateTimeFormat(undefined,{hour:'numeric'}).resolvedOptions().hourCycle,
    date:new Date(Date.UTC(2001,1,3,16,5,6)).toLocaleString(undefined,{timeZone:'UTC'}),
    number:(1234567.891).toLocaleString()
  };
});
s.webgl=tryit(function(){
  var g=document.createElement('canvas').getContext('webgl');
  if(!g)return;
  function p(k){return g.getParameter(g[k])}
  function pair(k){var v=p(k);return v[0]+'-'+v[1]}
  var x=g.getExtension('WEBGL_debug_renderer_info'),f=g.getShaderPrecisionFormat(g.FRAGMENT_SHADER,g.HIGH_FLOAT);
  var o={
    version:p('VERSION'),
    shading:p('SHADING_LANGUAGE_VERSION'),
    vendor:x?g.getParameter(x.UNMASKED_VENDOR_WEBGL):p('VENDOR'),
    maxTexture:p('MAX_TEXTURE_SIZE'),
    maxCubeMap:p('MAX_CUBE_MAP_TEXTURE_SIZE'),
    maxRenderbuffer:p('MAX_RENDERBUFFER_SIZE'),
    maxViewport:pair('MAX_VIEWPORT_DIMS'),
    textureUnits:p('MAX_TEXTURE_IMAGE_UNITS'),
    vertexTextureUnits:p('MAX_VERTEX_TEXTURE_IMAGE_UNITS'),
    combinedTextureUnits:p('MAX_COMBINED_TEXTURE_IMAGE_UNITS'),
    vertexAttribs:p('MAX_VERTEX_ATTRIBS'),
    varyingVectors:p('MAX_VARYING_VECTORS'),
    vertexUniforms:p('MAX_VERTEX_UNIFORM_VECTORS'),
    fragmentUniforms:p('MAX_FRAGMENT_UNIFORM_VECTORS'),
    lineWidth:pair('ALIASED_LINE_WIDTH_RANGE'),
    pointSize:pair('ALIASED_POINT_SIZE_RANGE'),
    precision:f.precision+','+f.rangeMin+','+f.rangeMax,
    antialias:g.getContextAttributes().antialias,
    extensions:g.getSupportedExtensions()
  };
  lose(g);
  return o;
});
s.mediaFeatures=tryit(function(){
  function q(m){return matchMedia(m).matches}
  function pick(f,vals){for(var i=0;i<vals.length;i++)if(q('('+f+': '+vals[i]+')'))return vals[i]}
  return {
    gamut:pick('color-gamut',['rec2020','p3','srgb']),
    hdr:q('(dynamic-range: high)'),
    pointer:pick('pointer',['fine','coarse','none']),
    anyPointer:pick('any-pointer',['fine','coarse','none']),
    hover:q('(hover: hover)'),
    anyHover:q('(any-hover: hover)'),
    monochrome:q('(monochrome)')
  };
});
// Drawn twice: browsers that add noise to canvas reads (Brave, Firefox, Safari private) differ.
s.canvas=tryit(function(){
  function draw(){
    var c=document.createElement('canvas');c.width=240;c.height=60;
    var x=c.getContext('2d'),t='Cwm fjordbank glyphs vext quiz \u{1F603}';
    x.textBaseline='top';x.font='14px Arial';
    x.fillStyle='#f60';x.fillRect(100,1,62,20);
    x.fillStyle='#069';x.fillText(t,2,15);
    x.fillStyle='rgba(102,204,0,0.7)';x.fillText(t,4,17);
    x.globalCompositeOperation='multiply';x.fillStyle='#f0f';
    x.beginPath();x.arc(50,50,50,0,Math.PI*2,true);x.closePath();x.fill();
    return hash(c.toDataURL());
  }
  var a=draw();
  return a===draw()?a:'randomized';
});
// Floating-point quirks of the JS engine and the OS math library.
s.math=tryit(function(){
  var M=Math;
  return hash([M.acos(0.123),M.acosh(1e308),M.asinh(1),M.atanh(0.5),M.cbrt(100),M.cosh(1),
    M.expm1(1),M.log1p(10),M.sinh(1),M.tan(-1e300),M.tanh(1),M.pow(M.PI,-100)].join(','));
});
// The newest emoji version the system font draws: a supported emoji has colored pixels.
s.emoji=tryit(function(){
  var c=document.createElement('canvas');c.width=c.height=20;
  var x=c.getContext('2d',{willReadFrequently:true}),v=0;
  x.font='16px sans-serif';x.textBaseline='top';
  [[11,'\u{1F970}'],[12,'\u{1F971}'],[13,'\u{1F972}'],[14,'\u{1FAE0}'],[15,'\u{1FAE8}'],[16,'\u{1FAE9}']].forEach(function(e){
    x.clearRect(0,0,20,20);x.fillStyle='#000';x.fillText(e[1],0,0);
    var d=x.getImageData(0,0,20,20).data;
    for(var i=0;i<d.length;i+=4)if(d[i+3]&&(d[i]!==d[i+1]||d[i+1]!==d[i+2])){v=e[0];break}
  });
  return v;
});
// How the click happened: a fresh tab (history 1) usually means opened from an app.
s.historyLength=history.length;
s.visibility=document.prerendering?'prerender':document.visibilityState;
s.navType=tryit(function(){return performance.getEntriesByType('navigation')[0].type});
s.opener=!!window.opener;
// Not on a tracked site's page: the loader already sent it (as r), where secrets are dropped.
if(D&&document.referrer)s.pageReferrer=document.referrer.slice(0,500);
// The real browser behind a Chrome-like user agent.
s.brand=tryit(function(){
  if(n.brave&&typeof n.brave.isBrave==='function')return 'Brave';
  if(n.duckduckgo)return 'DuckDuckGo';
  if(window.opr||/ OPR\//.test(n.userAgent))return 'Opera';
  if(getComputedStyle(document.documentElement).getPropertyValue('--arc-palette-title'))return 'Arc';
});
s.navPlatform=n.platform;
s.vendor=n.vendor;
s.oscpu=n.oscpu;
// Leftovers from automation tools, and headless-browser tells.
s.automation=tryit(function(){
  var t=[],keys=Object.getOwnPropertyNames(window).concat(Object.getOwnPropertyNames(document));
  ['__webdriver_evaluate','__selenium_unwrapped','__webdriver_script_fn','__driver_evaluate',
   '__fxdriver_unwrapped','_Selenium_IDE_Recorder','_selenium','calledSelenium','__nightmare',
   'callPhantom','_phantom','domAutomation','domAutomationController','__playwright__binding__',
   '__pwInitScripts','__puppeteer_evaluation_script__'].forEach(function(k){if(k in window)t.push(k)});
  if(keys.some(function(k){return /cdc_/.test(k)}))t.push('chromedriver');
  if(/HeadlessChrome/.test(n.userAgent))t.push('HeadlessChrome');
  var chrome=/Chrome\//.test(n.userAgent)&&!/Mobile/.test(n.userAgent);
  if(chrome&&!window.chrome)t.push('no window.chrome');
  if(chrome&&n.plugins&&n.plugins.length===0)t.push('no plugins');
  if(outerWidth===0&&outerHeight===0)t.push('zero outer window');
  if(n.languages&&n.languages.length===0)t.push('no languages');
  return t;
});
// Timer resolution: Tor and Firefox's resist-fingerprinting round it coarsely.
s.timerMs=tryit(function(){
  var start=performance.now(),a=start,b;
  while((b=performance.now())===a&&b-start<20){}
  a=b;
  while((b=performance.now())===a&&b-start<40){}
  return Math.round((b-a)*1000)/1000;
});
// A fixed workload, for a rough device speed (lower is faster).
s.cpuMs=tryit(function(){
  var t=performance.now(),x=0;
  for(var i=0;i<1e6;i++)x+=Math.sqrt(i)*Math.sin(i);
  return x===-1?0:Math.round((performance.now()-t)*10)/10;
});
if(performance.memory)s.heapLimit=performance.memory.jsHeapSizeLimit;
// User display settings: default font size, scrollbar width, browser frame.
s.fontSize=tryit(function(){return parseFloat(getComputedStyle(document.documentElement).fontSize)});
s.scrollbar=tryit(function(){
  var d=document.createElement('div');
  d.style.cssText='position:absolute;top:-999px;width:100px;height:100px;overflow:scroll';
  document.body.appendChild(d);
  var w=d.offsetWidth-d.clientWidth;
  d.remove();
  return w;
});
s.outer=outerWidth+'x'+outerHeight;
s.blockedStorage=tryit(function(){
  var b=[];
  ['localStorage','sessionStorage'].forEach(function(k){
    var key='_t'+Math.random().toString(36).slice(2);
    try{window[k].setItem(key,'1');window[k].removeItem(key)}catch(e){b.push(k)}
  });
  if(!window.indexedDB)b.push('indexedDB');
  return b;
});
}
// Frees a probe's WebGL context now, rather than holding one of the page's few.
function lose(g){tryit(function(){g.getExtension('WEBGL_lose_context').loseContext()})}
function incognito(){
  var st=n.storage;
  if(!st)return Promise.resolve(null);
  if(/Chrom/.test(n.userAgent)&&st.estimate){
    var heap=(performance.memory&&performance.memory.jsHeapSizeLimit)||536870912;
    return st.estimate().then(function(e){return e.quota<heap*2});
  }
  if(st.getDirectory)return st.getDirectory().then(function(){return false},function(){return true});
  return Promise.resolve(null);
}
function hints(){
  var u=n.userAgentData;
  if(!u||!u.getHighEntropyValues)return null;
  return u.getHighEntropyValues(['platformVersion','fullVersionList','model','architecture','bitness','wow64','formFactors']).then(function(h){
    var v=parseInt(h.platformVersion,10)||0;
    // Windows reports 13+ for Windows 11 and 1-10 for Windows 10.
    var p=u.platform==='Windows'?(v>=13?'Windows 11':'Windows 10'):u.platform+(h.platformVersion?' '+h.platformVersion:'');
    if(p)s.platform=p;
    // The User-Agent header only has the major version; this has the full one.
    var b=(h.fullVersionList||[]).filter(function(x){return !/Not.?A.?Brand/i.test(x.brand)});
    if(b.length)s.browserVersion=b.map(function(x){return x.brand+' '+x.version}).join(', ');
    // The User-Agent header no longer names Android phones; client hints still do.
    if(h.model)s.model=h.model;
    s.architecture=h.architecture;
    s.bitness=h.bitness;
    s.wow64=h.wow64;
    s.formFactors=h.formFactors;
  });
}
function refreshRate(){
  if(document.visibilityState!=='visible')return null;
  return new Promise(function(r){
    var times=[];
    function frame(t){
      times.push(t);
      if(times.length<7)return requestAnimationFrame(frame);
      var d=[];
      for(var i=2;i<times.length;i++)d.push(times[i]-times[i-1]);
      d.sort(function(a,b){return a-b});
      s.refreshHz=Math.round(1000/d[d.length>>1]);
      r();
    }
    requestAnimationFrame(frame);
  });
}
function keyboard(){
  var k=n.keyboard;
  if(!k||!k.getLayoutMap)return null;
  return k.getLayoutMap().then(function(m){s.keyboard=KEYS.map(function(c){return m.get(c)||'?'}).join('')});
}
function audio(){
  var A=window.OfflineAudioContext||window.webkitOfflineAudioContext;
  if(!A)return null;
  var ctx=new A(1,5000,44100),o=ctx.createOscillator(),k=ctx.createDynamicsCompressor();
  o.type='triangle';o.frequency.value=10000;
  k.threshold.value=-50;k.knee.value=40;k.ratio.value=12;k.attack.value=0;k.release.value=0.25;
  o.connect(k);k.connect(ctx.destination);o.start(0);
  return ctx.startRendering().then(function(b){
    var d=b.getChannelData(0),sum=0;
    for(var i=4500;i<5000;i++)sum+=Math.abs(d[i]);
    s.audio=String(sum);
  });
}
function voices(){
  var sy=window.speechSynthesis;
  if(!sy)return null;
  function take(){
    var v=sy.getVoices();
    if(v.length)s.voices=v.slice(0,100).map(function(x){return x.name+(x.lang?' ('+x.lang+')':'')});
    return v.length;
  }
  // Some browsers load the list asynchronously.
  if(take())return null;
  return new Promise(function(r){sy.addEventListener('voiceschanged',function(){take();r()})});
}
function devices(){
  var m=n.mediaDevices;
  if(!m||!m.enumerateDevices)return null;
  return m.enumerateDevices().then(function(l){
    var c={cameras:0,microphones:0,speakers:0},kinds={videoinput:'cameras',audioinput:'microphones',audiooutput:'speakers'};
    l.forEach(function(d){if(kinds[d.kind])c[kinds[d.kind]]++});
    s.mediaDevices=c;
  });
}
function permissions(){
  var p=n.permissions;
  if(!p||!p.query)return null;
  var out={},names=['geolocation','notifications','camera','microphone','persistent-storage','midi','clipboard-read'];
  return Promise.all(names.map(function(name){
    return p.query({name:name}).then(function(r){out[name]=r.state},function(){});
  })).then(function(){s.permissions=out});
}
function webgpu(){
  var g=n.gpu;
  if(!g)return null;
  return g.requestAdapter().then(function(a){
    if(!a)return;
    return Promise.resolve(a.info||(a.requestAdapterInfo&&a.requestAdapterInfo())).then(function(i){
      if(i)s.webgpu={vendor:i.vendor,architecture:i.architecture,device:i.device,description:i.description};
    });
  });
}
// Sent once (the server takes one report per token): when the tasks finish or
// 0.5 s after the synchronous ones, or earlier if the page is going away.
function send(){
  if(sent)return;
  sent=true;
  // A hidden page may run the probe timer only once a second; never report without them.
  runProbe();
  // Headless Chrome denies notifications while the permission API still says "prompt".
  if(s.automation&&window.Notification&&Notification.permission==='denied'&&s.permissions&&s.permissions.notifications==='prompt')
    s.automation.push('notification permission mismatch');
  // Unfinished probes, including best-effort Bluetooth, leave their fields out.
  s.partial=pending>0;
  // Compared with the server's clock when the report arrives.
  s.clock=Date.now();
  var body=JSON.stringify(s);
  if(!(n.sendBeacon&&n.sendBeacon(P,body)))fetch(P,{method:'POST',body:body,keepalive:true}).catch(function(){});
  if(C&&!document.prerendering)go();
}
// Once the refresh rate has its frames (or isn't measured), the synchronous probes can run.
Promise.resolve(tasks[1]).catch(function(){}).then(function(){if(left)setTimeout(runProbe,0)});
Promise.race([Promise.all(tasks.map(track)),capped]).then(send);
})();`;

const XOR_KEY = 'k7Qd';

function cloak(src: string): string {
    const min = new Bun.Transpiler({ loader: 'js', minifyWhitespace: true }).transformSync(src);
    const bytes = Uint8Array.from(
        Buffer.from(min, 'utf8'),
        (byte, i) => byte ^ XOR_KEY.charCodeAt(i % XOR_KEY.length)
    );
    const blob = Buffer.from(bytes).toString('base64');
    return (
        `(function(k,e){var b=atob(e),s="",i=0;` +
        `for(;i<b.length;i++)s+=String.fromCharCode(b.charCodeAt(i)^k.charCodeAt(i%k.length));` +
        `(0,eval)(decodeURIComponent(escape(s)))})(${JSON.stringify(XOR_KEY)},${JSON.stringify(blob)})`
    );
}

const CLOAKED_SCRIPT = cloak(SCRIPT);

// Not cloaked on tracked sites: their Content-Security-Policy may not allow eval.
const PLAIN_SCRIPT = new Bun.Transpiler({ loader: 'js', minifyWhitespace: true }).transformSync(
    SCRIPT
);

function escapeHtml(value: string): string {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('"', '&quot;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
}

/** A JS string literal that can't close the surrounding <script>. */
function jsString(value: string): string {
    // `<` becomes its JSON escape, so a destination can't close the script tag.
    return JSON.stringify(value).replaceAll('<', `${String.fromCodePoint(92)}u003c`);
}

/**
 * `complete`: finish probing and report before forwarding (the link's track_mode).
 * `blank`: show nothing (no text, no title), so it looks like the browser is still
 * loading; the color scheme follows the visitor's, so dark mode doesn't flash white.
 */
export function interstitialHtml(
    destination: string,
    token: string,
    complete = false,
    blank = false
): string {
    const href = escapeHtml(destination);
    // Warm the destination connection while Complete mode collects signals.
    const url = complete ? URL.parse(destination) : null;
    const hint =
        url && (url.protocol === 'https:' || url.protocol === 'http:')
            ? `<link rel="preconnect" href="${escapeHtml(url.origin)}">`
            : '';
    const visible = blank
        ? '<meta name="color-scheme" content="light dark">\n</head><body>'
        : `<title>Redirecting…</title>
<style>body{font:15px system-ui,sans-serif;color:#666;display:grid;place-items:center;min-height:90vh;margin:0}a{color:inherit}</style>
</head><body>
<p>Redirecting to <a href="${href}">${escapeHtml(url?.host ?? hostOf(destination))}</a>…</p>`;
    return `<!doctype html>
<html><head><meta charset="utf-8">${hint}
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer-when-downgrade">
<meta name="viewport" content="width=device-width">
<meta http-equiv="refresh" content="3;url=${href}">
${visible}
<script>var D=${jsString(destination)},T=${jsString(token)},P=${jsString(SIGNALS_PATH)},C=${complete ? 1 : 0};${CLOAKED_SCRIPT}</script>
</body></html>`;
}

/**
 * The script a tracked site's page loads (redirect/handler.ts records the view as it's
 * served). It reports the device signals for `token` to `signalsUrl`, on the short
 * domain. Its variables stay inside one function, so the page's own globals are safe.
 * The probes hold the main thread for a moment, so they start only once the page has
 * loaded and the browser is idle (at most 2 s later), out of the way of the site's own
 * loading and hydration. A visitor who leaves (or hides the page) before then still
 * reports, with nothing but the token, so the view counts as having run JavaScript.
 */
export function trackerJs(token: string, signalsUrl: string): string {
    return `(function(){var D=null,T=${jsString(token)},P=${jsString(signalsUrl)},C=0,begun=false;function early(){if(begun)return;begun=true;var b=JSON.stringify({t:T,partial:true});if(!(navigator.sendBeacon&&navigator.sendBeacon(P,b)))fetch(P,{method:'POST',body:b,keepalive:true}).catch(function(){})}addEventListener('pagehide',early);document.addEventListener('freeze',early);document.addEventListener('visibilitychange',function(){if(document.visibilityState==='hidden')early()});function start(){if(begun)return;begun=true;${PLAIN_SCRIPT}}function r(){if(document.readyState!=='complete')return addEventListener('load',r,{once:true});if(window.requestIdleCallback)requestIdleCallback(start,{timeout:2000});else setTimeout(start,1)}r()})();`;
}

function hostOf(url: string): string {
    try {
        return new URL(url).host;
    } catch {
        return url;
    }
}
