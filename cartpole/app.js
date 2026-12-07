'use strict';
const $ = id => document.getElementById(id);
const deployment = window.CARTPOLE_CONFIG || {};
const apiOrigin = deployment.apiOrigin || '';
const apiURL = path => apiOrigin + path;
let token = sessionStorage.getItem('cartpole-token') || '';
let identity = null;
let jobs = [], config = {}, activeView = 'demo';
let competitionEntries = [], driveState = null, dataPollTimer = null;
const temporarilyHiddenViews = new Set(['docs','compete']);
const activeJobStatuses = ['awaiting_approval','pending','claimed','running'];
const finishedJobStatuses = ['succeeded','failed','cancelled'];
let submittedDemoId = null;
let ownedJobsReady = false;
function isLiveView() { return ['demo','experiment','compete'].includes(activeView); }
let videoPlayer = null;
let demoCatalogLoading=false, demoCatalogRetryAt=0;
window.portalDemoSubmitting=false;
let disturbanceTimer=null, disturbancePolling=false, disturbanceState=null, disturbanceSending=false;
let rigStatusTimer = null, rigStatusPolling = false;
let runClock={job_id:null,phase:'idle',elapsed_s:0,duration_s:null}, runClockAnchor=0;
let runClockTimer=null, runClockTick=null, runClockPolling=false;
function demoIsBusy() {
  return Boolean(submittedDemoId) || jobs.some(job => activeJobStatuses.includes(job.status) &&
    !(job.id === runClock.job_id && finishedJobStatuses.includes(runClock.phase))) ||
    ['running','stopping'].includes(runClock.phase);
}
function renderDemoControls() {
  const submitting=Boolean(window.portalDemoSubmitting),busy=demoIsBusy(),allowed=window.portalCanControl!==false;
  for(const id of ['controller','policy']) {
    const button=$('demo-'+id),available=window.portalDemoAvailability?.includes(id);
    button.disabled=submitting||busy||!ownedJobsReady||!allowed||!available;
    button.title=submitting?'Submitting demo':busy?'Wait for the current run to finish':!allowed?'Join the queue and wait for your turn':!ownedJobsReady?'Checking current runs':window.portalDemoAvailability===undefined?'Loading demo controls':!available?'This demo is unavailable':'';
  }
}
window.portalRenderDemoControls=renderDemoControls;
function updateVideoPause(paused) {
  config.video_paused=Boolean(paused);
  if(paused){
    pauseCamera();$('camera-status').textContent='Video paused';
    $('camera-placeholder-title').textContent='Live video paused';
    $('camera-placeholder-note').textContent='A manager has paused streaming.';
    $('camera-error').textContent='';
  } else {
    $('camera-placeholder-title').textContent='Connecting to the camera';
    $('camera-placeholder-note').textContent='The live feed starts automatically.';
    autoStartCamera();
  }
}
function cameraAvailable() { return Boolean((config.public_video || (identity?.manager && token)) && config.camera_url && config.camera_available !== false && !config.video_paused); }
let cameraRunning = false;

