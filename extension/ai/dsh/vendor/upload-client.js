(function () {
  'use strict';
  const vscode = window.__AIRTL_VSCODE__;
  const active = new Map();
  let next = 0;
  window.addEventListener('message', event => {
    const m = event.data, state = m && active.get(m.id);
    if (!state || typeof m.type !== 'string' || !m.type.startsWith('dsh-upload-')) return;
    if (m.type === 'dsh-upload-error') { state.fail(new Error(m.error || 'Upload failed')); return; }
    if (m.type === 'dsh-upload-result') { state.finish(new Response(m.body, { status: m.status })); return; }
    if (m.type === 'dsh-upload-ready' || (m.type === 'dsh-upload-ack' && m.seq === state.seq)) state.advance();
  });
  window.__DSH_FILE_UPLOAD__ = { fetch: async function (url, init) {
    if (init?.method !== 'POST' || !init.body) throw new Error('Unsupported upload');
    const id = `upload-${Date.now()}-${++next}`;
    const body = init.body instanceof Blob ? init.body.stream() : init.body;
    if (!(body instanceof ReadableStream)) throw new Error('Unsupported upload body');
    const reader = body.getReader();
    let seq = 0, pending = new Uint8Array(0), finished = false;
    return await new Promise((resolve, reject) => {
      const state = {
        seq: -1,
        fail(error) { if (finished) return; finished = true; active.delete(id); init.signal?.removeEventListener('abort', onAbort); void reader.cancel(); reject(error); },
        finish(response) { if (finished) return; finished = true; active.delete(id); init.signal?.removeEventListener('abort', onAbort); resolve(response); },
        async advance() {
          if (finished) return;
          try {
            while (!pending.length) {
              const part = await reader.read();
              if (part.done) { vscode.postMessage({ type:'dsh-upload-end', id, seq }); return; }
              if (!(part.value instanceof Uint8Array)) throw new Error('Upload stream must yield bytes');
              pending = part.value;
            }
            const part = pending.subarray(0, 65536); pending = pending.subarray(part.length);
            let binary = ''; for (let i = 0; i < part.length; i++) binary += String.fromCharCode(part[i]);
            state.seq = seq++;
            vscode.postMessage({ type:'dsh-upload-chunk', id, seq:state.seq, data:btoa(binary) });
          } catch (error) { vscode.postMessage({type:'dsh-upload-abort',id}); state.fail(error); }
        }
      };
      function onAbort() { vscode.postMessage({type:'dsh-upload-abort',id}); state.fail(new DOMException('Aborted', 'AbortError')); }
      active.set(id, state);
      if (init.signal?.aborted) return onAbort();
      init.signal?.addEventListener('abort', onAbort, { once:true });
      vscode.postMessage({type:'dsh-upload-open', id, path:String(url)});
    });
  }};
})();
