/* Read-only length-prefixed Annex-B video. No camera settings or rig commands. */
(() => {
  const MAX_PACKET_BYTES = 8 * 1024 * 1024;
  async function waitCapacity(decoder, signal) {
    if (signal.aborted || decoder.state === 'closed') throw Error('Video stopped');
    const start = performance.now();
    while (decoder.decodeQueueSize >= 6) {
      if (signal.aborted || decoder.state === 'closed') throw Error('Video stopped');
      if (performance.now() - start > 250) throw Error('Video decoder stalled');
      await new Promise(resolve => setTimeout(resolve, 4));
    }
  }
  class PortalVideo {
    constructor(canvas, callbacks = {}) {
      this.canvas = canvas; this.context = canvas.getContext('2d', {alpha: false}); this.callbacks = callbacks;
      this.generation = 0; this.controller = null; this.decoder = null; this.latest = null; this.frames = 0; this.lastPaintAt = 0;
      this.renderedFrames = 0; this.failures = 0; this.lastError = ''; this.mode = 'stopped';
      this.relativeTransportLagMs = 0;
    }
    stop(preserveFrame = false) {
      this.generation++; this.controller?.abort(); clearTimeout(this.reconnectTimer); clearInterval(this.watchdog);
      cancelAnimationFrame(this.paintRequest);
      if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
      if (this.latest) { this.latest.close(); this.latest = null; }
      if (!preserveFrame) this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
    headers() {
      // Public viewing never sends a login token. Private viewing uses the current token.
      if (this.callbacks.public?.() === true) return {};
      const credential = this.callbacks.token ? this.callbacks.token() : this.token;
      if (!credential) { this.stop(); this.callbacks.status?.('Manager access required'); return null; }
      this.token = credential; return {Authorization: 'Bearer ' + credential};
    }
    diagnostics() {
      return {mode: this.mode, renderedFrames: this.renderedFrames, decodedFrames: this.frames,
        frameAgeMs: this.renderedFrames ? performance.now() - this.lastPaintAt : null,
        reconnects: this.failures, lastError: this.lastError, relativeTransportLagMs: this.relativeTransportLagMs};
    }
    draw(frame, width, height, mode) {
      if (this.canvas.width !== width) this.canvas.width = width;
      if (this.canvas.height !== height) this.canvas.height = height;
      this.context.drawImage(frame, 0, 0);
      this.lastPaintAt = performance.now(); this.renderedFrames++; this.mode = mode;
      this.callbacks.frame?.({mode});
      if (mode === 'h264' && this.relativeTransportLagMs > 1500) this.callbacks.status?.('Catching up video');
    }
    retryVideo(format, error = 'No fresh video frames') {
      // Abort a stalled reader without waiting for browser cancellation to settle.
      // Keep the last picture, explicitly labelled reconnecting by the UI.
      this.failures++; this.lastError = String(error);
      this.stop(true);
      const generation = this.generation;
      if (format === 'h264' && this.failures >= 2 && this.previewUrl) {
        this.previewStartedAt = performance.now();
        this.callbacks.status?.('Connecting reduced-bandwidth video');
        void this.connectPreview(generation); return;
      }
      this.callbacks.status?.('Reconnecting video');
      const delay = Math.min(5000, 750 * Math.max(1, this.failures));
      this.reconnectTimer = setTimeout(() => format === 'preview' ? this.connectPreview(generation)
        : format === 'mjpeg' ? this.connectMjpeg(generation) : this.connect(generation), delay);
    }
    start(token, url = '/api/video', format = 'h264', previewUrl = null) {
      this.stop(); this.token = token; this.url = url; this.frames = 0; this.failures = 0;
      this.previewUrl = previewUrl; this.preferredFormat = format;
      if (format === 'mjpeg') { this.connectMjpeg(this.generation); return; }
      if (!('VideoDecoder' in window) || !('EncodedVideoChunk' in window)) {
        if (this.previewUrl) { this.previewStartedAt = performance.now(); void this.connectPreview(this.generation); }
        else this.callbacks.fallback?.('This browser cannot decode live video');
        return;
      }
      this.connect(this.generation);
    }
    async connectPreview(generation) {
      if (generation !== this.generation) return;
      const headers = this.headers(); if (!headers) return;
      const controller = new AbortController(); this.controller = controller;
      const watchdog = setTimeout(() => {
        if (generation === this.generation) this.retryVideo('preview', 'Preview request timed out');
      }, 5000);
      let failure;
      const began = performance.now();
      try {
        const response = await fetch(this.previewUrl, {headers, redirect: 'error', cache: 'no-store', signal: controller.signal});
        if (!response.ok || response.headers.get('Content-Type')?.split(';')[0] !== 'image/jpeg') throw Error('Preview unavailable (' + response.status + ')');
        const blob = await response.blob();
        if (blob.size > 2 * 1024 * 1024) throw Error('Preview size exceeds limit');
        if (generation !== this.generation || controller.signal.aborted) return;
        const frame = await createImageBitmap(blob);
        try {
          if (generation !== this.generation || controller.signal.aborted) return;
          if (frame.width > 4096 || frame.height > 4096) throw Error('Preview dimensions exceed limit');
          this.draw(frame, frame.width, frame.height, 'preview');
        } finally { frame.close(); }
      } catch (error) { failure = error; }
      finally {
        clearTimeout(watchdog); controller.abort();
        if (generation === this.generation) {
          if (failure) this.retryVideo('preview', failure.message);
          else if (this.preferredFormat === 'h264' && 'VideoDecoder' in window && performance.now() - this.previewStartedAt > 30000) {
            this.stop(true); this.failures = 0; void this.connect(this.generation);
          } else {
            // One request at a time, at most one picture per second, with no backlog.
            this.reconnectTimer = setTimeout(() => this.connectPreview(generation), Math.max(0, 1000 - (performance.now() - began)));
          }
        }
      }
    }
    async connectMjpeg(generation) {
      if (generation !== this.generation) return;
      const headers = this.headers(); if (!headers) return;
      const controller = new AbortController(); this.controller = controller;
      let reader, received = 0, lastFrame = performance.now(), failure;
      this.callbacks.status?.('Connecting webcam');
      const watchdog = setInterval(() => {
        if (generation === this.generation && !document.hidden && performance.now() - lastFrame > 7000) {
          if (this.frames) this.retryVideo('mjpeg');
          else { this.stop(); this.callbacks.fallback?.('No video frames received'); }
        }
      }, 1000);
      this.watchdog = watchdog;
      try {
        const response = await fetch(this.url, {redirect:'error', headers, cache:'no-store', signal:controller.signal});
        if (generation !== this.generation || controller.signal.aborted) { void response.body?.cancel().catch(() => {}); return; }
        if (!response.ok || !response.body) throw Error('Webcam stream unavailable (' + response.status + ')');
        const match = /^multipart\/x-mixed-replace;\s*boundary=([A-Za-z0-9_-]{1,70})$/.exec(response.headers.get('Content-Type') || '');
        if (!match) throw Error('Invalid webcam stream type');
        const parser = new PortalMjpegParser(match[1]); reader = response.body.getReader();
        while (!controller.signal.aborted && generation === this.generation) {
          const {value,done} = await reader.read(); if (done) break;
          const frames = parser.push(value);
          // Show only the newest complete frame in each network chunk.
          if (frames.length) {
            const frame = await createImageBitmap(new Blob([frames[frames.length-1]], {type:'image/jpeg'}));
            try {
              if (generation !== this.generation || controller.signal.aborted) return;
              if (frame.width > 4096 || frame.height > 4096) throw Error('Webcam dimensions exceed limit');
              this.draw(frame,frame.width,frame.height,'mjpeg');
              received++; this.frames++; lastFrame=performance.now();
            } finally { frame.close(); }
          }
        }
      } catch (error) { failure=error; }
      finally {
        clearInterval(watchdog); controller.abort(); if (reader) void reader.cancel().catch(() => {});
        if (generation === this.generation) {
          if (!received && !this.frames) this.callbacks.fallback?.('No video frames received');
          else { this.callbacks.status?.('Reconnecting webcam'); this.reconnectTimer=setTimeout(() => this.connectMjpeg(generation),750); }
        }
      }
    }
    paint(generation) {
      if (generation !== this.generation) return;
      // The encoded stream already sets the source rate. Paint each fresh frame
      // at the next display refresh; a second elapsed-time gate skips frames
      // when its 30 Hz clock drifts against a 60/120/144 Hz display clock.
      if (this.latest) {
        const frame = this.latest; this.latest = null;
        try {
          this.draw(frame,frame.displayWidth,frame.displayHeight,'h264');
        } catch (error) {
          // Decoder output alone does not prove that the visible canvas is live.
          this.retryVideo('h264'); return;
        } finally { frame.close(); }
      }
      this.paintRequest = requestAnimationFrame(() => this.paint(generation));
    }
    async connect(generation) {
      if (generation !== this.generation) return;
      const headers = this.headers(); if (!headers) return;
      const controller = new AbortController(); this.controller = controller;
      let decoder, reader, watchdog, failure = null, received = 0;
      const connectedAt = performance.now();
      this.lastPaintAt = performance.now();
      this.callbacks.status?.('Connecting video');
      try {
        decoder = new VideoDecoder({
          output: frame => {
            if (generation !== this.generation || controller.signal.aborted) { frame.close(); return; }
            if (this.latest) this.latest.close();
            this.latest = frame; this.frames++; received++;
          },
          error: error => { failure = error; controller.abort(); },
        });
        this.decoder = decoder; decoder.configure({codec: 'avc1.42E028', optimizeForLatency: true});
        watchdog = setInterval(() => {
          if (generation === this.generation && !document.hidden && performance.now() - this.lastPaintAt > 5000) {
            failure = Error('No video frames received');
            this.retryVideo('h264', failure.message);
          }
        }, 1000);
        this.watchdog = watchdog;
        const response = await fetch(this.url || '/api/video', {redirect: 'error', headers, cache: 'no-store', signal: controller.signal});
        if (generation !== this.generation || controller.signal.aborted) { await response.body?.cancel().catch(() => {}); return; }
        if (!response.ok || !response.body) throw Error('Video stream unavailable (' + response.status + ')');
        reader = response.body.getReader(); let pending = new Uint8Array(0), waitKey = true;
        let startTimestamp = null, arrivalStart = 0, newestTimestamp = 0, lagStartedAt = null;
        this.relativeTransportLagMs = 0;
        cancelAnimationFrame(this.paintRequest); this.paint(generation);
        while (!controller.signal.aborted && generation === this.generation) {
          const {value, done} = await reader.read(); if (done) break;
          if (pending.length + value.length > MAX_PACKET_BYTES * 2 + 26) throw Error('Video buffer limit exceeded');
          const joined = new Uint8Array(pending.length + value.length); joined.set(pending); joined.set(value, pending.length); pending = joined;
          let offset = 0;
          while (pending.length - offset >= 13) {
            const header = new DataView(pending.buffer, pending.byteOffset + offset, 13), size = header.getUint32(0);
            if (size < 1 || size > MAX_PACKET_BYTES) throw Error('Invalid video packet size');
            if (pending.length - offset < 13 + size) break;
            const timestamp = Number(header.getBigUint64(4)), key = header.getUint8(12) !== 0;
            if (!Number.isSafeInteger(timestamp)) throw Error('Invalid video timestamp');
            if (startTimestamp === null) { startTimestamp = timestamp; arrivalStart = performance.now(); }
            newestTimestamp = timestamp;
            await waitCapacity(decoder, controller.signal);
            if (!waitKey || key) {
              waitKey = false;
              decoder.decode(new EncodedVideoChunk({type: key ? 'key' : 'delta', timestamp, data: pending.slice(offset + 13, offset + 13 + size)}));
            }
            offset += 13 + size;
          }
          pending = pending.slice(offset);
          if (startTimestamp !== null) {
            const now = performance.now();
            this.relativeTransportLagMs = Math.max(0, now - arrivalStart - (newestTimestamp - startTimestamp) / 1000);
            // A brief transport burst can catch up on this connection. Label it
            // while allowing bounded recovery, rather than adding a new handshake.
            if (this.relativeTransportLagMs > 1500) {
              if (lagStartedAt === null) lagStartedAt = now;
              this.callbacks.status?.('Catching up video');
              if (this.relativeTransportLagMs > 5000 || now - lagStartedAt >= 2500) throw Error('Reconnecting to current video');
            } else lagStartedAt = null;
          }
        }
      } catch (error) { if (!failure) failure = error; }
      finally {
        clearInterval(watchdog);
        if (generation === this.generation) cancelAnimationFrame(this.paintRequest);
        controller.abort();
        // Network cancellation must not hold decoder cleanup or the unavailable state.
        if (reader) void reader.cancel().catch(() => {});
        if (decoder && decoder.state !== 'closed') decoder.close();
        if (generation === this.generation && this.latest) { this.latest.close(); this.latest = null; }
        if (generation === this.generation) {
          if (performance.now() - connectedAt > 10000 && received > 120) this.failures = 0;
          this.retryVideo('h264', failure?.message || 'Video connection ended');
        }
      }
    }
  }
  class PortalMjpegParser {
    constructor(boundary) { this.boundary=boundary; this.pending=new Uint8Array(0); }
    push(value) {
      const limit=2*1024*1024;
      if (this.pending.length + value.length > limit + 8192) throw Error('Webcam buffer limit exceeded');
      const joined=new Uint8Array(this.pending.length+value.length); joined.set(this.pending); joined.set(value,this.pending.length); this.pending=joined;
      const frames=[];
      while (this.pending.length) {
        let end=-1;
        for (let i=0;i<Math.min(this.pending.length-3,4096);i++) {
          if (this.pending[i]===13 && this.pending[i+1]===10 && this.pending[i+2]===13 && this.pending[i+3]===10) {end=i;break;}
        }
        if (end<0) { if (this.pending.length>4096) throw Error('Webcam header limit exceeded'); break; }
        const header=new TextDecoder('ascii').decode(this.pending.slice(0,end));
        const lines=header.replace(/^\r\n/,'').split('\r\n');
        if (lines.shift()!=='--'+this.boundary) throw Error('Invalid webcam boundary');
        const fields={};
        for (const line of lines) { const split=line.indexOf(':'); if (split<1) throw Error('Invalid webcam header'); const key=line.slice(0,split).toLowerCase(); if (key in fields) throw Error('Duplicate webcam header'); fields[key]=line.slice(split+1).trim(); }
        if (fields['content-type']!=='image/jpeg') throw Error('Invalid webcam frame type');
        const size=Number(fields['content-length']);
        if (!/^\d+$/.test(fields['content-length'] || '') || !Number.isInteger(size) || size<1 || size>limit) throw Error('Invalid webcam frame size');
        if (this.pending.length<end+4+size+2) break;
        if (this.pending[end+4+size]!==13 || this.pending[end+5+size]!==10) throw Error('Invalid webcam frame terminator');
        frames.push(this.pending.slice(end+4,end+4+size)); this.pending=this.pending.slice(end+6+size);
      }
      return frames;
    }
  }
  window.PortalMjpegParser=PortalMjpegParser;
  window.PortalVideo = PortalVideo;
})();
