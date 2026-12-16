const course = (() => {
  const tracks={
    gemini:["Gemini 网页版","globe",[
      ["检查服务","确认 OAuth 通道","打开诊断日志，检查 MCP 服务、OAuth 授权服务、OAuth 桥接和隧道。到客户端页查看设备 PIN，首次使用时设置并保存。","本机四项探测通过，设备 PIN 显示已设置。","隧道就绪只说明本机已连接。公网仍不可达时，检查域名和转发配置。","检查服务","logs","本机服务","OAuth 桥接","就绪"],
      ["填写地址","在 Gemini 新建连接器","打开 Gemini 的「关联的应用」，在「自定义」里添加 MCP 服务器。将下方 OAuth 地址填入服务器网址，展开其他设置，复制该账号的重定向 URI。","获得一条以 Google 回调域名开头的完整地址。","不要使用普通客户端端点。找不到重定向地址时，先确认连接方式为 OAuth。","复制 OAuth 地址","oauth","Gemini","服务器网址","复制重定向 URI"],
      ["登记账号","把回调地址登记到 WinMCP","进入客户端页，展开「登记 Gemini 账号」。填写备注，原样粘贴重定向 URI，生成并复制客户端 ID，再点「添加 / 更新账号」。","账号出现在列表中。首次使用时会显示待授权。","不同账号的回调地址可能不同。请使用刚刚复制的完整值，不要改动末尾字符。","登记账号","register","WinMCP","重定向 URI","生成 ID"],
      ["完成授权","返回原来的 Gemini 弹窗","粘贴刚才的客户端 ID，客户端密钥留空。继续后核对授权页域名，在 WinMCP 授权页输入设备 PIN 并确认。","返回 Gemini 后，面板能看到新的令牌签发记录。","回调不匹配时，核对当前 Google 账号、客户端 ID 和重定向 URI 是否来自同一次登记。","查看账号","accounts","Gemini","客户端 ID","继续授权"],
      ["验证调用","确认工具实际可用","在 Gemini 中选中 WinMCP，发送下方测试指令。确认工具调用记录中出现 ping，检查返回内容。","工具返回 pong。仅看到账号已登记还不能确认调用成功。","若显示续期待确认，先发起一次调用再看签发记录。仍失败时，检查当前账号的关联状态和诊断日志。","复制测试指令","ping","Gemini","ping","pong"]
    ]],
    client:["其他客户端","plug",[
      ["选择端点","先确定客户端运行位置","本机应用可用回环地址。运行在云端的客户端需要公网 HTTPS 端点，在高级网关配置中核对自己的域名。","端点包含协议、主机和完整 MCP 路径。","云端无法访问你电脑的 127.0.0.1。不要把 Gemini 的 OAuth 地址填入普通连接器。","复制本机端点","local","MCP 客户端","服务器网址","选择端点"],
      ["创建配对","为每个客户端签发独立密钥","在「其他客户端」输入可识别的备注。检查机主权限选项，只对确实需要管理本机的客户端保留勾选。核对后再签发。","成功后可在本次页面中复制连接参数。","密钥只交给受信任的客户端，勿发到聊天或截图。丢失后可吊销旧配对并重新签发。","前往签发","mint","WinMCP","客户端备注","签发密钥"],
      ["填写请求头","在客户端配置连接","支持 JSON 导入时复制对应配置。手动配置时，Authorization 的值使用 Bearer 加一个空格和密钥。若只有 Token 栏，仅填密钥原值。身份头按面板生成值填写。","客户端能初始化并列出工具。","401 时检查是否重复填写 Bearer、密钥是否被吊销，以及是否选对了端点。","查看连接参数","mint","连接设置","Authorization","保存配置"],
      ["验证调用","检查实际工具响应","让客户端只调用 ping 并返回工具结果。用已配对设备页的最近使用时间交叉检查。","工具返回 pong，客户端可继续调用授权范围内的工具。","若能列出工具却无法使用，检查身份头、认证模式以及目标工具是否仅限机主。","复制测试指令","ping","MCP 客户端","ping","pong"]
    ]],
    browser:["浏览器桥","panel-top",[
      ["检查中继","检查本地浏览器桥","打开浏览器桥页，查看中继监听状态。若已运行，直接进入下一步。未启动时请通过 WinMCP 启动器启动服务。","中继显示运行中，尚未加载扩展时可显示等待连接。","中继无法启动时，检查端口占用和守护进程日志，运行包无需另装 Node.js。","查看浏览器桥","browser","本机","浏览器桥","检查状态"],
      ["加载扩展","在 Chrome 加载扩展目录","打开 chrome://extensions，开启开发者模式，选择「加载已解压的扩展程序」，选中下方的 extension 文件夹。每个需要连接的浏览器配置分别加载。","扩展列表出现 WinMCP Browser Bridge。","选中包含 manifest.json 的扩展目录，不要选中它的上级目录。","复制扩展目录","extension","Chrome 扩展","开发者模式","加载已解压的扩展程序"],
      ["配对浏览器","核对浏览器身份","回到浏览器桥页查看已连浏览器。自动配对未完成时，打开扩展，将本机 bridge-token.txt 的内容粘贴到 Bridge token 并保存。","当前浏览器配置出现在连接列表。","请在对应的 Chrome 配置里操作。不要把桥接令牌填到 MCP 客户端密钥栏。","查看已连浏览器","browser","Browser Bridge","Bridge token","Save & connect"],
      ["验证连接","列出可用的浏览器配置","使用已授予机主权限的客户端，调用 browser_control 的 profiles 操作。核对返回的浏览器配置。","目标浏览器出现在结果中。","权限不足时先核对配对身份。没有对应配置时，检查该配置中扩展的连接状态。","复制测试指令","profiles","browser_control","profiles","已连接"]
    ]]
  };
  let track="gemini",step=0,paused=matchMedia("(prefers-reduced-motion: reduce)").matches;
  const active=()=>tracks[track][2][step];
  function diagram([,,,,,,key,title,field,button]){
    if (["logs","browser"].includes(key)) {
      const labels=key==="logs"?["MCP 服务","OAuth 授权与桥接","公网隧道"]:["本地中继","Chrome 扩展","浏览器配置"];
      return `<svg class="demo" viewBox="0 0 380 228" role="img" aria-label="${labels.join("，")}依次就绪">
        <path d="M55 44V185" stroke="var(--line-strong)" stroke-width="2"/>
        <path class="flow-path" d="M55 44V185" stroke="var(--green)" stroke-width="2"/>
        ${labels.map((name,i)=>`<g transform="translate(55 ${44+i*70})">
          <circle r="14" fill="var(--side)" stroke="var(--line-strong)"/>
          <g class="flow-step" style="animation-delay:${i*.75}s"><circle r="14" fill="var(--green-soft)" stroke="var(--green)"/>
          <path d="M-6 0l4 4 8-9" fill="none" stroke="var(--green)" stroke-width="2"/>
          <text x="277" y="5" text-anchor="end" font-size="13" fill="var(--green)">已就绪</text></g>
          <text x="32" y="5" font-size="15" fill="var(--text)">${name}</text></g>`).join("")}</svg>`;
    }
    if (key==="ping" || key==="profiles") {
      return `<svg class="demo" viewBox="0 0 380 228" role="img" aria-label="${field} 请求，返回 ${button}">
        <g text-anchor="middle" font-size="14" fill="var(--text)">
          <text x="62" y="33">客户端</text><text x="318" y="33">WinMCP</text>
          <path d="M62 48v155M318 48v155" stroke="var(--line-strong)" stroke-dasharray="5 5"/>
          <text x="190" y="80" font-family="monospace">${field}</text>
          <path d="M62 95h256l-8-5m8 5-8 5" stroke="var(--blue)" fill="none"/>
          <circle class="request-dot" cx="62" cy="95" r="5" fill="var(--blue)"/>
          <text x="190" y="153" fill="var(--green)">${button}</text>
          <path d="M318 168H62l8-5m-8 5 8 5" stroke="var(--green)" fill="none"/>
          <circle class="reply-dot" cx="318" cy="168" r="5" fill="var(--green)"/>
        </g></svg>`;
    }
    const sample={oauth:"https://oauth.example.com/mcp",register:"https://oauth-redirect.google…",accounts:"xxxx-xxxx-xxxx",local:"http://127.0.0.1:3000/mcp",mint:field==="Authorization"?"Bearer ••••••••••••":"我的客户端",extension:"chrome://extensions"}[key];
    return `<svg class="demo" viewBox="0 0 380 228" role="img" aria-label="${title}，${field}，${button}">
      <rect x="18" y="12" width="344" height="202" rx="8" fill="var(--panel)" stroke="var(--line-strong)"/>
      <path d="M18 51H362" stroke="var(--line)"/>
      <g fill="var(--muted)"><circle cx="38" cy="32" r="3"/><circle cx="49" cy="32" r="3"/><circle cx="60" cy="32" r="3"/></g>
      <text x="190" y="37" text-anchor="middle" fill="var(--sec)" font-size="13">${title}</text>
      <text x="44" y="82" fill="var(--text)" font-size="14">${field}</text>
      <rect x="44" y="94" width="292" height="34" rx="4" fill="var(--surface-2)" stroke="var(--blue)"/>
      <clipPath id="typing"><rect class="type-line" x="55" y="97" width="270" height="28"/></clipPath>
      <text clip-path="url(#typing)" x="56" y="116" font-family="monospace" font-size="13" fill="var(--sec)">${sample}</text>
      <g class="demo-target"><rect x="134" y="156" width="202" height="36" rx="5" fill="#2161d7"/><text x="235" y="179" text-anchor="middle" fill="white" font-size="14">${button}</text></g>
      <g class="pointer"><path d="M0 0L3 22l5-6 5 9 5-3-5-9 8-1Z" stroke="#111827" stroke-width="1.4" fill="white"/></g>
    </svg>`;
  }
  function value(){
    const d=ui.lastState;
    return {oauth:d?.gemini?.resourceUrl,local:d?.endpoints?.local,extension:d?.browserBridge?.extensionDir,
      ping:"请只调用 WinMCP 的 ping 工具，返回工具的实际结果。",profiles:"请调用 browser_control，action 设为 profiles，只列出浏览器配置。"}[active()[6]];
  }
  function sync(){
    if(!el("course-value"))return;
    const v=value();
    const needed=["oauth","local","extension","ping","profiles"].includes(active()[6]);
    el("course-value").hidden=!needed;
    el("course-value").textContent=v || "当前配置中没有对应地址";
    el("course-action").disabled=needed&&!v;
    el("course").classList.toggle("paused",paused||document.hidden);
  }
  function show(){
    el("course").classList.toggle("still",paused);
    const items=tracks[track][2], item=active();
    const [label,title,body,pass,tip,action]=item;
    el("course").innerHTML=`<div class="segments">${Object.entries(tracks).map(([key,[name,ic]])=>`<button data-track="${key}" aria-pressed="${track===key}">${dashboard.icon(ic)}${name}</button>`).join("")}</div>
      <div class="lesson-steps" style="--count:${items.length}">${items.map(([name],i)=>`<button data-lesson="${i}" aria-current="${step===i?"step":"false"}"><span>0${i+1}</span>${name}</button>`).join("")}</div>
      <div class="lesson">
        <div class="instructions"><small>第 ${step+1} 步 / 共 ${items.length} 步</small><h2>${title}</h2><p>${body}</p>
          <code id="course-value"></code>
          <button class="primary-action" id="course-action">${dashboard.icon(["oauth","local","extension","ping","profiles"].includes(item[6])?"copy":"arrow-up-right")}${action}</button>
          <div class="expect">${dashboard.icon("circle-check")}<div><strong>预期结果</strong><p>${pass}</p></div></div>
          <details class="trouble"><summary>没有出现预期结果？</summary><p>${tip}</p></details>
        </div>
        <div class="walkthrough"><div><small>操作示意</small><button class="link-action" id="pause-demo">${paused?"播放演示":"暂停演示"}</button></div>${diagram(item)}</div>
      </div>
      <div class="lesson-nav"><button class="btn-sm" data-lesson="${step-1}" ${step?"":"disabled"}>上一步</button><button class="primary-action" ${step===items.length-1?'data-route="overview"':'data-lesson="'+(step+1)+'"'}>${step===items.length-1?"返回总览":items[step+1][0]}${dashboard.icon("arrow-right")}</button></div>`;
    sync();
  }
  function select(key){track=key;step=0;}
  function init(){
    document.addEventListener("visibilitychange",sync);
    el("course").onclick=e=>{
      const b=e.target.closest("button"); if(!b)return;
      if(b.dataset.track){select(b.dataset.track);show();}
      if(b.dataset.lesson!==undefined){step=Number(b.dataset.lesson);show();}
      if(b.id==="pause-demo"){paused=!paused;el("course").classList.remove("still");b.textContent=paused?"播放演示":"暂停演示";sync();}
      if(b.id==="course-action"){
        const key=active()[6];
        if(value())return copyText(value());
        if(["logs","browser"].includes(key))return dashboard.route(key);
        dashboard.route("clients"); setHub(key==="mint"?"clients":"gemini");
        if(key==="register" && el("gem-register")){el("gem-register").open=true;el("gem-redirect").focus();}
      }
    };
  }
  return {init,show,sync,select};
})();
