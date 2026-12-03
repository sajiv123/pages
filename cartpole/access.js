'use strict';
let accessEnabled = true, accessState = null, accessTimer = null, accessPolling = false;
let managerHardware = null, managerHardwarePolling = false, publicVideoTimer=null;
let googleNonce = '', lastActivitySent = 0, accessServerOffset = 0, accessReceivedAt = 0;

function accessText(id, text) { $(id).textContent = text; }
function timeLeft(seconds) {
  seconds = Math.max(0, Math.ceil(seconds));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}
function controlUI() {
  if (!accessEnabled) return;
  const state=accessState,allowed=Boolean(state?.can_control),user=state?.user||identity;
  window.portalCanControl=allowed;
  window.portalAnalyticsChanged?.(Boolean(state?.manager));
  window.portalPresenceChanged?.();
  window.portalCameraAccessChanged?.();
  if(typeof renderDisturbance==='function')renderDisturbance();
  $('upload').disabled=!allowed;
  $('competition-submit').disabled=!allowed;
  if(window.portalRenderDemoControls)window.portalRenderDemoControls();
  else for(const id of ['controller','policy']){
    const button=$('demo-'+id);button.disabled=Boolean(window.portalDemoSubmitting)||!allowed||!window.portalDemoAvailability?.includes(id);
    button.title=window.portalDemoSubmitting?'Submitting demo':!allowed?'Join the queue and wait for your turn':window.portalDemoAvailability===undefined?'Loading demo controls':!window.portalDemoAvailability.includes(id)?'This demo is unavailable':'';
  }
  if(user&&typeof window.portalEnsureDemos==='function')window.portalEnsureDemos();
  const index=state?.queue.findIndex(row=>row.owner===state.user?.id)??-1;
  $('join-control').disabled=!state?.user?.member||Boolean(state?.control_paused);
  $('join-control').hidden=allowed||index>=0;
  $('leave-control').hidden=!(allowed||index>=0);
  $('leave-control').disabled=!state?.user||!(allowed||index>=0);
  $('leave-control').textContent=allowed?'End session':'Leave queue';
  $('keep-control').hidden=!allowed;
  $('keep-control').textContent='I’m still here';
  $('google-signout').hidden=!user;
  $('master-panel').hidden=!state?.manager||(typeof activeView!=='undefined'&&activeView==='docs');
  $('access-toggle').hidden=!state?.manager||(typeof activeView!=='undefined'&&activeView==='docs');
  $('google-signin').hidden=Boolean(user);
  $('account-name').hidden=!user;
  if(user)$('account-name').textContent=user.display_name?.trim()||user.email||'Signed in';
  let status='';
  if(state?.control_paused)status='System paused by manager';
  else if(state?.user&&!state.user.member)status='Queue access blocked';
  else if(allowed&&state.active){
    const elapsed=Math.max(0,(Date.now()-accessReceivedAt)/1000);
    status='Your turn · '+timeLeft(state.active.remaining_seconds-elapsed)+' left · ends after '+timeLeft(state.active.idle_remaining_seconds-elapsed)+' idle';
  }else if(index>=0)status='Waiting · position '+(index+1);
  else if(state?.draining)status='Finishing previous run';
  else if(!user)status='';
  else if(state?.active)status='Another user’s turn';

  accessText('control-status',status);
}
window.portalAccessChanged = controlUI;

