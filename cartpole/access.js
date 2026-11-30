'use strict';
let accessEnabled = false, accessState = null, accessTimer = null, accessPolling = false;
let googleNonce = '', lastActivitySent = 0, accessServerOffset = 0, accessReceivedAt = 0;

function accessText(id, text) { $(id).textContent = text; }
function timeLeft(seconds) {
  seconds = Math.max(0, Math.ceil(seconds));
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}
function controlUI() {
  if (!accessEnabled) return;
  const state = accessState, allowed = Boolean(state?.can_control);
  window.portalCanControl = allowed;
  if (typeof renderDisturbance === 'function') renderDisturbance();
  $('upload').disabled = !allowed;
  for (const id of ['controller', 'policy']) $('demo-' + id).disabled = !allowed || !window.portalDemoAvailability?.includes(id);
  $('join-control').disabled = !state?.user?.member || allowed || state.queue.some(row => row.owner === state.user.id);
  $('leave-control').disabled = !state?.user || !(allowed || state.queue.some(row => row.owner === state.user.id));
  $('keep-control').hidden = !allowed;
  $('google-signout').hidden = !identity;
  $('master-panel').hidden = !state?.master;
  $('google-signin').hidden = Boolean(identity);
  if (!state) {
    accessText('control-status', 'Sign in with Google to join the queue. Video is open to everyone.');
  } else if (state.master) {
    accessText('control-status', 'Manager access. Sign in with Google to take a turn controlling the rig.');
  } else if (!state.user?.member) {
    accessText('control-status', 'Signed in as ' + (state.user?.email || 'a user') + '. Your queue access is blocked. Contact a manager.');
  } else if (allowed && state.active) {
    const elapsed = Math.max(0, (Date.now()-accessReceivedAt)/1000);
    accessText('control-status', 'You have control · ' + timeLeft(state.active.remaining_seconds-elapsed) + ' remaining · idle timeout in ' + timeLeft(state.active.idle_remaining_seconds-elapsed) + '.');
  } else if (state.draining) {
    accessText('control-status', 'Waiting for the previous worker to stop before handing over control.');
  } else {
    accessText('control-status', state.active ? state.active.display_name + ' has control. Join the queue for your turn.' : 'The rig is available. Join the queue to start your session.');
  }
}
window.portalAccessChanged = controlUI;

function renderAccess(state) {
  accessState = state; accessReceivedAt = Date.now();
  accessServerOffset = state.server_time * 1000 - Date.now();
  const list = $('control-queue'); list.replaceChildren();
  for (const row of state.queue) {
    const li = document.createElement('li');
    li.textContent = row.display_name + (row.owner === state.user?.id ? ' (you)' : '');
    if (state.master) {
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
  if (state.master) renderMaster(state);
  controlUI();
}

function renderMaster(state) {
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
  try {
    if (token) renderAccess(await api('/api/control'));
    else { accessState = null; controlUI(); }
  } catch (error) {
    // A failed status request disables controls until authority is confirmed.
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
  $('camera-start').disabled = !cameraAvailable();
  autoStartCamera(); pollAngles();
}
async function signOutGoogle() {
  try { if (token) await api('/api/auth/logout', {}); }
  catch (error) { accessText('signin-status', 'Signed out of this tab. The server session will expire if the connection is unavailable.'); }
  token = ''; identity = null; accessState = null;
  sessionStorage.removeItem('cartpole-token'); $('token').value = '';
  jobs = []; renderJobs();
  $('connection').textContent = 'Watching live';
  document.body.classList.remove('connected');
  window.google?.accounts.id.disableAutoSelect();
  controlUI(); await publicView(); await prepareGoogle();
}
$('google-signout').onclick = signOutGoogle;
const oldForget = $('forget').onclick;
$('forget').onclick = () => accessEnabled ? signOutGoogle() : oldForget();
const oldConnect = $('connect').onclick;
$('connect').onclick = async () => { oldConnect(); if (accessEnabled) await pollAccess(); };

async function receiveGoogle(response) {
  try {
    const result = await api('/api/auth/google', {credential:response.credential, nonce:googleNonce});
    token = result.token; sessionStorage.setItem('cartpole-token', token); $('token').value = '';
    accessText('signin-status', 'Signed in. Join the queue when you are ready.');
    await refresh(); await pollAccess();
  } catch (error) { accessText('signin-status', error.message); await prepareGoogle(); }
}
async function prepareGoogle() {
  const clientId = deployment.googleClientId || window.portalGoogleClientId;
  if (!clientId || !window.google) return;
  try {
    googleNonce = (await api('/api/auth/challenge')).nonce;
    window.google.accounts.id.initialize({client_id:clientId, nonce:googleNonce, callback:receiveGoogle, auto_select:false});
    $('google-signin').replaceChildren();
    window.google.accounts.id.renderButton($('google-signin'), {type:'standard', theme:'outline', size:'large', text:'signin_with'});
  } catch (error) { accessText('signin-status', error.message); }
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

async function bootAccess() {
  try {
    const settings = await api('/api/auth/config');
    if (!settings.enabled) return;
    accessEnabled = true;
    $('control-access').hidden = false; $('dev-access').hidden = true;
    $('environment').textContent = 'Public video · signed-in control';
    $('access-panel').querySelector('summary').textContent = 'Manager API key';
    $('access-panel').open = false;
    $('submission').hidden = false;
    $('operator-upload-note').textContent = 'Sign in with Google and join the queue to upload an experiment.';
    accessText('connection', token ? 'Checking sign-in' : 'Watching live');
    const cameraHint = $('camera-placeholder').querySelector('p');
    if (cameraHint) cameraHint.textContent = 'Live video is public. Preview availability depends on the camera service.';
    controlUI(); await publicView();
    window.portalGoogleClientId = settings.google_client_id;
    if (settings.google_client_id) {
      const script = document.createElement('script');
      script.src = 'https://accounts.google.com/gsi/client'; script.async = true;
      script.onload = prepareGoogle;
      script.onerror = () => accessText('signin-status', 'Google sign-in could not load. Check your connection and reload.');
      document.head.append(script);
    } else {
      accessText('signin-status', 'Google sign-in is awaiting the portal owner’s Google web client ID. Video remains public.');
    }
    await pollAccess();
  } catch (error) { accessText('signin-status', error.message); }
}
bootAccess();
