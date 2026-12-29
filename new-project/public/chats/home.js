const $ = id => document.getElementById(id);
const when = ms => new Date(ms).toLocaleString([], {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'});

export function setupHome(api,task) {
  let version, original, loaded=false;
  function showProfile(data) {
    version=data.version;
    original=$('facts').value=data.facts.join('\n');
    $('useFacts').checked=data.enabled;
    $('factBadge').textContent=data.enabled && data.sharing ? data.facts.length + ' shared' : 'Paused';
    $('factState').textContent=!data.sharing ? 'Project sharing is off. Choose Texts only or Calls and texts in Project memory above to use these preferences.' :
      data.enabled ? 'Available across projects in texts' + (data.calls ? ' and PIN-protected calls.' : '.') :
      'Saved privately. Recall is paused.';
    $('factEditor').hidden=false;
  }
  $('shared').ontoggle=task(async()=>{
    if ($('shared').open && version===undefined) showProfile(await api('profile-read'));
  });
  $('reloadFacts').onclick=task(async()=>{
    if (original!==$('facts').value && !confirm('Discard the changes in this editor?')) return;
    showProfile(await api('profile-read'));
  });
  $('saveFacts').onclick=task(async()=>{
    const facts=$('facts').value.split('\n').map(s=>s.trim()).filter(Boolean);
    if (!facts.length && original && !confirm('Erase all shared preferences? Your project notes will stay in place.')) return;
    showProfile(await api('profile-save',{version,enabled:$('useFacts').checked,facts}));
    $('factState').textContent='Saved. '+$('factState').textContent;
  });

  function showWatch(data) {
    loaded=true;
    const status=!data.enabled?'Off':data.stale?'Delayed':data.checked?'Running':'Starting';
    $('watchBadge').textContent=status;
    $('watchAlerts').checked=data.alerts;
    $('stopWatch').hidden=$('externalHealth').hidden=!data.enabled;
    $('startWatch').textContent=data.enabled?'Restart with these settings':'Start monitoring';
    $('watchState').textContent=[
      data.enabled ? (data.stale?'Check overdue. Restart monitoring.':data.checked?'Last automatic check '+when(data.checked)+'.':'Waiting for first check.') : 'Automatic checks are off.',
      data.providersAt && 'Provider checks '+when(data.providersAt)+'.',
      data.enabled && (data.alerts?'Issue texts on.':'Dashboard only.'),
      data.alerted && 'Last issue text '+data.delivery+' · '+when(data.alerted)+'.',
      data.sample && 'Showing a one-time check. No text sent.'
    ].filter(Boolean).join(' ');
    $('watchChecks').replaceChildren();
    for (const check of data.sample || data.checks) {
      const row=document.createElement('div');
      const value=document.createElement('strong');
      value.textContent=(check.issue?'! ':'')+check.state;
      if (check.issue) value.className='issue';
      row.append(check.label,value);
      $('watchChecks').append(row);
    }
    $('watchAuth').value='';
    $('watchAuth').hidden=true;
  }
  $('watchdog').ontoggle=task(async()=>{
    if ($('watchdog').open && !loaded) showWatch(await api('watch-read'));
  });
  for (const [id,action] of [['refreshWatch','watch-read'],['probeWatch','watch-check'],
      ['startWatch','watch-start'],['stopWatch','watch-stop']]) {
    $(id).onclick=task(async()=>showWatch(await api(action,{alerts:$('watchAlerts').checked})));
  }
  $('getHealth').onclick=task(async()=>{
    const {token}=await api('watch-token');
    const box=$('watchAuth');
    box.value=location.origin+'/api/watchdog-worker\nAuthorization: Bearer '+token;
    box.hidden=false;
    box.select();
  });
}
