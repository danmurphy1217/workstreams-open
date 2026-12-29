// Routines page script. Served from /routines.js so it satisfies CSP script-src 'self'.
const $=id=>document.getElementById(id);
const el=(tag,text)=>{const e=document.createElement(tag);if(text!=null)e.textContent=text;return e;};
// Same convention as app.js api(): JSON POST, error text in {error}.
async function api(path,data){
  const r=await fetch(path,data?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{});
  const out=await r.json().catch(()=>({error:'Unexpected response.'}));
  if(!r.ok)throw Error(out.error||'Request failed.');
  return out;
}
function error(msg){$('error').textContent=msg;$('error').hidden=!msg;}
const when=v=>v==null?'—':new Date(v).toLocaleString();
function schedule(s){
  if(s.kind==='interval')return 'Every '+s.everyMinutes+' min';
  return 'Daily '+s.at+' (UTC'+(s.utcOffsetMinutes>=0?'+':'')+s.utcOffsetMinutes/60+')';
}
function result(r){
  if(!r)return '—';
  return r.status+(r.reason?': '+r.reason:'')+' · '+when(r.at);
}
async function act(path,label,btn){
  if(label==='Delete'&&!confirm('Delete this routine?'))return;
  btn.disabled=true;error('');
  try{await api(path,{});await load();}catch(e){error(e.message);btn.disabled=false;}
}
async function load(){
  try{
    const list=await api('/api/routines');
    $('rows').replaceChildren(...(list.length?list.map(r=>{
      const tr=el('tr'),name=el('td');
      name.append(el('strong',r.title),el('br'),el('small',r.repo));
      const state=el('td',r.blocker?'Blocked':r.claim||r.activeRunId?'Running':r.enabled?'Enabled':'Paused');
      if(r.blocker){state.className='blocker';state.append(el('br'),el('small',r.blocker.reason));}
      const actions=el('td');
      for(const [label,verb] of [[r.enabled&&!r.blocker?'Pause':'Enable',r.enabled&&!r.blocker?'pause':'enable'],['Delete','delete']]){
        const b=el('button',label);b.type='button';
        b.onclick=()=>act('/api/routines/'+r.id+'/'+verb,label,b);
        actions.append(b,' ');
      }
      tr.append(name,el('td',schedule(r.schedule)),state,el('td',when(r.nextRunAt)),el('td',result(r.lastResult)),actions);
      return tr;
    }):[(()=>{const tr=el('tr'),td=el('td','No routines yet.');td.colSpan=6;tr.append(td);return tr;})()]));
  }catch(e){error(e.message);}
}
$('create').onsubmit=async e=>{
  e.preventDefault();error('');
  const f=e.target,btn=f.querySelector('button[type=submit]');
  if(!f.confirm.checked)return error('Confirm before creating a routine.');
  const checks=f.checks.value.split('\n').map(l=>l.trim()).filter(Boolean).map(l=>{
    const [command,...args]=l.split(/\s+/);return {command,args};
  });
  const schedule=f.kind.value==='interval'
    ?{kind:'interval',everyMinutes:Number(f.every.value)}
    :{kind:'daily',at:f.at.value,utcOffsetMinutes:-new Date().getTimezoneOffset()};
  btn.disabled=true;
  try{
    await api('/api/routines',{title:f.title.value,repo:f.repo.value,goal:f.goal.value,checks,schedule,includedOnlyConfirmed:true});
    f.reset();await load();
  }catch(err){error(err.message);}
  btn.disabled=false;
};
load();setInterval(load,30000);
