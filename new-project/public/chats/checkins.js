const $=id=>document.getElementById(id);
const when=(ms,city)=>new Date(ms).toLocaleString('en-US',{
  timeZone:city==='Pensacola'?'America/Chicago':'America/New_York',
  weekday:'short',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'
});

export function setupCheckins(api,task) {
  const run=async(action,options={})=>{
    const result=await api(action,options);
    const panel=$('checkinList');
    panel.replaceChildren();
    $('checkinStatus').textContent=!result.enrolled?'Enable texting below first.':
      result.items.length?'Only a reply or the button below acknowledges a check-in.':'No check-ins scheduled.';
    for(const item of result.items) {
      const card=document.createElement('div');
      card.className='status';
      const title=document.createElement('strong');
      title.textContent=(item.daily?'Daily':'Once')+' · '+item.time+' '+item.city+' · Call after '+item.wait+' min';
      const details=document.createElement('p');
      details.textContent=item.status+(item.next?' Next text '+when(item.next,item.city)+'.':'');
      const buttons=document.createElement('div');
      buttons.className='row';
      if(item.pending) {
        const ack=document.createElement('button');
        ack.textContent='Got it · Stop backup call';
        ack.onclick=task(()=>run('checkin-ack',{id:item.id,due:item.lastDue}));
        buttons.append(ack);
      }
      const remove=document.createElement('button');
      remove.textContent='Remove';
      remove.onclick=task(async()=>{
        if(confirm('Remove this check-in and stop any remaining backup call? A call already in progress may still ring.')) {
          await run('checkin-remove',{id:item.id});
        }
      });
      buttons.append(remove);
      card.append(title,details,buttons);
      panel.append(card);
    }
  };
  $('refreshCheckins').onclick=task(()=>run('checkin-list'));
  $('addCheckin').onclick=task(async()=>{
    const time=$('checkinTime').value,city=$('checkinCity').value;
    const daily=$('checkinRepeat').value==='daily',wait=Number($('checkinDelay').value);
    if(!time) { $('checkinStatus').textContent='Choose a time first.'; return; }
    const {suffix,enrolled}=await api('checkin-list');
    if(!enrolled) return run('checkin-list');
    if(!confirm('Send a text to my phone ending in '+suffix+' at '+time+' '+city+' time '+(daily?'every day':'once')+
        ', then call once after '+wait+' minutes without acknowledgment? Twilio charges apply.')) return;
    await run('checkin-add',{time,city,daily,wait,confirm:suffix});
    $('checkinStatus').textContent='Saved. Check the next text time below.';
  });
  return ()=>run('checkin-list');
}