async function request(path, body, signal) {
  const response = await fetch(apiURL(path), {
    redirect: 'error', signal,
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(token ? {Authorization: 'Bearer ' + token} : {}), ...(body === undefined ? {} : {'Content-Type': 'application/json'}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const error = new Error(data.error || `Request failed (${response.status})`);
    error.status = response.status; throw error;
  }
  return response;
}
async function api(path, body) {
  const abort = new AbortController(), timeout = setTimeout(() => abort.abort(), 15000);
  try { return await (await request(path, body, abort.signal)).json(); }
  finally { clearTimeout(timeout); }
}
function message(text) { $('message').textContent = text; }
function action(label, handler, quiet = true) {
  const button = document.createElement('button');
  button.type = 'button'; button.textContent = label;
  if (quiet) button.className = 'quiet';
  button.onclick = handler;
  return button;
}
function showView(view) {
  view = ({experiments:'experiment',live:'demo'})[view] || view;
  if (temporarilyHiddenViews.has(view)) { view='demo';location.hash='#demo'; }
  if (!['demo','docs','experiment','compete','data','analytics'].includes(view)) view = 'demo';
  if (view === 'analytics' && window.portalAnalyticsManager !== true) { view='demo';location.hash='#demo'; }
  activeView = view;
  $('encoder-feedback-panel').hidden=view!=='experiment';
  $('control-access').hidden = ['docs','analytics'].includes(view);
  $('master-panel').open = false;
  if(view==='docs'){ $('master-panel').hidden=true; $('access-toggle').hidden=true; }
  else window.portalAccessChanged?.();
  if (view !== 'data') window.TrialPlayback?.pause();
  if (['demo','experiment'].includes(view)) $(view+'-disturbance-host').append($('disturbance-panel'));
  for (const panel of document.querySelectorAll('.view')) panel.hidden = panel.id !== 'view-' + view;
  for (const button of document.querySelectorAll('[data-view]')) {
    const selected = button.dataset.view === view;
    button.classList.toggle('active', selected);
    if (selected) button.setAttribute('aria-current', 'page'); else button.removeAttribute('aria-current');
  }
  document.title = 'Cartpole · ' + ({demo:'Demo',docs:'How it works',experiment:'Experiment',compete:'Compete',data:'Past data',analytics:'Analytics'})[view];
  if (!isLiveView()) pauseCamera();
  else {
    const host = $(({demo:'demo-live',experiment:'experiment-live-host',compete:'compete-live'})[view]);
    host.append($('live-lab'));
    autoStartCamera(); pollRunClock();
  }
  if (window.portalPagesReady) {
    if (['demo','experiment'].includes(view)) pollDisturbance();
    if (view === 'compete') refreshCompetition();
    if (view === 'data') refreshOwnedData();
    if (view === 'analytics') window.portalRefreshAnalytics?.();
  }
}
for (const button of document.querySelectorAll('[data-view]')) {
  button.hidden=temporarilyHiddenViews.has(button.dataset.view)||button.dataset.view==='analytics';button.disabled=button.hidden;
  button.onclick = () => { location.hash = button.dataset.view; };
}
window.addEventListener('hashchange', () => showView(location.hash.slice(1)));
showView(location.hash.slice(1) || 'demo');
$('access-toggle').onclick = () => { $('master-panel').open = true; $('master-panel').scrollIntoView({block:'center'}); };

function artifactFormat(filename) {
  const extension = filename.toLowerCase().split('.').pop();
  return ({py: 'Python controller', zip: 'Python project', json: 'Trained actor'})[extension] || null;
}
async function submissionArtifact(file) {
  if (!file || !artifactFormat(file.name)) throw new Error('Choose a Python file, ZIP project, or exported actor JSON.');
  const python = file.name.toLowerCase().endsWith('.py');
  const actor = file.name.toLowerCase().endsWith('.json');
  const limit = python ? 65536 : actor ? 1000000 : 8 * 1024 * 1024;
  if (file.size < 1 || file.size > limit) throw new Error(python ? 'Python files must be nonempty and at most 64 KiB.' : actor ? 'Actor JSON must be nonempty and at most 1,000,000 bytes (1 MB).' : 'ZIP projects must be nonempty and at most 8 MiB.');
  if (python) return {source: await file.text()};
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 16384) binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  return {artifact_base64: btoa(binary)};
}
function artifactInspection(job, artifact, bytes) {
  const heading = `${artifactFormat(job.filename) || 'Artifact'}: ${job.filename}\nSHA-256: ${artifact.sha256}\nSize: ${bytes.length.toLocaleString()} bytes`;
  if (job.filename.toLowerCase().endsWith('.py')) return heading + '\n\n' + new TextDecoder('utf-8', {fatal:true}).decode(bytes);
  const metadata = artifact.inspection || artifact.metadata;
  return heading + (metadata ? '\n\n' + JSON.stringify(metadata, null, 2) : '\n\nDownload the submitted artifact to inspect its contents.');
}
function offerArtifactDownload(job, bytes, buttonId = 'artifact-download') {
  const button = $(buttonId); button.hidden = false;
  button.onclick = () => {
    const url = URL.createObjectURL(new Blob([bytes], {type:'application/octet-stream'}));
    const link = document.createElement('a'); link.href = url; link.download = job.filename;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  };
}
let experimentSubmission = null;
let experimentJobId = sessionStorage.getItem('cartpole-experiment-job');
window.portalExperimentSubmitting = false;
function experimentFailure(job) {
  if (job.result?.error === 'policy_abstained') return 'Controller returned no action (None), so the trial stopped. Check the controller’s observation checks and timing.';
  return job.result?.preflight_failure?.reason || job.result?.error || 'The trial stopped before completion. Open its run details.';
}
function renderExperimentStatus() {
  const host = $('experiment-status');
  if (!identity || !token) { host.textContent = 'Sign in and join the queue to run an experiment.'; return; }
  const job = jobs.find(row => row.id === experimentJobId);
  if (!job) { host.textContent = 'Validated uploads enter the rig queue automatically during your turn.'; return; }
  const labels = {pending:'Queued. The worker will prepare the rig automatically.', claimed:'Preparing the rig and controller…', running:'Experiment running.', succeeded:'Experiment completed. Its recording is in Past data.', cancelled:'Experiment cancelled.'};
  host.textContent = job.status === 'failed' ? 'Experiment stopped: ' + experimentFailure(job) : labels[job.status] || 'Checking experiment status…';
}
function runRow(job) {
  const row = document.createElement('article'); row.className = 'run';
  const title = document.createElement('div'); title.className = 'run-title';
  const filename = document.createElement('strong'); filename.textContent = window.PortalRunNames.runName(job);
  const status = document.createElement('span'); status.className = 'status'; status.dataset.state = job.status;
  status.textContent = job.status.replaceAll('_', ' ');
  title.append(filename, status);
  const detail = document.createElement('small');
  detail.textContent = `${job.duration} seconds · ${job.source === 'simulation' ? 'Simulation' : 'Physical rig'} · ${new Date(job.created * 1000).toLocaleString()}`;
  row.append(title, detail);
  if (job.status === 'failed') {
    const parts = [job.result?.error === 'policy_abstained' ? experimentFailure(job) : job.result?.error, job.result?.preflight_failure?.reason,
      job.result?.executor_fault_name === 'NONE' ? null : job.result?.executor_fault_name]
      .filter(value => typeof value === 'string' && value.length).map(value => value.slice(0, 1024));
    if (parts.length) {
      const failure = document.createElement('p'); failure.className = 'run-failure';
      failure.textContent = 'Run failed: ' + parts.join(' · '); row.append(failure);
    }
  }
  if(job.result?.recording?.status==='offloaded'){
    const note=document.createElement('small');note.textContent='Recording archived off the rig.';row.append(note);
  }
  return row;
}
function hasRecording(job) { return ['available','drive'].includes(job.result?.recording?.status); }
async function downloadRecording(job, button) {
  button.disabled = true;
  try {
    const response = await request('/api/jobs/' + encodeURIComponent(job.id) + '/recording');
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a'); link.href = url; link.download = window.PortalRunNames.runName(job) + '.zip';
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch (error) { message(error.message); }
  finally { button.disabled = false; }
}
function downloadButton(job) {
  const button = action('Download bundle', () => downloadRecording(job, button));
  return button;
}
function renderJobs() {
  if(!identity||!token)ownedJobsReady=false;
  if(!identity||!token||jobs.some(job=>job.id===submittedDemoId&&finishedJobStatuses.includes(job.status)))submittedDemoId=null;
  renderDemoControls(); renderExperimentStatus();
  $('jobs').replaceChildren(); $('data-jobs').replaceChildren();
  const active = jobs.filter(job => ['awaiting_approval','pending','claimed','running'].includes(job.status));
  const past = jobs.filter(job => ['succeeded','failed','cancelled'].includes(job.status));
  $('run-count').textContent = String(active.length); $('empty').hidden = active.length > 0;
  $('data-empty').hidden = past.length > 0;
  $('data-empty-note').textContent=identity?'Completed runs and recordings appear here.':'Sign in to see your own data.';
  for (const job of active) {
    const row = runRow(job);
    const cancel = action(job.cancel_requested ? 'Stop requested' : 'Cancel run', async () => {
      cancel.disabled = true;
      try { await api('/api/jobs/' + job.id + '/cancel', {}); await refreshOwnedData(); }
      catch (error) { message(error.message); cancel.disabled = false; }
    }); cancel.disabled = job.cancel_requested; row.append(cancel); $('jobs').append(row);
  }
  for (const job of past) {
    const row = runRow(job), actions = document.createElement('div'); actions.className = 'run-actions';
    actions.append(action(hasRecording(job) ? 'View run' : 'View details', () => {
      if (hasRecording(job)) window.PortalRunViewer.open(job);
      $('artifact-download').hidden = true;
      $('result-body').textContent = JSON.stringify(job, null, 2);
      $('result').open = !hasRecording(job); if (!hasRecording(job)) $('result').scrollIntoView({block:'nearest'});
    }));
    if (hasRecording(job)) actions.append(downloadButton(job));
    const remove=action('Delete run',async()=>{
      if(!window.confirm('Delete this past run and its recording? Local recordings will be removed after processing finishes. Its Google Drive archive will be moved to Trash. Any competition entry will be withdrawn.'))return;
      remove.disabled=true;
      try{
        const result=await api('/api/jobs/'+job.id+'/delete',{confirmed:true});
        window.PortalRunViewer.clear();$('result-body').textContent='';$('result').open=false;
        await refreshOwnedData();await refreshCompetition();
        message(result.cleanup_pending?'Run removed. Recording deletion will finish after processing.':'Run deleted.');
      }catch(error){message(error.message);remove.disabled=false;}
    });remove.classList.add('quiet');actions.append(remove);
    if (job.archive?.web_url) {
      const link = document.createElement('a'); link.textContent = 'Open in Drive';
      link.href = job.archive.web_url; link.target = '_blank'; link.rel = 'noopener noreferrer';
      link.className = 'button-link quiet compact'; actions.append(link);
    }
    const note = document.createElement('small');
    note.textContent = job.archive?.status === 'uploaded' ? 'Saved to your private Google Drive.' :
      job.archive?.status === 'error' ? 'Drive upload needs attention. Your local recording is retained.' :
      hasRecording(job) ? 'Recording ready' : job.result?.recording?.status === 'offloaded' ? 'Archived off the rig' : 'No recording attached';
    row.append(note,actions); $('data-jobs').append(row);
  }
}
async function refreshReviews() { $('manager-reviews').replaceChildren(); }
async function refreshRigStatus() {
  const credential = token;
  if (!credential) return;
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 10000);
  try {
    const status = await (await request('/api/rig-status', undefined, abort.signal)).json();
    if (token !== credential) return;
    
    $('rig-status').hidden = !status.blocked;
    $('rig-status').textContent = status.blocked ? 'Rig under maintenance.' : '';
    $('rig-status').classList.toggle('blocked', status.blocked);
  } catch (error) {
    if (token !== credential) return;
    $('rig-status').hidden = false; $('rig-status').textContent = 'Rig status unavailable. Retry shortly.';
    $('rig-status').classList.add('blocked');
  } finally { clearTimeout(timeout); }
}
async function pollRigStatus() {
  clearTimeout(rigStatusTimer);
  if (!token || !identity || rigStatusPolling) return;
  rigStatusPolling = true;
  try { await refreshRigStatus(); }
  finally {
    rigStatusPolling = false;
    if (token && identity) rigStatusTimer = setTimeout(pollRigStatus, 5000);
  }
}
async function refresh() {
  try {
    identity = await api('/api/me');
    ownedJobsReady=false;renderDemoControls();
    refreshDemos();
    pollRigStatus();
    const data = await api('/api/jobs'); jobs = data.jobs;ownedJobsReady=true;renderDemoControls();
    $('submission').hidden = identity.role !== 'submit';
    $('operator-upload-note').hidden = identity.role === 'submit';
    $('connection').textContent = identity.manager ? 'Manager' : 'Signed in';
    $('account-name').textContent = identity.display_name?.trim() || identity.email || 'Signed in';
    $('account-name').hidden = false;
    document.body.classList.add('connected');
    renderJobs(); message(''); refreshDrive(); refreshReviews(); refreshCompetition();
    try {
      config = await api('/api/config');
      $('recording').disabled = !config.recording_modes?.includes('detailed');
      $('recording-status').textContent = $('recording').disabled ? 'This backend supports its default trace only; detailed recording requires an API and worker update.' : 'Detailed collection is bounded and depends on the worker’s configured sources.';
      autoStartCamera();
      await refreshDemos();
      window.portalAccessChanged?.();
      pollDisturbance();
      pollRunClock();
      pollAngles();
    } catch (error) {
      config = {}; $('recording').disabled = true; $('camera-error').textContent = 'Camera configuration is unavailable.';

    }
  } catch (error) { if (error.status === 401) window.portalLoginExpired?.(); $('connection').textContent = 'Connection needs attention'; document.body.classList.remove('connected'); message(error.message); }
}
$('refresh').onclick = refresh; $('refresh-data').onclick = refresh;
$('file').onchange = () => {
  const file = $('file').files[0];
  $('file-label').textContent = file?.name || 'Choose a controller or policy';
  $('file-kind').textContent = file ? artifactFormat(file.name) || 'Unsupported file' : '.py / .zip / .json';
};
async function submitExperiment(event) {
  event.preventDefault();
  if (window.portalExperimentSubmitting) return;
  if (!window.portalCanControl) { $('experiment-status').textContent = 'Join the queue and wait for your turn before submitting.'; return; }
  const file = $('file').files[0], duration = Number($('duration').value), recording = $('recording').value;
  window.portalExperimentSubmitting = true;
  $('upload').disabled = true;
  let accepted = false;
  try {
    if (!experimentSubmission || experimentSubmission.file !== file || experimentSubmission.duration !== duration || experimentSubmission.recording !== recording) {
      const artifact = await submissionArtifact(file);
      const body = {...artifact, filename:file.name, sensor_source:'magnetic-step', duration, idempotency_key:crypto.randomUUID()};
      if (config.recording_modes?.includes(recording)) body.recording = recording;
      experimentSubmission = {file, duration, recording, body};
    }
    $('experiment-status').textContent = 'Submitting experiment…';
    const job = await api('/api/jobs', experimentSubmission.body);
    accepted = true; experimentSubmission = null; experimentJobId = job.id;
    sessionStorage.setItem('cartpole-experiment-job', job.id);
    jobs = [job, ...jobs.filter(row => row.id !== job.id)]; renderJobs();
    $('upload').textContent = 'Run experiment';
    message(job.status === 'pending' ? 'Experiment queued. No manual approval is required.' : 'Experiment accepted. Showing its current status.');
    await refreshOwnedData();
    pollRunClock();
  } catch (error) {
    if (accepted) {
      $('experiment-status').textContent = 'Experiment accepted. Reconnecting to its status…';
    } else {
      const retryable = !error.status || error.status >= 500;
      const text = retryable && experimentSubmission ? 'Connection interrupted. Retry submission uses the same request and will not duplicate an accepted run.' : error.message;
      $('experiment-status').textContent = text; message(text);
      if (retryable && experimentSubmission) $('upload').textContent = 'Retry submission';
    }
  } finally {
    window.portalExperimentSubmitting = false;
    $('upload').disabled = !window.portalCanControl;
    window.portalAccessChanged?.();
  }
}
$('submission').onsubmit = submitExperiment;
function setCameraLive(live) {
  const box = $('camera-connection');
  const state = live ? 'live' : 'waiting';
  if (box && box.dataset.connection !== state) box.dataset.connection = state;
}
function pauseCamera() {
  setCameraLive(false);
  videoPlayer?.stop();
  $('camera-video').hidden = true;
  cameraRunning = false;
  $('camera-preview').removeAttribute('src'); $('camera-preview').hidden = true;
  $('camera-placeholder').hidden = false; $('camera-status').textContent = 'Camera paused';
}
function noVideoFrames() {
  if (!cameraRunning) return;
  pauseCamera();
  $('camera-status').textContent = 'No video frames received';
  $('camera-placeholder-title').textContent = 'No video frames received';
  $('camera-placeholder-note').textContent = '';
  $('camera-error').textContent = '';
}
function updateCameraAccess() {
  if (typeof config.public_video !== 'boolean') return;
  if(!config.public_video && (!identity?.manager || !token)){
    pauseCamera();$('camera-placeholder-title').textContent='Manager-only live view';
    $('camera-placeholder-note').textContent='Sign in with a manager account to view the camera.';
    $('camera-status').textContent='Manager access required';$('camera-error').textContent='';
  } else if(config.video_paused) updateVideoPause(true);
  else autoStartCamera();
}
function cameraConnectionUnavailable() {
  if (cameraRunning) return;
  $('camera-status').textContent='Camera connection unavailable';
  $('camera-placeholder-title').textContent='Camera connection unavailable';
  const note=$('camera-placeholder-note');
  note.replaceChildren();
  if (apiOrigin && apiOrigin !== location.origin) {
    const link=document.createElement('a');link.href=apiURL('/#demo');
    link.textContent='Open the direct live view';link.target='_blank';link.rel='noopener';
    note.append(link);
  } else note.textContent='Retrying the connection automatically.';
}
window.portalCameraAccessChanged=updateCameraAccess;
function autoStartCamera() {
  if (isLiveView() && !document.hidden && cameraAvailable() && !cameraRunning) startCamera();
}
function startCamera() {
  pauseCamera();
  try {
    if (!cameraAvailable()) throw new Error('The camera is unavailable.');
    cameraRunning = true; $('camera-error').textContent = '';
    $('camera-placeholder-title').textContent = 'Connecting to the camera';
    $('camera-placeholder-note').textContent = '';
    if (!videoPlayer) videoPlayer = new PortalVideo($('camera-video'), {
      status: status => { setCameraLive(false); $('camera-status').textContent = status; $('camera-placeholder').hidden = !$('camera-video').hidden; },
      token: () => identity?.manager ? token : null,
      public: () => config.public_video === true,
      frame: (info = {}) => {
        setCameraLive(true); $('camera-video').hidden = false; $('camera-preview').hidden = true; $('camera-placeholder').hidden = true;
        const second = Math.floor(Date.now() / 1000), label = $('camera-status');
        const statusText = info.mode === 'preview' ? 'Live · reduced bandwidth' : 'Live';
        if (label.dataset.frameSecond !== String(second) || label.textContent !== statusText) {
          label.dataset.frameSecond = String(second); label.textContent = statusText;
          $('camera-frame-time').textContent = 'Last displayed picture · ' + new Date(second * 1000).toLocaleTimeString();
        }
        $('camera-error').textContent = '';
      },
      fallback: noVideoFrames,
    });
    videoPlayer.start(token, apiURL('/api/video'), 'h264', apiURL('/api/camera/preview'));
    window.portalVideoDiagnostics = () => videoPlayer.diagnostics();
  } catch (error) { $('camera-error').textContent = error.message; }
};
document.addEventListener('visibilitychange', () => { if (document.hidden) pauseCamera(); else autoStartCamera(); });

function updateReservationAssignment() {
  const select = $('run-reservation'), selected = select.value;
  select.replaceChildren(new Option('No reservation', ''));
  for (const reservation of reservations) {
    if (reservation.owner === identity?.principal && reservation.status !== 'cancelled' && reservation.ends_at > Date.now() / 1000) select.add(new Option(new Date(reservation.starts_at * 1000).toLocaleString(), reservation.id));
  }
  if ([...select.options].some(option => option.value === selected)) select.value = selected;
  $('reservation-assignment').hidden = true;
}
async function refreshDemos() {
  if(demoCatalogLoading||!token||Date.now()<demoCatalogRetryAt)return;
  demoCatalogLoading=true;
  $('demo-status').classList.remove('demo-error');
  if(window.portalDemoAvailability===undefined)$('demo-status').textContent='Loading demo controls…';
  const credential=token;
  try {
    const data = await api('/api/demos');
    if(credential!==token)return;
    window.portalDemoCatalogError='';$('demo-retry').hidden=true;
    window.portalDemoAvailability = data.demos.filter(d => d.available).map(d => d.id);
    if(!window.portalDemoSubmitting&&!demoIsBusy())$('demo-status').textContent='';
  } catch (error) {
    if(credential!==token)return;
    window.portalDemoAvailability=undefined;window.portalDemoCatalogError=error.message;demoCatalogRetryAt=Date.now()+5000;
    for (const id of ['controller','policy']) $('demo-' + id).disabled = true;
    $('demo-status').classList.add('demo-error');
    $('demo-status').textContent = 'Demo controls could not load: ' + error.message;
    $('demo-retry').hidden=false;
  } finally {demoCatalogLoading=false;renderDemoControls();window.portalAccessChanged?.();}
}
window.portalEnsureDemos=()=>{if(window.portalDemoAvailability===undefined)refreshDemos();};
$('demo-retry').onclick=()=>{demoCatalogRetryAt=0;refreshDemos();};
for (const id of ['controller','policy']) $('demo-' + id).onclick = async () => {
  if(window.portalDemoSubmitting||demoIsBusy()||!ownedJobsReady||window.portalCanControl===false)return;
  window.portalDemoSubmitting=true;
  for(const name of ['controller','policy'])$('demo-'+name).disabled=true;
  $('demo-status').classList.remove('demo-error');
  $('demo-status').textContent='Submitting '+(id==='controller'?'physics controller':'policy')+'…';
  try {
    const job = await api('/api/demos/' + id + '/run', {idempotency_key: 'demo-' + id + '-' + Date.now() + '-' + Math.random().toString(36).slice(2), duration:Number($('demo-duration').value)});
    submittedDemoId=finishedJobStatuses.includes(job.status)?null:job.id;
    $('demo-status').textContent=(id==='controller'?'Physics controller':'Learned policy')+' submitted. Waiting for the rig…';
    await refresh();
    $('demo-status').textContent = (id==='controller'?'Physics controller':'Learned policy')+' queued.';
  } catch (error) { $('demo-status').textContent = error.message; $('demo-status').classList.add('demo-error'); }
  finally { window.portalDemoSubmitting=false;renderDemoControls();window.portalAccessChanged?.(); }
};
const angleDisplay = {encoder:{},now:null};
function drawAngle(source, now) {
  angleDisplay.encoder=source;angleDisplay.now=now;
  const rows=source.samples||[],last=rows.at(-1);
  const stale=source.stale || !last || !Number.isFinite(last.theta_rad) || !Number.isFinite(last.t) || !Number.isFinite(now) || now-last.t>.5 || last.angle_valid===false;
  $('encoder-angle-value').textContent=stale?'No live data':angleDegrees(last.theta_rad).toFixed(1)+'°';
  $('encoder-angle-status').textContent='Encoder: '+(stale?'missing or stale measurements.':'live · upright = 0°.');
  renderAngleChart();
}
function angleDegrees(q) {return ((q*180/Math.PI+180)%360+360)%360-180;}
function renderAngleChart() {
  const canvas=$('angle-chart'),ctx=canvas.getContext?.('2d');if(!ctx)return;
  const bounds=canvas.getBoundingClientRect(),w=bounds.width,h=bounds.height;
  if(!w||!h)return;
  const scale=window.devicePixelRatio||1;
  canvas.width=Math.round(w*scale);canvas.height=Math.round(h*scale);
  ctx.setTransform(scale,0,0,scale,0,0);
  const left=42,right=w-16,top=16,bottom=h-28,now=angleDisplay.now;
  ctx.clearRect(0,0,w,h);ctx.font='13px sans-serif';ctx.lineWidth=1;
  for(const angle of [-180,-90,0,90,180]) {const y=top+(180-angle)/360*(bottom-top);ctx.strokeStyle='#dce4ed';ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(right,y);ctx.stroke();ctx.fillStyle='#65758a';ctx.fillText(angle+'°',0,y+4);}
  ctx.fillText('−15 s',left,h-5);ctx.fillText('now',right-24,h-5);
  if(!Number.isFinite(now))return;
  {
    ctx.strokeStyle='#315dc5';ctx.lineWidth=2;ctx.beginPath();let previous=null;
    for(const row of angleDisplay.encoder.samples||[]) {
      if(!Number.isFinite(row.t)||!Number.isFinite(row.theta_rad)||row.t<now-15||row.t>now||row.angle_valid===false){previous=null;continue;}
      const angle=angleDegrees(row.theta_rad),x=left+(row.t-(now-15))/15*(right-left),y=top+(180-angle)/360*(bottom-top);
      if(!previous||row.gap||row.t-previous.t>.25||Math.abs(angle-previous.angle)>180)ctx.moveTo(x,y);else ctx.lineTo(x,y);
      previous={t:row.t,angle};
    }ctx.stroke();
  }ctx.setLineDash([]);
}
let angleTimer=null, anglePolling=false;
async function pollAngles() {
  clearTimeout(angleTimer);
  if(anglePolling || activeView!=='experiment' || document.hidden || (!token || !identity?.manager)) return;
  anglePolling=true;
  try { const data=await api('/api/angles'); drawAngle(data.encoder||{},data.now); }
  catch(error) {drawAngle({},null);}
  finally {anglePolling=false;if(activeView==='experiment'&&!document.hidden)angleTimer=setTimeout(pollAngles,1000);}
}
window.addEventListener('hashchange', pollAngles);
document.addEventListener('visibilitychange', pollAngles);
window.addEventListener('resize', renderAngleChart);
renderAngleChart();

$('demo-duration').onchange=()=>{$('duration').value=$('demo-duration').value;renderRunClock();};
$('duration').onchange=()=>{$('demo-duration').value=$('duration').value;renderRunClock();};
function renderDisturbance(){
 const state=disturbanceState;
 for(const pattern of ['together','opposed','varied']){
  const button=$('disturbance-'+pattern);button.disabled=window.portalCanControl===false||disturbanceSending||!state?.ready;
  button.classList.toggle('selected',Boolean(state?.active&&state.pattern===pattern));
 }
 $('disturbance-stop').disabled=window.portalCanControl===false||disturbanceSending||!state?.active||state.phase==='stopping';
 const patternLabel=({together:'Vertical oscillation',opposed:'Angled oscillation',varied:'Random'})[state?.pattern];
 $('disturbance-badge').textContent=state?.active ? (patternLabel?patternLabel+' · ':'')+ ({pending:'Requested',starting:'Starting',running:'Running',stopping:'Returning to midpoint'}[state.phase]||'Active') : state?.ready ? 'Ready' : state?.job_id ? 'Waiting' : 'No active run';
 const phaseMessage={pending:'Requested.',starting:'Starting…',running:'Running.',stopping:'Stopping…'}[state?.phase];
 $('disturbance-status').textContent=state?.error||phaseMessage||(state?.ready?'Ready — choose a disturbance.':state?.message)||(state?.job_id&&state.referenced===false?'Disturbances unavailable: midpoint reference needed.':'');
}
async function pollDisturbance(){
 clearTimeout(disturbanceTimer);
 if(disturbancePolling||!['demo','experiment'].includes(activeView)||document.hidden||!token||!identity)return;
 disturbancePolling=true;
 try{disturbanceState=await api('/api/disturbance');}
 catch(error){disturbanceState={ready:false,active:false,error:'Disturbance controls unavailable: '+error.message};}
 finally{disturbancePolling=false;renderDisturbance();disturbanceTimer=setTimeout(pollDisturbance,500);}
}
async function applyDisturbance(pattern){
 if(!disturbanceState?.job_id||disturbanceSending)return;
 disturbanceSending=true;renderDisturbance();
 try{
  await api('/api/jobs/'+encodeURIComponent(disturbanceState.job_id)+'/disturbance',{pattern,request_id:crypto.randomUUID()});
  await pollDisturbance();
 }catch(error){disturbanceState={...disturbanceState,error:error.message};}
 finally{disturbanceSending=false;renderDisturbance();}
}
for(const pattern of ['together','opposed','varied','stop'])$('disturbance-'+pattern).onclick=()=>applyDisturbance(pattern);
window.addEventListener('hashchange',pollDisturbance);
document.addEventListener('visibilitychange',pollDisturbance);
renderDisturbance();

function clockTime(seconds,tenths=false){
 const ticks=Math.floor(Math.max(0,seconds)*10+1e-7);
 const value=String(Math.floor(ticks/600)).padStart(2,'0')+':'+String(Math.floor(ticks/10)%60).padStart(2,'0');
 return value+(tenths?'.'+ticks%10:'');
}
function clockElapsed(){
 const running=['running','stopping'].includes(runClock.phase);
 return Math.min(runClock.duration_s??Infinity,runClock.elapsed_s+(running?Math.max(0,performance.now()-runClockAnchor)/1000:0));
}
function renderRunClock(){
 clearTimeout(runClockTick);
 const running=['running','stopping'].includes(runClock.phase);
 $('run-clock-elapsed').textContent=clockTime(clockElapsed(),true);
 $('run-clock-duration').textContent=' / '+clockTime(runClock.duration_s??(Number($('demo-duration').value)||30));
 $('run-clock-label').textContent=({idle:'Ready',running:'Run time',stopping:'Stopping',succeeded:'Complete',failed:'Run ended',cancelled:'Stopped',unavailable:'Clock unavailable'})[runClock.phase]||'Ready';
 $('run-clock').classList.toggle('running',running);
 $('stop-run').hidden = !running || !runClock.job_id || window.portalCanControl === false;
 if(running&&!document.hidden&&isLiveView())runClockTick=setTimeout(renderRunClock,100);
}
function updateRunClock(value){
 if(!value||!['idle','running','stopping','succeeded','failed','cancelled','unavailable'].includes(value.phase)||
    !Number.isFinite(value.elapsed_s)||value.elapsed_s<0||
    (value.duration_s!==null&&(!Number.isFinite(value.duration_s)||value.duration_s<=0)))throw Error('Invalid run clock');
 const elapsed=value.job_id&&value.job_id===runClock.job_id&&['running','stopping'].includes(value.phase)&&['running','stopping'].includes(runClock.phase) ? Math.max(value.elapsed_s,clockElapsed()) : value.elapsed_s;
 runClock={...value,elapsed_s:elapsed};runClockAnchor=performance.now();
 if(value.job_id===submittedDemoId&&finishedJobStatuses.includes(value.phase))submittedDemoId=null;
 renderDemoControls();renderRunClock();
}
function resetRunClock(){
 clearTimeout(runClockTimer);clearTimeout(runClockTick);
 runClock={job_id:null,phase:'idle',elapsed_s:0,duration_s:null};runClockAnchor=performance.now();renderDemoControls();renderRunClock();
}
async function pollRunClock(){
 clearTimeout(runClockTimer);
 if(runClockPolling||identity?.role!=='submit'||!token||document.hidden||!isLiveView())return;
 runClockPolling=true;
 const credential=token,abort=new AbortController(),timeout=setTimeout(()=>abort.abort(),4000);
 try{
  const value=await(await request('/api/run-status',undefined,abort.signal)).json();
  if(token===credential)updateRunClock(value);
 }catch(error){
  if(token===credential){runClock={...runClock,elapsed_s:clockElapsed(),phase:'unavailable'};renderRunClock();}
 }finally{
  clearTimeout(timeout);runClockPolling=false;
  if(token&&identity?.role==='submit'&&!document.hidden&&isLiveView())runClockTimer=setTimeout(pollRunClock,500);
 }
}
document.addEventListener('visibilitychange',()=>{renderRunClock();pollRunClock();});
renderRunClock();

$('review-close').onclick=()=>$('review-dialog').close();
$('stop-run').onclick=async()=>{
  if(!runClock.job_id)return;
  try{await api('/api/jobs/'+runClock.job_id+'/cancel',{});await pollRunClock();await refreshOwnedData();}
  catch(error){message(error.message);}
};
async function refreshOwnedData() {
  if(!identity||!token){jobs=[];renderJobs();return;}
  const credential=token;
  try{const data=await api('/api/jobs');if(token!==credential)return;jobs=data.jobs;ownedJobsReady=true;renderJobs();await refreshDrive();}
  catch(error){message(error.message);}
}
async function refreshCompetition() {
  if(temporarilyHiddenViews.has('compete'))return;
  try {
    const data=await api('/api/competition/leaderboard');
    const body=$('leaderboard');body.replaceChildren();
    for(const entry of data.leaderboard){
      const row=document.createElement('tr');
      for(const value of [entry.rank,entry.display_name,entry.title,entry.score]){
        const cell=document.createElement('td');cell.textContent=String(value);row.append(cell);
      }body.append(row);
    }
    $('leaderboard-empty').hidden=Boolean(data.leaderboard.length);
    competitionEntries=identity ? (await api('/api/competition/entries')).entries : [];
    const own=$('competition-entries');own.replaceChildren();
    for(const entry of competitionEntries){
      const row=document.createElement('p');row.textContent=entry.title+' · '+entry.status.replaceAll('_',' ')+(entry.score===null?' · Awaiting grade':' · Score '+entry.score);own.append(row);
    }
  }catch(error){$('competition-status').textContent=error.message;}
}
$('refresh-leaderboard').onclick=refreshCompetition;
$('competition-form').onsubmit=async event=>{
  event.preventDefault();$('competition-submit').disabled=true;
  try {
    const file=$('competition-file').files[0],artifact=await submissionArtifact(file);
    await api('/api/competition/entries',{...artifact,filename:file.name,sensor_source:'magnetic-step',duration:Number($('competition-duration').value),recording:'detailed',idempotency_key:crypto.randomUUID(),display_name:$('competition-name').value.trim(),title:$('competition-title').value.trim()});
    $('competition-status').textContent='Competition run queued. No manual approval is required.';
    await refreshCompetition();await refreshOwnedData();
  }catch(error){$('competition-status').textContent=error.message;}
  finally{window.portalAccessChanged?.();}
};
async function refreshDrive() {
  if(!identity){driveState=null;$('drive-status').textContent='Sign in to connect your private run archive.';$('drive-connect').disabled=true;$('drive-disconnect').hidden=true;$('drive-folder').hidden=true;return;}
  try{
    const credential=token,value=await api('/api/storage/drive');
    if(token!==credential)return;driveState=value;
    $('drive-connect').disabled=!driveState.available;
    $('drive-connect').hidden=Boolean(driveState.connected);
    $('drive-disconnect').hidden=!driveState.connected;
    $('drive-status').textContent=driveState.connected ? (driveState.error||'Connected. Completed recordings upload automatically to your private Drive.') : driveState.available ? 'Connect your Google Drive to archive your recordings privately.' : 'Drive archiving is being configured.';
    if(driveState.pending_deletions)$('drive-status').textContent+=' '+(driveState.deletion_error||`${driveState.pending_deletions} recording deletion(s) waiting for processing to finish.`);
    $('drive-folder').hidden=!driveState.folder_url;
    if(driveState.folder_url)$('drive-folder').href=driveState.folder_url;
  }catch(error){$('drive-status').textContent=error.message;}
}
$('drive-connect').onclick=async()=>{
  try{const data=await api('/api/storage/drive/connect',{});location.assign(data.url);}
  catch(error){$('drive-status').textContent=error.message;}
};
$('drive-disconnect').onclick=async()=>{
  try{await api('/api/storage/drive/disconnect',{});await refreshDrive();}
  catch(error){$('drive-status').textContent=error.message;}
};
async function pollOwnedData(){
  clearTimeout(dataPollTimer);
  if(identity&&!document.hidden){await refreshOwnedData();if(activeView==='compete')await refreshCompetition();}
  dataPollTimer=setTimeout(pollOwnedData,jobs.some(job=>activeJobStatuses.includes(job.status))?3000:10000);
}
window.portalPagesReady=true;

// Manager analytics uses a separate read-only collector; no control heartbeats.
let analyticsAllowed=false,analyticsReport=null,analyticsPending=false,analyticsTimer=null,analyticsGeneration=0;
let presenceTimer=null,presenceAt=0,presenceView='',presenceCredential='',presencePending=false;
function analyticsMinutes(value){return (Math.max(0,Number(value)||0)/60).toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});}
function analyticsTable(id,rows){
  const table=$(id);table.replaceChildren();
  for(const values of rows){const tr=document.createElement('tr');for(const value of values){const td=document.createElement('td');td.textContent=String(value??'—');tr.append(td);}table.append(tr);}
}
function clearAnalytics(){
  analyticsGeneration++;analyticsReport=null;analyticsAllowed=false;clearTimeout(analyticsTimer);
  window.portalAnalyticsManager=false;$('view-analytics').hidden=true;
  if(activeView==='analytics')location.hash='#demo';
  $('analytics-content').hidden=true;$('analytics-export').disabled=true;$('analytics-totals').disabled=true;$('analytics-nav').hidden=true;$('analytics-nav').disabled=true;
  for(const id of ['users','logins','sessions','online','runtime','runs'])$('analytics-'+id).textContent='—';
  for(const id of ['run-summary','coverage','history-note','signed-in'])$('analytics-'+id).textContent='';
  for(const id of ['daily','outcomes','durations','types','people','control-sessions'])$('analytics-'+id).replaceChildren();
  $('analytics-status').textContent='Sign in with a manager account to view analytics.';
}
window.portalClearAnalytics=clearAnalytics;
function renderAnalytics(data){
  analyticsReport=data;const s=data.summary;
  for(const [id,value] of Object.entries({users:s.users,logins:s.logins,sessions:s.control_sessions,online:s.online_users,runtime:analyticsMinutes(s.rig_enabled_seconds)+' min',runs:s.physical_requests}))$('analytics-'+id).textContent=String(value);
  $('analytics-run-summary').textContent=s.physical_runs_measured+' with measured motion · '+s.active_runs+' currently executing';
  $('analytics-coverage').textContent=s.pending_log_files?'Backfilling historical feedback: '+s.pending_log_files+' log files remaining.':s.feedback_logs+' feedback logs measured. '+s.unmeasured_requests+' ended requests have no recoverable runtime; they are excluded from the measured total.';
  $('analytics-history-note').textContent=s.legacy_requests+' historical/operator requests · '+s.simulation_requests+' simulation requests. Simulations add no physical runtime.';
  $('analytics-signed-in').textContent=s.signed_in_accounts+' accounts have an unexpired Google sign-in. '+s.never_executed+' requests were canceled before execution. Requested slots total '+analyticsMinutes(s.requested_seconds)+' min; measured trial motor time is '+analyticsMinutes(s.trial_seconds)+' min.';
  const outcomes=$('analytics-outcomes');outcomes.replaceChildren();
  for(const [status,count] of Object.entries(s.status_counts)){if(!count)continue;const row=document.createElement('p');row.className='analytics-outcome';const name=document.createElement('span'),number=document.createElement('strong');name.textContent=status.replaceAll('_',' ');number.textContent=count;row.append(name,number);outcomes.append(row);}
  analyticsTable('analytics-durations',data.durations.map(row=>[row.seconds,row.requests,analyticsMinutes(row.measured_seconds)]));
  analyticsTable('analytics-types',data.run_types.map(row=>[row.type,row.requests,analyticsMinutes(row.measured_seconds)]));
  analyticsTable('analytics-people',data.users.map(row=>[row.name+' · '+row.email,row.logins,row.sessions,row.physical_requests,analyticsMinutes(row.measured_seconds),row.online?'Active now':'Not recently seen']));
  analyticsTable('analytics-control-sessions',data.sessions.map(row=>[row.name,new Date(row.started*1000).toLocaleString(undefined,{timeZone:data.timezone}),analyticsMinutes(row.seconds),row.reason]));
  const chart=$('analytics-daily');chart.replaceChildren();const maximum=Math.max(1,...data.daily.map(row=>Math.max(row.logins,row.requests)));
  for(const row of data.daily){
    const day=document.createElement('div');day.className='analytics-day';day.title=row.date+': '+row.logins+' sign-ins, '+row.requests+' physical requests';day.setAttribute('aria-label',day.title);
    const bars=document.createElement('div');bars.className='analytics-bars';
    for(const [key,kind] of [['logins','signins'],['requests','trials']]){const bar=document.createElement('span');bar.className=kind;bar.style.height=(row[key]/maximum*100)+'%';bars.append(bar);}
    const label=document.createElement('small');label.textContent=row.date.slice(5);day.append(bars,label);chart.append(day);
  }
  $('analytics-export').disabled=false;$('analytics-totals').disabled=false;
  $('analytics-status').textContent='Updated '+new Date(data.data_updated_at*1000).toLocaleTimeString()+' · totals use all available portal history. Daily chart: '+data.days+' days.';
}
async function refreshAnalytics(){
  clearTimeout(analyticsTimer);
  if(analyticsPending||!analyticsAllowed||!token||activeView!=='analytics'||document.hidden)return;
  analyticsPending=true;const credential=token,ticket=analyticsGeneration;
  $('analytics-status').textContent=analyticsReport?'Refreshing analytics…':'Loading analytics…';
  try{const data=await api('/api/analytics/?days='+Number($('analytics-days').value||30));if(credential!==token||ticket!==analyticsGeneration)return;renderAnalytics(data);}
  catch(error){if(credential!==token||ticket!==analyticsGeneration)return;if([401,403].includes(error.status))clearAnalytics();$('analytics-status').textContent=error.message;}
  finally{analyticsPending=false;if(analyticsAllowed&&activeView==='analytics'&&!document.hidden)analyticsTimer=setTimeout(refreshAnalytics,30000);}
}
window.portalRefreshAnalytics=refreshAnalytics;
async function sendAnalyticsPresence(){
  if(presencePending)return;
  clearTimeout(presenceTimer);
  if(token&&identity&&!document.hidden&&(!presenceAt||Date.now()-presenceAt>=60000||presenceView!==activeView||presenceCredential!==token)){
    presencePending=true;presenceAt=Date.now();presenceView=activeView;presenceCredential=token;
    try{
      let tab=sessionStorage.getItem('cartpole-presence-tab');if(!tab){tab=crypto.randomUUID();sessionStorage.setItem('cartpole-presence-tab',tab);}
      await api('/api/analytics/presence',{tab,view:activeView});
    }catch(error){/* Presence failure never affects hardware authority or login. */}
    finally{presencePending=false;}
  }
  if(token&&identity)presenceTimer=setTimeout(sendAnalyticsPresence,60000);
  else{presenceAt=0;presenceCredential='';presenceView='';}
}
window.portalAnalyticsChanged=allowed=>{
  if(!allowed||!token){clearAnalytics();return;}
  window.portalAnalyticsManager=true;
  analyticsAllowed=true;$('analytics-nav').hidden=false;$('analytics-nav').disabled=false;$('analytics-content').hidden=false;
  if(activeView==='analytics'&&!analyticsReport&&!analyticsPending)refreshAnalytics();
  sendAnalyticsPresence();
};
$('analytics-refresh').onclick=refreshAnalytics;$('analytics-days').onchange=refreshAnalytics;
$('analytics-export').onclick=()=>{
  if(!analyticsReport||!analyticsAllowed)return;
  const rows=[['date_pacific','google_signins','control_sessions','physical_requests','measured_trial_minutes','active_signed_in_users'],...analyticsReport.daily.map(r=>[r.date,r.logins,r.sessions,r.requests,(r.run_seconds/60).toFixed(4),r.active_users])];
  const blob=new Blob([rows.map(row=>row.join(',')).join('\n')+'\n'],{type:'text/csv;charset=utf-8'}),url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download='cartpole-analytics-'+analyticsReport.days+'-days.csv';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
};
window.addEventListener('hashchange',()=>{sendAnalyticsPresence();if(activeView==='analytics')refreshAnalytics();else clearTimeout(analyticsTimer);});
document.addEventListener('visibilitychange',()=>{sendAnalyticsPresence();if(!document.hidden&&activeView==='analytics')refreshAnalytics();});
// The access module calls this for every signed-in account, including viewers.
window.portalPresenceChanged=sendAnalyticsPresence;

$('analytics-totals').onclick=()=>{
  if(!analyticsReport||!analyticsAllowed)return;
  const s=analyticsReport.summary;
  const fields=['users','logins','control_sessions','physical_requests','physical_runs_measured','unmeasured_requests','feedback_logs'];
  const header=['exported_at_utc',...fields,'measured_motor_minutes_lower_bound','measured_trial_minutes_lower_bound','requested_minutes_not_actual'];
  const values=[new Date().toISOString(),...fields.map(k=>s[k]),(s.rig_enabled_seconds/60).toFixed(6),(s.trial_seconds/60).toFixed(6),(s.requested_seconds/60).toFixed(6)];
  const url=URL.createObjectURL(new Blob([header.join(',')+'\n'+values.join(',')+'\n'],{type:'text/csv;charset=utf-8'})),link=document.createElement('a');link.href=url;link.download='cartpole-lifetime-totals.csv';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
};
