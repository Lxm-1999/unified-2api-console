/* ui-shell.js v4 2026-12-21 —— 蓝本版（含跟随系统/浅色/深色三态主题菜单）。用法：
   UIShell.mount({name:'Demo',logo:'D',version:'v1.2.3',api:{stats:'/admin/api/nav-stats',logout:'/admin/api/auth/logout',password:'/admin/api/auth/password',check:'/admin/api/auth/check'},onTab:id=>{}})
   nav-stats 返回 {pool:[57,100],logs:200,models:[7,7],gateway:1} ；取不到显示 - 。
   版本徽章：默认只显示当前版本 vX.Y.Z（绿）；仅当 mount 传 latest 或 nav-stats 返回 latest 且 ≠ version 时才显示「新版本 vX」（蓝）。 */
(function(){
const LS={get:k=>{try{return localStorage.getItem(k)}catch(e){return null}},set:(k,v)=>{try{localStorage.setItem(k,v)}catch(e){}}};
const mq=q=>{try{return matchMedia(q).matches}catch(e){return false}};
const I={overview:'<path d="M3 3h7v9H3zM14 3h7v5h-7zM14 12h7v9h-7zM3 16h7v5H3z"/>',
pool:'<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.5 3.4-5.5 6.5-5.5s5.7 2 6.5 5.5"/><path d="M16 4.5a3.5 3.5 0 0 1 0 7M18.5 14.8c1.7.8 2.7 2.6 3 5.2"/>',
logs:'<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/>',
models:'<path d="M12 3 2 8l10 5 10-5z"/><path d="m2 13 10 5 10-5"/>',
gateway:'<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
settings:'<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
lang:'<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.7 3.8 5.7 3.8 9s-1.3 6.3-3.8 9c-2.5-2.7-3.8-5.7-3.8-9S9.5 5.7 12 3"/>',
sun:'<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
moon:'<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
monitor:'<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
lock:'<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
out:'<path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l5-5-5-5M15 12H3"/>'};
const svg=k=>'<svg viewBox="0 0 24 24">'+I[k]+'</svg>';
const D={zh:{overview:'总览',pool:'号池',logs:'日志',models:'模型',gateway:'网关',settings:'设置',lang:'中文',system:'跟随系统',light:'浅色',dark:'深色',themeTitle:'主题',pwd:'改密',out:'退出',ver:'当前版本',newver:'新版本',upd:'更新于',bench:'工作台'},
en:{overview:'Overview',pool:'Pool',logs:'Logs',models:'Models',gateway:'Gateway',settings:'Settings',lang:'EN',system:'System',light:'Light',dark:'Dark',themeTitle:'Theme',pwd:'Password',out:'Logout',ver:'Current version',newver:'New version',upd:'Updated',bench:' Console'}};
// 主题三态：跟随系统（默认）/ 浅色 / 深色；浅色/深色写入 localStorage.theme，跟随系统时实时响应系统偏好变化
function themePref(){const s=LS.get('theme');return s==='dark'||s==='light'?s:'system'}
function resolvedTheme(p){p=p||themePref();if(p==='dark'||p==='light')return p;return mq('(prefers-color-scheme: dark)')?'dark':'light'}
function theme(){return resolvedTheme()}
function applyTheme(p,persist){
  if(p==='system'||p==='light'||p==='dark'){if(persist!==false){try{localStorage.setItem('theme',p)}catch(e){}}}
  const pref=themePref(),res=resolvedTheme(pref);
  document.documentElement.dataset.theme=res;
  document.documentElement.dataset.themePref=pref;
  try{window.dispatchEvent(new CustomEvent('ui-theme-change',{detail:{pref:pref,resolved:res}}))}catch(e){}
  return res;
}
applyTheme(themePref(),false);
const lang=()=>{try{LS.set('lang','zh')}catch(e){}return 'zh'};
const fmt=v=>v==null?'-':Array.isArray(v)?v.join('/'):v;
const TABS=['overview','pool','logs','models','gateway','settings'];
// 页面内改密对话框（替代 prompt/alert，iframe 内同样可用）
function openPwdDialog(host,o){
  if(document.querySelector('.pwd-mask'))return;
  const mask=document.createElement('div');mask.className='pwd-mask';
  mask.innerHTML='<div class="pwd-box"><div class="pwd-hd">修改管理员密码</div>'+
    '<label>旧密码<input type="password" id="pwd-old" autocomplete="current-password"></label>'+
    '<label>新密码（≥8位）<input type="password" id="pwd-new" autocomplete="new-password"></label>'+
    '<label>确认新密码<input type="password" id="pwd-new2" autocomplete="new-password"></label>'+
    '<div class="pwd-err" id="pwd-err"></div>'+
    '<div class="pwd-btns"><button type="button" data-a="cancel">取消</button><button type="button" class="primary" data-a="ok">确定</button></div></div>';
  document.body.appendChild(mask);
  const close=()=>mask.remove();
  mask.querySelector('[data-a=cancel]').onclick=close;
  mask.onclick=e=>{if(e.target===mask)close()};
  document.addEventListener('keydown',function esc(e){if(e.key==='Escape'){close();document.removeEventListener('keydown',esc)}});
  const old=mask.querySelector('#pwd-old'),nw=mask.querySelector('#pwd-new'),nw2=mask.querySelector('#pwd-new2'),err=mask.querySelector('#pwd-err');
  old.focus();
  mask.querySelector('[data-a=ok]').onclick=async()=>{
    err.textContent='';
    if(!old.value){err.textContent='请输入旧密码';return}
    if(!nw.value||nw.value.length<8){err.textContent='新密码需 8 位以上';return}
    if(nw.value!==nw2.value){err.textContent='两次新密码不一致';return}
    try{
      const r=await fetch(o.api.password,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({oldPassword:old.value,newPassword:nw.value})});
      if(r.ok){close();location.href='/login';return}
      let msg='修改失败';try{const d=await r.json();msg=(d&&d.error&&d.error.message)||msg}catch(e){}
      err.textContent=msg;
    }catch(e){err.textContent='网络错误，请重试'}
  };
}
function mount(o){
  const t=D[lang()],cur=o.active||'overview',th=document.documentElement.dataset.theme;
  const h=document.createElement('header');h.className='tb';
  h.innerHTML='<div class="tb-left"><div class="tb-logo">'+(o.logo||o.name[0])+'</div><div class="tb-title">'+o.name+t.bench+'</div></div>'+
  '<nav class="tb-tabs">'+TABS.map(k=>'<button class="tb-tab'+(k===cur?' active':'')+'" data-tab="'+k+'">'+svg(k)+t[k]+(k==='overview'||k==='settings'?'':' <span class="tb-count" data-c="'+k+'">-</span>')+'</button>').join('')+'</nav>'+
  '<div class="tb-right">'+'<span class="tb-upd">'+t.upd+' <b data-upd>--:--:--</b></span>'+
  '<button class="tb-icon-btn" data-a="theme" aria-haspopup="menu" aria-expanded="false" aria-label="'+t.themeTitle+'">'+svg(themePref()==='system'?'monitor':(th==='dark'?'moon':'sun'))+(themePref()==='system'?t.system:(th==='dark'?t.dark:t.light))+'</button>'+
  '<button class="tb-icon-btn" data-a="pwd">'+svg('lock')+t.pwd+'</button>'+
  '<button class="tb-icon-btn" data-a="out">'+svg('out')+t.out+'</button></div>';
  document.body.prepend(h);
  const norm=v=>{v=String(v==null?'':v).trim();return v&&/^\d/.test(v)?'v'+v:v};
  const E=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const curV=norm(o.version);
  function setVer(lat){
    lat=norm(lat);const isNew=!!lat&&lat!==curV;let e=h.querySelector('.tb-ver');
    if(!curV&&!isNew){if(e)e.remove();return}
    if(!e){e=document.createElement('span');h.querySelector('.tb-right').prepend(e)}
    e.className='tb-ver'+(isNew?' new':'');
    e.title=t.ver+' '+(curV||'-');
    e.innerHTML=isNew?t.newver+' <b>'+E(lat)+'</b>':'<b>'+E(curV)+'</b>';
  }
  setVer(o.latest);
  h.querySelectorAll('.tb-tab').forEach(b=>b.onclick=()=>{h.querySelectorAll('.tb-tab').forEach(x=>x.classList.toggle('active',x===b));o.onTab&&o.onTab(b.dataset.tab)});
  // 主题按钮：三态菜单（跟随系统 / 浅色 / 深色），即时切换无需刷新
  const themeBtn=h.querySelector('[data-a=theme]');
  let themeMenu=null;
  function syncThemeBtn(){
    const pref=themePref(),res=resolvedTheme(pref);
    const icon=pref==='system'?'monitor':(res==='dark'?'moon':'sun');
    const lbl=pref==='system'?t.system:(res==='dark'?t.dark:t.light);
    themeBtn.innerHTML=svg(icon)+lbl;
    themeBtn.title=t.themeTitle+'：'+lbl;
    themeBtn.setAttribute('aria-expanded',themeMenu?'true':'false');
    if(themeMenu)syncThemeMenu();
  }
  function syncThemeMenu(){
    if(!themeMenu)return;
    themeMenu.querySelectorAll('[data-theme-opt]').forEach(b=>{const on=b.getAttribute('data-theme-opt')===themePref();b.classList.toggle('active',on);b.setAttribute('aria-checked',on?'true':'false')});
  }
  function closeThemeMenu(){if(themeMenu){themeMenu.remove();themeMenu=null;themeBtn.setAttribute('aria-expanded','false')}}
  function openThemeMenu(){
    closeThemeMenu();
    const r=themeBtn.getBoundingClientRect();
    const m=document.createElement('div');m.className='tb-theme-menu';m.setAttribute('role','menu');
    m.innerHTML=['system','light','dark'].map(k=>'<button type="button" class="tb-theme-opt" role="menuitemradio" data-theme-opt="'+k+'" aria-checked="false">'+svg(k==='system'?'monitor':(k==='dark'?'moon':'sun'))+'<span>'+t[k]+'</span><i class="tb-theme-chk">✓</i></button>').join('');
    document.body.appendChild(m);
    const mw=m.offsetWidth||172,mh=m.offsetHeight||126;
    let left=Math.round(r.right-mw);if(left<8)left=8;if(left+mw>innerWidth-8)left=innerWidth-mw-8;
    let top=Math.round(r.bottom+8);if(top+mh>innerHeight-8)top=Math.max(8,Math.round(r.top-mh-8));
    m.style.left=left+'px';m.style.top=top+'px';
    m.querySelectorAll('[data-theme-opt]').forEach(b=>b.onclick=()=>{applyTheme(b.getAttribute('data-theme-opt'),true);syncThemeBtn();closeThemeMenu();try{window.__drawCharts&&window.__drawCharts()}catch(e){}});
    themeMenu=m;syncThemeMenu();themeBtn.setAttribute('aria-expanded','true');
  }
  themeBtn.onclick=(ev)=>{ev.stopPropagation();if(themeMenu)closeThemeMenu();else openThemeMenu()};
  document.addEventListener('click',(ev)=>{if(themeMenu&&!themeMenu.contains(ev.target)&&ev.target!==themeBtn&&!themeBtn.contains(ev.target))closeThemeMenu()});
  document.addEventListener('keydown',(ev)=>{if(ev.key==='Escape'&&themeMenu){closeThemeMenu();themeBtn.focus()}});
  try{
    const md=matchMedia('(prefers-color-scheme: dark)');
    const onScheme=()=>{if(themePref()==='system'){applyTheme('system',false);syncThemeBtn();try{window.__drawCharts&&window.__drawCharts()}catch(e){}}};
    if(md.addEventListener)md.addEventListener('change',onScheme);else if(md.addListener)md.addListener(onScheme);
  }catch(e){}
  syncThemeBtn();window.__uiThemeSync=syncThemeBtn;
  h.querySelector('[data-a=out]').onclick=async()=>{try{await fetch(o.api.logout,{method:'POST',credentials:'same-origin'})}catch(e){}location.href='/login'};
  h.querySelector('[data-a=pwd]').onclick=()=>openPwdDialog(h,o);
  async function refresh(){if(document.visibilityState==='hidden')return;try{const r=await fetch(o.api.stats,{credentials:'same-origin'});if(r.status===401){location.href='/login';return}const s=await r.json();if(s&&s.latest!==undefined)setVer(s.latest);
    ['pool','logs','models','gateway'].forEach(k=>{const e=h.querySelector('[data-c='+k+']');if(e)e.textContent=fmt(s[k])});
    h.querySelector('[data-upd]').textContent=new Date().toTimeString().slice(0,8);o.onStats&&o.onStats(s)}catch(e){}}
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',refresh);else refresh();setInterval(refresh,o.interval||15000);
  return {refresh,setActive:k=>h.querySelectorAll('.tb-tab').forEach(x=>x.classList.toggle('active',x.dataset.tab===k))};
}
window.UIShell={mount,theme,lang,themePref,setTheme:function(p){const res=applyTheme(p,true);try{window.__uiThemeSync&&window.__uiThemeSync()}catch(e){}try{window.__drawCharts&&window.__drawCharts()}catch(e){}return res}};
})();
