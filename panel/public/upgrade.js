const upgradePanel = (() => {
  let plan, timer, running=false, failures=0;
  async function api(action,body) {
    const response=await fetch("/api/updates/"+action,{
      ...(body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{}),
      signal:AbortSignal.timeout(action==="preview"?220000:8000)
    });
    const data=await response.json();
    if(!response.ok || !data.ok)throw new Error(data.error||"请求失败");
    return data;
  }
  function show(job) {
    const box=el("update-job");
    box.hidden=false;
    const [title,progress,detail,reload]=box.children;
    title.textContent=job.message;
    title.className=job.running?"":job.phase==="done"?"ok":"warn";
    progress.hidden=!job.running;
    const i=["prepare","install","build","switch","restart","health","panel"].indexOf(job.phase);
    if(i<0)progress.removeAttribute("value");else progress.value=i+1;
    detail.textContent=job.local?"版本 "+job.local.slice(0,8)+" → "+job.target.slice(0,8):"";
    if(job.updatedAt) detail.textContent+=" · "+new Date(job.updatedAt).toLocaleString();
    if(job.backup) detail.textContent+=" · 恢复点 "+job.backup;
    reload.hidden=job.phase!=="done";
    running=!!job.running;
    el("check-updates").disabled=running;
    el("rollback-update").disabled=running;
    el("update-channel").disabled=running;
    if(running)el("preview-update").hidden=true;
    if(running) schedule();
  }
  function schedule() {
    clearTimeout(timer);
    if(!document.hidden)timer=setTimeout(resume,1800);
  }
  async function resume() {
    clearTimeout(timer);
    try {
      const {job}=await api("status");
      failures=0;
      if(job)show(job);
    } catch {
      if(running && ++failures<65) schedule();
      else if(running)show({phase:"unknown",message:"面板暂未恢复，请重新打开系统设置查看进度。"});
    }
  }
  function init() {
    const preview=el("preview-update"),modal=el("upgrade-confirm");
    el("update-job").querySelector("button").onclick=()=>location.reload();
    el("upgrade-cancel").onclick=()=>modal.close();
    preview.onclick=()=>prepare(false);
    el("rollback-update").onclick=()=>prepare(true);
    async function prepare(rollback){
      el("update-channel").disabled=el("rollback-update").disabled=true;
      preview.disabled=el("check-updates").disabled=true;
      preview.textContent="正在获取变更…";
      try {
        ({plan}=await api("preview",{channel:el("update-channel").value,rollback}));
        el("upgrade-title").textContent=rollback?"回滚并重启 WinMCP":"更新并重启 WinMCP";
        el("upgrade-apply").textContent=rollback?"确认回滚并重启":"确认更新并重启";
        const stable=plan.channel==="stable";
        el("upgrade-summary").textContent=stable ? plan.local+" → "+plan.target+(rollback?"":" · "+(plan.bytes/1048576).toFixed(1)+" MB") :
          plan.local.slice(0,8)+" → "+plan.target.slice(0,8)+"\n"+plan.behind+" 个提交，涉及 "+plan.files+" 个文件"+(plan.behind>12?"，显示最近 12 个提交":"");
        const items=stable?plan.notes.split(/\r?\n/).filter(Boolean):plan.commits;
        el("upgrade-commits").replaceChildren(...items.map(text=>{
          const item=document.createElement("li");item.textContent=text;return item;
        }));
        modal.showModal();
      }catch(e){show({phase:"failed",message:e.message});}
      finally{preview.disabled=false;el("update-channel").disabled=el("rollback-update").disabled=el("check-updates").disabled=running;preview.textContent="查看更新";}
    };
    el("upgrade-apply").onclick=async()=>{
      modal.close();
      show({running:true,phase:"prepare",message:"正在提交更新请求"});
      clearTimeout(timer);
      try {show((await api("apply",{id:plan.id,confirmed:true})).job);}
      catch(e){show({phase:"failed",message:e.message});await resume();}
    };
    document.addEventListener("visibilitychange",()=>{if(!document.hidden && running)resume();});
  }
  return {init,resume};
})();