function renderAccess(state) {
  accessState = state; accessReceivedAt = Date.now();
  accessServerOffset = state.server_time * 1000 - Date.now();
  accessText('queue-summary',state.queue.length+' waiting');
  const list = $('control-queue'); list.replaceChildren();
  for (const row of state.queue) {
    const li = document.createElement('li');
    li.textContent = row.display_name + (row.owner === state.user?.id ? ' (you)' : '');
    if (state.manager) {
      li.append(action('Remove', () => accessAction('/api/master/queue/remove', {owner: row.owner})));
      const index = state.queue.indexOf(row);
      if (index > 0) li.append(action('Move up', () => {
        const owners = state.queue.map(entry => entry.owner);
        [owners[index-1], owners[index]] = [owners[index], owners[index-1]];
        return accessAction('/api/master/queue/order', {owners});
      }));
    }
    list.append(li);
  }
  if (!state.queue.length) {
    const li = document.createElement('li'); li.textContent = 'No one is waiting.'; list.append(li);
  }
  if(typeof updateVideoPause==='function')updateVideoPause(state.video_paused);
  if (state.manager) { renderMaster(state);refreshManagerHardware(); if(typeof refreshReviews==='function')refreshReviews(); }
  controlUI();
}

function renderMaster(state) {
  $('manager-pause-system').textContent=state.control_paused?'Resume system':'Pause system';
  $('manager-pause-video').textContent=state.video_paused?'Resume video':'Pause video';
  $('manager-system-status').textContent=(state.control_paused?'System paused. New turns are blocked; active work is stopping.':'Queue open.')+' '+(state.video_paused?'Live video paused.':config.public_video?'Live view: public.':'Live view: managers only.');
  renderHardwareControls();
  const users = $('master-users'); users.replaceChildren();
  if (state.active) {
    const active = document.createElement('p');
    active.textContent = 'In session: ' + state.active.display_name + ' · ' + timeLeft(state.active.remaining_seconds) + ' left. ';
    active.append(action('End session', () => accessAction('/api/master/queue/remove', {owner:state.active.owner})));
    users.append(active);
  }
  for (const user of state.users || []) {
    const row = document.createElement('article'); row.className = 'access-member';
    const label = document.createElement('span');
    const secondsAgo = Math.max(0, (Date.now()+accessServerOffset)/1000-user.last_seen);
    label.textContent = user.display_name + ' · ' + user.email + ' · ' + (secondsAgo < 30 ? 'online' : 'last seen ' + Math.floor(secondsAgo/60) + 'm ago');
    row.append(label, action(user.member ? 'Block user' : 'Unblock user', () => accessAction('/api/master/member', {owner:user.id, allowed:!user.member})));
    if (user.member && state.active?.owner !== user.id && !state.queue.some(entry => entry.owner === user.id)) {
      row.append(action('Add to queue', () => accessAction('/api/master/queue/add', {owner:user.id})));
    }
    users.append(row);
  }
  const history = $('master-history'); history.replaceChildren();
  const title = document.createElement('h3'); title.textContent = 'Recent sessions'; history.append(title);
  for (const session of (state.history || []).slice(0, 10)) {
    const row = document.createElement('p');
    const user = state.users.find(user => user.id === session.owner);
    row.textContent = (user?.email || session.owner) + ' · ' + new Date(session.started*1000).toLocaleString() + ' · ' + (session.reason || 'active');
    history.append(row);
  }
}

async function pollAccess() {
  clearTimeout(accessTimer);
  if (!accessEnabled || accessPolling) return;
  accessPolling = true;
  const credential = token;
  try {
    if (credential) {
      const state = await api('/api/control');
      if (credential === token) renderAccess(state);
    }
    else { accessState = null; controlUI(); }
  } catch (error) {
    if (credential !== token) return;
    // A failed status request disables controls until authority is confirmed.
    if (error.status === 401 || error.status === 403) clearGoogleLogin();
    accessState = null; controlUI(); accessText('control-status', error.message);
  } finally {
    accessPolling = false; accessTimer = setTimeout(pollAccess, 5000);
  }
}
async function accessAction(path, body = {}) {
  try { renderAccess(await api(path, body)); }
  catch (error) { accessText('control-status', error.message); }
}
$('join-control').onclick = () => accessAction('/api/control/join');
$('leave-control').onclick = () => accessAction('/api/control/leave');
$('keep-control').onclick = () => accessAction('/api/control/activity');

