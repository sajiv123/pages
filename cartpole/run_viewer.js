/* Private run viewer. Recordings are fetched only from the authenticated API. */
(function(root){
  'use strict';
  const $=id=>document.getElementById(id), plots=['angle','position','velocity','acceleration','rail-height','rail-tilt'];
  let generation=0, controller=null, library=null;
  function plotly(){
    if(root.Plotly)return Promise.resolve(root.Plotly);
    if(!library)library=new Promise((resolve,reject)=>{
      const script=document.createElement('script');
      script.src='https://cdn.plot.ly/plotly-4.1.1.min.js';
      script.integrity='sha384-AFNp2MtSm5/oZbEs/J19F/Ah57MEiVsoed8nE3fq2Wnccdl1u/EkyJ9XKKU8rt7+';
      script.crossOrigin='anonymous';script.onload=()=>resolve(root.Plotly);
      script.onerror=()=>{script.remove();library=null;reject(Error('Charts could not load. Please retry.'));};
      document.head.append(script);
    });
    return library;
  }
  function clear(){
    generation++;controller?.abort();controller=null;root.TrialPlayback.reset('Select a run to replay.');
    for(const id of plots){const node=$(id);if(root.Plotly)root.Plotly.purge(node);node.replaceWith(node.cloneNode(false));}
    $('run-viewer').hidden=true;$('viewer-status').textContent='';$('viewer-coverage').textContent='';
  }
  async function open(job){
    clear();const ticket=generation,credential=token;
    $('run-viewer').hidden=false;$('run-viewer-title').textContent=root.PortalRunNames.runName(job);
    $('viewer-status').textContent=job.result?.recording?.status==='drive'?'Loading recording from Google Drive…':'Loading recording…';$('run-viewer').scrollIntoView({block:'start',behavior:'smooth'});
    const abort=new AbortController();controller=abort;const timeout=setTimeout(()=>abort.abort(),180000);
    const nodes=Object.fromEntries(plots.map(id=>[id,$(id)]));
    try{
      const [data,Plotly]=await Promise.all([request('/api/jobs/'+encodeURIComponent(job.id)+'/preview',undefined,abort.signal).then(r=>r.json()),plotly()]);
      if(ticket!==generation||credential!==token)return;
      const channels=[['angle','angle_deg','Pole angle (°)'],['position','x_mm','Cart position (mm)'],['velocity','velocity','Cart velocity (m/s)'],['acceleration','acceleration','Cart acceleration (m/s²)']];
      for(const [id,key,label] of channels){
        await Plotly.newPlot(nodes[id],[{x:data.t,y:data[key],type:'scatter',mode:'lines',line:{color:'#315dc5',width:1.5,shape:'hv'},connectgaps:false}],
          {margin:{l:62,r:20,t:18,b:48},xaxis:{title:{text:'Recorded time (s)'}},yaxis:{title:{text:label},automargin:true},paper_bgcolor:'#fff',plot_bgcolor:'#fff',font:{family:'Segoe UI, sans-serif',color:'#20334b'},showlegend:false},
          {responsive:true,displayModeBar:false,displaylogo:false,modeBarButtonsToRemove:['sendDataToCloud','lasso2d','select2d']});
        if(ticket!==generation||credential!==token){Plotly.purge(nodes[id]);return;}
      }
      const rail=data.rail || {t:[]};
      const style={type:'scatter',mode:'lines',connectgaps:false};
      const midpoint=rail.midpoint_mm ?? 60;
      for(const [id,label,traces] of [
        ['rail-height','Height change from midpoint (mm)',[
          {name:'Rail center',y:rail.height_delta_mm},
          {name:'Left screw',y:rail.left_mm?.map(v=>v===null?null:v-midpoint)},
          {name:'Right screw',y:rail.right_mm?.map(v=>v===null?null:v-midpoint)}]],
        ['rail-tilt','Rail tilt (°), right side up +',[{name:'Rail tilt',y:rail.tilt_deg}]]]) {
        await Plotly.newPlot(nodes[id],traces.map(t=>({...style,...t,x:rail.t,line:{shape:'hv',width:1.5}})),
          {margin:{l:62,r:20,t:18,b:48},xaxis:{title:{text:'Recorded time (s)'}},yaxis:{title:{text:label},automargin:true},
           legend:{orientation:'h'},paper_bgcolor:'#fff',plot_bgcolor:'#fff',
           annotations:rail.available?[]:[{text:'Rail motion not recorded',xref:'paper',yref:'paper',x:.5,y:.5,showarrow:false}]},
          {responsive:true,displayModeBar:false,displaylogo:false});
        if(ticket!==generation||credential!==token){Plotly.purge(nodes[id]);return;}
      }
      root.TrialPlayback.load(data);
      $('viewer-status').textContent=data.shown_samples?'Recorded motion and synchronized plots.':'This recording contains no usable motion samples.';
      $('viewer-coverage').textContent=data.shown_samples.toLocaleString()+' of '+data.source_samples.toLocaleString()+' samples · '+data.source+' · '+data.clock+' timeline'+(data.dropped_records?' · '+data.dropped_records+' records dropped during capture':'')+'. Replay holds recorded states between samples. '+
        (rail.available?'Rail height and tilt are step-count estimates using 870 mm support spacing, not independent sensor measurements.':'Rail motion was not recorded in this run.');
    }catch(error){
      if(ticket!==generation||credential!==token)return;
      $('viewer-status').textContent=error.name==='AbortError'?'Recording timed out. Please retry.':error.message;
      root.TrialPlayback.reset('Recording unavailable.');
    }finally{clearTimeout(timeout);abort.abort();}
  }
  $('close-run-viewer').onclick=clear;
  root.PortalRunViewer={open,clear};
})(window);
