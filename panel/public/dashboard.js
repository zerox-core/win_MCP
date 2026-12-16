// Loaded before app.js. Keep all panel actions on the existing loopback API.
const dashboard = (() => {
  const routes = {
    overview:["运行总览","chart-pie"], clients:["客户端","users"], browser:["浏览器桥","panel-top"],
    tools:["工具能力","hard-drive"], activity:["实时活动","activity"], tasks:["后台任务","terminal"], grants:["审批中心","list-checks"],
    caps:["权限管理","lock-keyhole"], logs:["诊断日志","logs"], cfg:["系统设置","settings"], guide:["接入引导","book-open"]
  };
  const icon = name => `<svg class="glyph" aria-hidden="true"><use href="/icons.svg#${name}"/></svg>`;
  const clock = t => new Date(t).toTimeString().slice(0,8);
  const stamp = t => t ? formatShortDateTime(new Date(t).toISOString()) : "暂无记录";
  const empty = msg => `<div class="no-data">${msg}</div>`;
  let selected, clients = [], firstLoad = true;
  const wide = matchMedia("(min-width: 1150px)");
  const narrow = matchMedia("(max-width: 780px)");

  function status(a) {
    if (!a.inBridge) return ["err","桥接缺失"];
    if (a.statsAvailable === false || !a.issuedAt) return ["muted","状态未知"];
    if (a.activeToken) return ["ok","访问有效"];
    if (a.refreshValid) return ["warn","续期待确认"];
    if (a.authorized) return ["err","需重新授权"];
    return ["muted","待授权"];
  }
  function collect(data) {
    return [...(data.gemini?.accounts || []).map((a,i)=>({
      ...a, key:"g:"+a.clientId+":"+a.redirectUri, gem:true,
      label:a.label || clientNote("gemini",a.clientId) || "账号 "+(i+1),
      state:status(a), last:a.lastActiveAt, kind:"OAuth"
    })),...(data.clients||[]).map(c=>({
      ...c, key:"p:"+c.id, label:clientNote("paired",c.id)||c.label||"未命名客户端",
      state:c.lastUsedAt && Date.now()-Date.parse(c.lastUsedAt)<900000 ? ["ok","最近使用"] : ["muted",c.lastUsedAt?"待机":"已配对"],
      last:c.lastUsedAt,kind:c.isOwner?"Owner":"API Key"
    }))];
  }
  function logo(c) {
    if(c.gem) return '<span class="spark" aria-hidden="true"></span>';
    if(/muse/i.test(c.label)) return '<span class="muse-mark" aria-hidden="true">M</span>';
    return icon("plug");
  }
  const display = c => escapeHtml((c.gem && !/gemini/i.test(c.label)?"Gemini · ":"")+c.label);
  const badge = c => `<span class="state ${c.state[0]}">${c.state[1]}</span>`;
  function renderConnections() {
    const head = '<div class="connection-row row-head"><span>名称</span><span>授权状态</span><span>最近签发 / 使用</span><span>接入方式</span></div>';
    const rows = clients.map((c,i)=>`<button class="connection-row" data-client="${i}" aria-pressed="${selected===c.key}">
      <span class="client-title">${logo(c)}<span>${display(c)}</span></span>${badge(c)}
      <span title="${c.gem?"最后签发":"最后使用"} · ${stamp(c.last)}">${c.last?relativeTime(c.last):"暂无记录"}</span>
      <span>${c.kind}</span>${icon("chevron-right")}</button>`).join("");
    const focus = document.activeElement?.dataset.client;
    el("connections").innerHTML = rows ? head+rows : empty("尚未登记客户端");
    if(focus!==undefined) el("connections").querySelector('[data-client="'+focus+'"]')?.focus({preventScroll:true});
  }
  function renderDetails() {
    const c = clients.find(item=>item.key===selected);
    const show = Boolean(c && ui.tab==="overview");
    el("inspector").hidden = !show;
    document.body.classList.toggle("inspecting",show);
    el("scrim").hidden = !(show && !wide.matches) && !document.body.classList.contains("nav-open");
    if (!show) return;
    const checks = ui.lastState.services.filter(s=>!s.optional && (c.gem || !s.name.includes("OAuth")))
      .map(s=>[s.name==="公网隧道"?"隧道就绪探测":s.name,s.reachable?"正常":"未连接",s.reachable?"ok":"err"]);
    const history = [];
    let message="";
    if (c.gem) {
      if(!c.inBridge) message="授权服务已登记此账号，桥接服务中缺少对应配置。";
      else if(!c.issuedAt || c.statsAvailable===false) message="暂时无法读取授权记录。";
      else if(!c.activeToken && c.refreshValid) message="当前没有有效的访问令牌。刷新令牌仍有效，等待下一次调用确认续期。";
      else if(!c.activeToken) message=c.authorized?"当前没有有效令牌，请在 Gemini 中重新授权。":"此账号尚未完成 Gemini 授权。";
      if(c.statsAvailable!==false && c.issuedAt) {
        for(const [label,valid,end] of [["刷新令牌",c.refreshValid,c.refreshExpiresAt],["访问令牌",c.activeToken,c.accessExpiresAt]]) {
          checks.push([label,valid?"有效":end?"已过期":"无可用记录",valid?"ok":"warn",end]);
          if(!valid && end) history.push([end,label+"到期","warn"]);
        }
        for(const t of c.issuedAt) history.push([t,"签发访问令牌","ok"]);
      }
    } else {
      checks.push(["客户端身份",c.kind,"ok"]);
      if(c.last) history.push([c.last,"最近使用","ok"]);
      if(c.createdAt) history.push([c.createdAt,"登记客户端","ok"]);
    }
    const mark = tone=>`<span class="${tone}">${icon(tone==="ok"?"circle-check":"clock-3")}</span>`;
    el("manage-label").textContent=c.gem?"授权指引":"设备管理";
    el("detail").innerHTML=`<div class="identity">${logo(c)}<div><strong>${display(c)}</strong>${badge(c)}</div></div>
      ${message?`<div class="notice">${icon("triangle-alert")}${message}</div>`:""}
      <section><h2>连接检查</h2>${checks.map(([title,value,tone,t])=>`<div class="check" title="${t?"有效期至 "+stamp(t):""}">${title}<span>${mark(tone)}${value}</span></div>`).join("")}
      <small>检测于 ${clock(ui.lastState.monitor.checkedAt)}</small></section>
      <section><h2>${c.gem?"授权记录":"设备记录"}</h2>${history.sort((a,b)=>Date.parse(b[0])-Date.parse(a[0])).slice(0,4).map(([t,msg,tone])=>`<div class="timeline">${mark(tone)}<time>${stamp(t)}</time>${msg}</div>`).join("")||empty("暂无记录")}</section>`;
  }
  function renderChart() {
    const log=ui.lastState?.monitor.executions;
    const plot=el("plot");
    if(!log) {plot.innerHTML=empty("暂无可读取的执行日志");return;}
    const hours=Number(el("period").value);
    const series=log.bins.slice(-hours*6);
    const step=Math.max(1,Math.ceil(Math.max(...series)/3));
    const w=Math.max(plot.clientWidth-48,180),h=140;
    const dx=w/(series.length-1);
    const y=v=>h-(v/(3*step))*h;
    const points=series.map((v,i)=>[dx*i,y(v)]);
    let d="M0 "+points[0][1];
    for(let i=1;i<points.length;i++){
      const [x1,y1]=points[i-1], [x2,y2]=points[i], m=(x1+x2)/2;
      d+=` C${m} ${y1} ${m} ${y2} ${x2} ${y2}`;
    }
    const time=i=>clock(log.now-(series.length-i)*600000).slice(0,5);
    const ticks=w<440?3:6;
    plot.innerHTML=`<div class="y-axis">${[3,2,1,0].map(i=>"<span>"+i*step+"</span>").join("")}</div>
      <div class="chart-body"><svg role="img" aria-label="近 ${hours} 小时每十分钟调用次数" viewBox="0 -6 ${w} 152" preserveAspectRatio="none">
        <defs><linearGradient id="area" x2="0" y2="1"><stop stop-color="#2879ff" stop-opacity=".27"/><stop offset="1" stop-color="#2879ff" stop-opacity=".01"/></linearGradient></defs>
        ${[0,1,2,3].map(i=>`<path d="M0 ${y(i*step)}h${w}" stroke="var(--line-strong)" stroke-dasharray="4 4"/>`).join("")}
        <path d="${d} L${w} ${h}H0Z" fill="url(#area)"/>
        <path d="${d}" fill="none" stroke="var(--blue)" stroke-width="2" vector-effect="non-scaling-stroke"/>
        <circle cx="${w}" cy="${points.at(-1)[1]}" r="4" fill="var(--blue)"/>
      </svg><div class="x-axis">${Array.from({length:ticks+1},(_,i)=>"<span>"+time(series.length*i/ticks)+"</span>").join("")}</div><output hidden></output></div>`;
    const area=plot.querySelector(".chart-body"), tip=plot.querySelector("output");
    area.onpointermove=e=>{
      const rect=area.getBoundingClientRect();
      const i=Math.min(series.length-1,Math.max(0,Math.round((e.clientX-rect.left)/rect.width*(series.length-1))));
      tip.hidden=false; tip.style.left=Math.max(0,Math.min(rect.width-145,e.clientX-rect.left))+"px";
      tip.textContent=time(i)+" – "+time(i+1)+" · "+series[i]+" 次";
    };
    area.onpointerleave=()=>tip.hidden=true;
  }

  function activity() {
    const log=ui.lastState?.monitor.executions;
    const rows=log?.recent||[];
    const labels={success:["ok","成功"],error:["err","失败"],input_required:["warn","需确认"]};
    const format=r=>`<div class="event-row"><time title="${stamp(r.at)}">${clock(r.at)}</time><code>${escapeHtml(r.name)}</code><span>${r.ms==null?"—":r.ms+" ms"}</span><span class="${labels[r.outcome][0]}">${labels[r.outcome][1]}</span></div>`;
    const q=el("search-tool").value.trim().toLowerCase(), state=el("outcome").value;
    el("latest").innerHTML=rows.slice(0,3).map(format).join("")||empty("近 24 小时暂无调用记录");
    el("activity-list").innerHTML=rows.filter(r=>(!state||r.outcome===state)&&r.name.toLowerCase().includes(q)).map(format).join("")||empty("没有匹配的调用");
  }

  function render(data) {
    el("offline").hidden=true;
    const healthy=data.services.filter(s=>!s.optional).every(s=>s.reachable);
    el("local-label").textContent=healthy?"运行中":"部分服务离线";
    el("local-label").className=healthy?"ok":"warn";
    clients=collect(data);
    if(firstLoad && wide.matches && ui.tab==="overview") selected=(clients.find(c=>c.state[0]==="err")||clients.find(c=>c.state[0]==="warn")||clients[0])?.key;
    firstLoad=false;
    if(!clients.some(c=>c.key===selected)) selected=null;
    const log=data.monitor.executions, done=log?.success+log?.errors;
    const stats=[["已登记",clients.length,"Gemini 连接器与配对设备"],
      ["今日调用",log?.total,"按本机时间统计已结束的调用"],
      ["成功率",done?(100*log.success/done).toFixed(1)+"%":null,"仅统计成功及失败的调用"],
      ["平均耗时",log?.mean==null?null:log.mean+" ms","仅统计可配对的调用"]];
    el("stats").innerHTML=stats.map(([label,n,hint])=>`<div title="${hint}"><span>${label}</span><strong>${n??"—"}</strong></div>`).join("");
    if(log?.partial) el("stats").insertAdjacentHTML("afterend",el("partial")?"":'<small id="partial">仅统计最近 16 MiB 执行日志</small>');
    renderConnections();renderDetails();
    if(ui.tab==="overview") renderChart();
    if(ui.tab==="tools") toolLibrary.open();
    if(ui.tab==="guide") course.sync();
    activity();
    const records=data.monitor.records;
    const list=(title,rows)=>`<div class="band-heading"><h2>${title}</h2><span>${rows?.length??0} 条</span></div>`+(rows?.join("")||empty("暂无记录"));
    el("task-list").innerHTML=list("开发任务记录",records?.tasks.map(t=>`<div class="event-row"><time>${stamp(t.at)}</time><code>${escapeHtml(t.id)}</code><span>${escapeHtml(t.status)}</span><span>${t.code??"—"}</span></div>`));
    el("grant-list").innerHTML=list("永久授权记录",records?.grants.map(g=>`<div class="event-row"><time>${stamp(g.at)}</time><code>${escapeHtml(g.tool)}</code><span>${escapeHtml(g.kind)}</span><span class="ok">已授权</span></div>`));
  }
  function route(tab) {
    if(!Object.hasOwn(routes,tab)) return;
    ui.tab=tab;
    document.body.classList.remove("nav-open");
    document.querySelectorAll("#routes button").forEach(b=>b.setAttribute("aria-current",b.dataset.route===tab?"page":"false"));
    document.querySelectorAll("[data-pane]").forEach(p=>p.hidden=p.dataset.pane!==tab);
    el("page-title").textContent=routes[tab][0];
    el("choose-client").close();
    if(!wide.matches) selected=null;
    renderDetails();
    if(tab==="logs") drawWave();
    if(tab==="tools") toolLibrary.open();
    if(tab==="cfg") upgradePanel.resume();
    if(tab==="guide") course.show();
    if(tab==="clients" && ui.lastState) renderGeminiAccounts(ui.lastState);
    if(tab==="browser" && ui.lastState) renderBrowserBridge(ui.lastState);
    if(location.hash!=="#"+tab) history.replaceState(null,"","#"+tab);
    if(tab==="overview" && ui.lastState) {renderChart();renderConnections();}
    window.scrollTo(0,0);
  }
  function close() {
    selected=null;
    document.body.classList.remove("nav-open");
    renderConnections(); renderDetails();
    if(ui.tab==="overview") renderChart();
  }
  async function checkUpdates() {
    const channel = el("update-channel");
    const stable = channel.value === "stable";
    channel.disabled = true;
    el("rollback-update").hidden = true;
    el("release-link").href = "https://github.com/zerox-core/win_MCP/" + (stable ? "releases/latest" : "commits/main/");
    el("release-link").firstChild.textContent = stable ? "发布说明 " : "main 提交记录 ";
    const btn = el("check-updates");
    const [status, meta] = el("update-status").children;
    btn.disabled = true;
    el("preview-update").hidden = true;
    btn.lastElementChild.textContent = "检查中…";
    status.className = "";
    status.textContent = "正在查询 GitHub…";
    meta.textContent = "";
    try {
      const response = await fetch("/api/updates/check", {
        method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({channel:channel.value}),
        signal:AbortSignal.timeout(35000)
      });
      const data = await response.json();
      if (stable && data.previous) {
        el("rollback-update").hidden = false;
        el("rollback-update").textContent = "回滚至 " + data.previous;
      }
      if (!response.ok || !data.ok) {
        status.className = "warn";
        if (stable && data.local) meta.textContent = "当前 " + data.local;
        status.textContent = data.error || "暂时无法检查更新";
        return;
      }
      if (stable) {
        status.textContent = ({current:"已是最新正式版",ahead:"当前版本高于最新正式版",behind:"发现新版本",unavailable:"新版尚无可校验的 Windows 运行包"})[data.state];
        status.className = data.state === "current" ? "ok" : "warn";
        meta.textContent = "当前 " + data.local + " · 最新 " + data.target +
          (data.state==="behind" ? " · "+(data.bytes/1048576).toFixed(1)+" MB" : "");
        el("preview-update").hidden = data.state !== "behind";
        return;
      }
      const messages = {
        current: "已是最新提交",
        behind: "有更新，上游领先 " + data.behind + " 个提交",
        ahead: "本地领先 " + data.ahead + " 个提交",
        diverged: "分支已分叉，本地领先 " + data.ahead + " 个提交、落后 " + data.behind + " 个提交",
        unseen: "上游有本地尚未获取的提交",
        archive: "本地缺少 Git 记录，无法比较版本",
        incomplete: "提交不同，当前历史不足以判断先后"
      };
      status.className = data.state === "current" ? "ok" : data.state === "ahead" ? "" : "warn";
      status.textContent = messages[data.state] || "无法比较提交";
      el("preview-update").hidden = !["behind","unseen"].includes(data.state);
      meta.textContent = "本地 " + (data.local || "未知") + " · 上游 " + data.upstream + " · " + clock(data.checkedAt);
    } catch {
      status.className = "warn";
      status.textContent = "检查失败，请检查面板连接后重试。";
    } finally {
      btn.disabled = false;
      channel.disabled = false;
      btn.lastElementChild.textContent = "检查更新";
    }
  }
  function init() {
    upgradePanel.init();
    el("update-channel").onchange = checkUpdates;
    el("check-updates").onclick = checkUpdates;
    el("routes").innerHTML=Object.entries(routes).map(([id,[label,symbol]])=>
      `${["tools","caps"].includes(id)?"<hr>":""}<button data-route="${id}">${icon(symbol)}${label}</button>`).join("");
    document.querySelectorAll("[data-icon]").forEach(n=>n.innerHTML=icon(n.dataset.icon));
    try {ui.theme=localStorage.getItem("winmcp:theme")==="light"?"light":"dark";}catch{}
    document.documentElement.dataset.theme=ui.theme;
    el("theme-btn").innerHTML=icon(ui.theme==="dark"?"sun":"moon");
    el("theme-btn").addEventListener("click",()=>{
      el("theme-btn").innerHTML=icon(ui.theme==="dark"?"sun":"moon");
      try {localStorage.setItem("winmcp:theme",ui.theme);} catch{}
    });
    el("period").onchange=renderChart;
    el("search-tool").oninput=activity;
    el("outcome").onchange=activity;
    el("add-client").onclick=()=>el("choose-client").showModal();
    el("close-choose").onclick=()=>el("choose-client").close();
    el("menu").onclick=()=>{document.body.classList.add("nav-open");el("scrim").hidden=false;};
    el("scrim").onclick=el("close-detail").onclick=close;
    el("manage").onclick=()=>{
      const c=clients.find(item=>item.key===selected);
      if(c?.gem){course.select("gemini");route("guide");}
      else {route("clients");setHub("devices");}
    };
    el("recheck").onclick=el("sync").onclick=async e=>{
      const button=e.currentTarget;
      button.disabled=true;
      await refresh();
      button.disabled=false;
      toast(el("offline").hidden?"已更新服务探测和授权记录":"刷新失败，面板未连接");
    };
    document.addEventListener("click",e=>{
      const btn=e.target.closest("button");
      if(!btn) return;
      const {route:target,start,client,guide}=btn.dataset;
      if(guide){course.select(guide);route("guide");}
      if(target) route(target);
      if(start){
        route("clients"); setHub(start);
        if(start==="gemini" && el("gem-register")) el("gem-register").open=true;
        const input=el(start==="gemini"?"gem-redirect":"inp-label");
        input?.focus();
      }
      if(client!==undefined){
        selected=clients[Number(client)]?.key;
        renderConnections();renderDetails();renderChart();
        if(!wide.matches) el("close-detail").focus();
      }
    });
    document.addEventListener("keydown",e=>{
      if(e.key==="Escape" && !document.querySelector("dialog[open]") && (document.body.classList.contains("nav-open") || (ui.tab==="overview" && selected))) close();
    });
    narrow.addEventListener("change",()=>{document.body.classList.remove("nav-open");renderDetails();});
    wide.addEventListener("change",close);
    new ResizeObserver(()=>{if(ui.tab==="overview" && ui.lastState)renderChart();}).observe(el("plot"));
    toolLibrary.init();
    course.init();
    const initial=location.hash.slice(1);
    route(Object.hasOwn(routes,initial)?initial:"overview");
    window.addEventListener("hashchange",()=>route(location.hash.slice(1)||"overview"));
  }
  return {init,render,route,status,icon};
})();