async function publicView() {
  config = await api('/api/config');
  updateVideoPause(config.video_paused); updateCameraAccess(); pollAngles();
}
async function pollPublicVideo(){
  clearTimeout(publicVideoTimer);
  try{await publicView();}catch(error){cameraConnectionUnavailable();}
  publicVideoTimer=setTimeout(pollPublicVideo,5000);
}
function renderHardwareControls(){
  const disabled=!accessState?.control_paused||!managerHardware||managerHardware.busy||managerHardware.active_job;
  for(const id of ['manager-reference','manager-home','manager-recover'])$(id).disabled=disabled;
  if(!managerHardware)return;
  const latest=managerHardware.operations[0];
  const label={'capture-hanging':'Hanging reference',home:'Cart homing',recover:'Rig recovery'}[latest?.kind]||'Maintenance';
  $('manager-hardware-status').textContent=managerHardware.active_job?'Waiting for the hardware run to stop.':latest?(label+' · '+latest.status+(latest.error?' · '+latest.error:'')):'Ready for a maintenance action.';
}
async function refreshManagerHardware(){
  if(managerHardwarePolling)return;managerHardwarePolling=true;const credential=token;
  try{const state=await api('/api/master/hardware');if(credential!==token)return;managerHardware=state;renderHardwareControls();}
  catch(error){if(credential===token)$('manager-hardware-status').textContent=error.message;}
  finally{managerHardwarePolling=false;}
}
async function runManagerHardware(kind){
  const prompt=({'capture-hanging':'Save the current stationary pole position as hanging? Let the pole hang fully down before continuing.',home:'Run physical cart homing? The cart will travel to the rail switches and return to center.',recover:'Check readiness and clear maintenance? The system stays paused until you resume it.'})[kind];
  if(!window.confirm(prompt))return;
  try{managerHardware=await api('/api/master/hardware',{kind,confirmed:true});renderHardwareControls();}
  catch(error){$('manager-hardware-status').textContent=error.message;}
}
$('manager-reference').onclick=()=>runManagerHardware('capture-hanging');
$('manager-home').onclick=()=>runManagerHardware('home');
$('manager-recover').onclick=()=>runManagerHardware('recover');
$('manager-pause-system').onclick=()=>accessAction('/api/master/settings',{control_paused:!accessState?.control_paused});
$('manager-pause-video').onclick=()=>accessAction('/api/master/settings',{video_paused:!accessState?.video_paused});
async function signOutGoogle() {
  try { if (token) await api('/api/auth/logout', {}); }
  catch (error) { accessText('signin-status', 'Signed out of this tab. The server session will expire if the connection is unavailable.'); }
  token = ''; identity = null; accessState = null;
  sessionStorage.removeItem('cartpole-token');
  jobs = []; renderJobs();
  $('connection').textContent = 'Manager-only live view';
  document.body.classList.remove('connected');
  clearPrivateViews();
  window.google?.accounts.id.disableAutoSelect();
  resetRunClock(); controlUI(); await prepareGoogle();
}
$('google-signout').onclick = signOutGoogle;
function clearPrivateViews(){
  window.portalClearAnalytics?.();
  window.PortalRunViewer?.clear();
  window.portalDemoAvailability=undefined;window.portalDemoCatalogError='';
  $('demo-retry').hidden=true;
  $('rig-status').hidden=true;
  $('result').open=false;$('result-body').textContent='Select a run to inspect its result.';
  $('manager-reviews').replaceChildren();$('competition-entries').replaceChildren();
  $('review-body').textContent='';$('review-dialog').close();$('approval-dialog').close();
  managerHardware=null;$('manager-hardware-status').textContent='';
  if(typeof refreshDrive==='function')refreshDrive();
}
function clearGoogleLogin() {
  token = ''; identity = null; accessState = null;
  sessionStorage.removeItem('cartpole-token');
  jobs = []; renderJobs(); resetRunClock();
  document.body.classList.remove('connected');
  clearPrivateViews(); controlUI();
}
window.portalLoginExpired = clearGoogleLogin;

async function receiveGoogle(response) {
  try {
    const result = await api('/api/auth/google', {credential:response.credential, nonce:googleNonce});
    token = result.token; sessionStorage.setItem('cartpole-token', token);
    accessText('signin-status', '');
    await refresh(); await pollAccess();
  } catch (error) { accessText('signin-status', error.message); $('signin-retry').hidden = false; await prepareGoogle(); }
}
async function prepareGoogle() {
  const clientId = deployment.googleClientId || window.portalGoogleClientId;
  if (!clientId || !window.google) return;
  try {
    googleNonce = (await api('/api/auth/challenge')).nonce;
    window.google.accounts.id.initialize({client_id:clientId, nonce:googleNonce, callback:receiveGoogle, auto_select:false});
    $('google-signin').replaceChildren();
    window.google.accounts.id.renderButton($('google-signin'), {type:'standard', theme:'outline', size:'medium', text:'signin_with'});
    $('signin-retry').hidden = true;
    accessText('signin-status', '');
  } catch (error) { accessText('signin-status', 'Google sign-in is unavailable: ' + error.message); $('signin-retry').hidden = false; }
}

async function sendHumanActivity(event) {
  if (!event.isTrusted || document.hidden || !accessState?.can_control || Date.now()-lastActivitySent < 15000) return;
  lastActivitySent = Date.now();
  // Only actual input renews idle time. Watching, polling, focus and video do not.
  try { renderAccess(await api('/api/control/activity', {})); }
  catch (error) { accessText('control-status', error.message); await pollAccess(); }
}
document.addEventListener('pointerdown', sendHumanActivity);
document.addEventListener('keydown', sendHumanActivity);

async function loadGoogle() {
  if (window.google?.accounts?.id) return prepareGoogle();
  let script = document.getElementById('google-identity-script');
  if (script) script.remove();
  script = document.createElement('script'); script.id = 'google-identity-script';
  script.src = 'https://accounts.google.com/gsi/client'; script.async = true;
  script.onload = prepareGoogle;
  script.onerror = () => {
    accessText('signin-status', 'Google sign-in could not load. Check your connection and retry.');
    $('signin-retry').hidden = false;
  };
  document.head.append(script);
}
function showAccessConnectionError(error) {
  const network = !error.status && (error.name === 'TypeError' || error.name === 'AbortError' || /fetch|abort|network/i.test(error.message || ''));
  if (!network) { accessText('signin-status', error.message + ' Retry when the connection is available.'); return; }
  accessText('signin-status', 'Cannot reach the rig. ');
  $('signin-retry').textContent = 'Retry connection';
  if (apiOrigin && apiOrigin !== location.origin) {
    const link = document.createElement('a');
    link.href = apiURL('/#demo'); link.target = '_blank'; link.rel = 'noopener';
    link.textContent = 'Open the direct portal';
    $('signin-status').append(link);
    $('signin-status').append(document.createTextNode(' or check this site’s local-network permission.'));
  } else $('signin-status').append(document.createTextNode('Check the connection and retry.'));
}
async function bootAccess() {
  controlUI();
  $('signin-retry').hidden = true;
  $('signin-retry').textContent = 'Retry sign-in';
  accessText('signin-status', 'Loading sign-in…');
  // Authentication boot does not depend on camera/config requests succeeding.
  pollPublicVideo();
  try {
    const settings = await api('/api/auth/config');
    if (!settings.enabled || !settings.google_client_id) throw new Error('Google sign-in is not configured on the portal server.');
    window.portalGoogleClientId = settings.google_client_id;
    loadGoogle();
    if (token) await refresh();
    await pollAccess();
    if(typeof pollOwnedData==='function')pollOwnedData();
  } catch (error) {
    showAccessConnectionError(error);
    $('signin-retry').hidden = false;
  }
}
$('signin-retry').onclick = bootAccess;
bootAccess();
