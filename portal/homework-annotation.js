const PDFJS_VERSION = "4.10.38";
const PDFJS_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.mjs`;
const PDFJS_WORKER_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`;
const PDF_LIB_URL = "https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/+esm";

let libraryPromise;
function loadLibraries() {
  if (!libraryPromise) libraryPromise = Promise.all([import(PDFJS_URL), import(PDF_LIB_URL)]).then(([pdfjs, pdfLib]) => {
    pdfjs.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
    return {pdfjs, pdfLib};
  });
  return libraryPromise;
}

const copy = value => JSON.parse(JSON.stringify(value));
const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[char]));
const makeId = () => globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;

export async function openHomeworkAnnotator({title, pdfBytes, annotations, onSaveDraft, onReturn}) {
  const {pdfjs, pdfLib} = await loadLibraries();
  const dialog = document.createElement("dialog");
  dialog.className = "homework-mark-dialog";
  dialog.innerHTML = `
    <header class="homework-mark-head"><div><strong>${escapeHtml(title || "Mark student work")}</strong><span id="markSaveState" role="status">Loading PDF…</span></div><button class="btn" type="button" data-mark-close aria-label="Close marking tool">Close</button></header>
    <div class="homework-mark-toolbar" role="toolbar" aria-label="PDF marking tools">
      <div class="homework-mark-toolset" aria-label="Drawing tools">
        ${[["pen","Pen"],["highlighter","Highlight"],["eraser","Erase"],["tick","✓ Tick"],["cross","✕ Cross"],["circle","Circle"],["text","Comment"]].map(([tool,label],index)=>`<button type="button" class="btn homework-mark-tool ${index===0?"is-active":""}" data-tool="${tool}" aria-pressed="${index===0}">${label}</button>`).join("")}
      </div>
      <label class="homework-mark-setting">Colour<select id="markColour"><option value="#d62828">Red</option><option value="#16845b">Green</option><option value="#2864c8">Blue</option><option value="#111827">Black</option></select></label>
      <label class="homework-mark-setting">Thickness <input id="markThickness" type="range" min="1" max="12" value="4"><output id="markThicknessValue">4</output></label>
      <label class="homework-mark-setting mark-opacity-setting">Opacity <input id="markOpacity" type="range" min="10" max="65" value="35"><output id="markOpacityValue">35%</output></label>
      <label class="homework-mark-finger"><input id="markFingerDrawing" type="checkbox"> Finger drawing</label>
      <div class="homework-mark-toolset" aria-label="Edit annotations"><button class="btn" type="button" data-action="undo" disabled>Undo</button><button class="btn" type="button" data-action="redo" disabled>Redo</button><button class="btn" type="button" data-action="clear">Clear page</button></div>
      <div class="homework-mark-toolset" aria-label="Page controls"><button class="btn" type="button" data-action="previous">← Page</button><span id="markPageIndicator">Page 1 / 1</span><button class="btn" type="button" data-action="next">Page →</button><button class="btn" type="button" data-action="zoom-out" aria-label="Zoom out">−</button><button class="btn" type="button" data-action="zoom-in" aria-label="Zoom in">+</button><button class="btn" type="button" data-action="fit">Fit</button></div>
    </div>
    <main class="homework-mark-viewport" id="markViewport"><div class="homework-mark-stage"><canvas id="markPdfCanvas"></canvas><canvas id="markInkCanvas" aria-label="PDF annotation surface"></canvas></div></main>
    <footer class="homework-mark-footer"><span>Apple Pencil and mouse draw directly. Finger scrolling is enabled; turn on Finger drawing to draw by touch.</span><div><button class="btn" type="button" data-action="save">Save draft</button><button class="btn btn-primary" type="button" data-action="return">Save &amp; Return Marked Homework</button></div></footer>`;
  document.body.append(dialog);

  const $ = selector => dialog.querySelector(selector), viewport = $("#markViewport"), pdfCanvas = $("#markPdfCanvas"), inkCanvas = $("#markInkCanvas"), status = $("#markSaveState");
  const originalPdfBytes = new Uint8Array(pdfBytes).slice();
  const pdf = await pdfjs.getDocument({data: originalPdfBytes.slice()}).promise;
  let data = annotations?.version === 1 && annotations.pages ? copy(annotations) : {version: 1, pages: {}};
  let pageNumber = 1, zoom = 1, cssWidth = 0, cssHeight = 0, currentTool = "pen", activeStroke = null, fingerPan = null, saveTimer = 0, saveInFlight = Promise.resolve(), disposed = false, dirty = false, editVersion = 0, annotationViewport = null, pageView = null, drawingScale = 1;
  const history = [copy(data)]; let historyIndex = 0;
  const pageAnnotations = number => data.pages[String(number)] || (data.pages[String(number)] = []);
  const setStatus = value => { status.textContent = value; };
  const updateHistoryControls = () => { $("[data-action=undo]").disabled = historyIndex <= 0; $("[data-action=redo]").disabled = historyIndex >= history.length - 1; };
  function commitEdit() {
    history.splice(historyIndex + 1);
    history.push(copy(data));
    if (history.length > 20) history.shift();
    historyIndex = history.length - 1;
    updateHistoryControls(); drawAnnotations(); queueSave();
  }
  function restoreHistory(index) { if (index < 0 || index >= history.length) return; historyIndex = index; data = copy(history[index]); updateHistoryControls(); drawAnnotations(); queueSave(); }
  function setCanvasSize(canvas, width, height) {
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
    canvas.style.width = `${width}px`; canvas.style.height = `${height}px`;
    const context = canvas.getContext("2d"); context.setTransform(ratio, 0, 0, ratio, 0, 0); return context;
  }
  function drawItem(context, item, width, height, project = point => ({x:point.x*width,y:(1-point.y)*height}), strokeScale = width, textRotation = 0) {
    const points = item.points || [], map = point => project(point), x = point => map(point).x, y = point => map(point).y;
    context.save(); context.globalAlpha = item.tool === "highlighter" ? item.opacity ?? 0.35 : 1; context.strokeStyle = item.colour || "#d62828"; context.fillStyle = item.colour || "#d62828";
    context.lineWidth = Math.max(1, (item.width || 0.004) * strokeScale); context.lineCap = "round"; context.lineJoin = "round";
    if (item.tool === "tick" || item.tool === "cross") {
      const point = points[0]; if (point) { const px = x(point), py = y(point), size = Math.max(18, strokeScale * 0.035); context.lineWidth = Math.max(3, strokeScale * (item.width || 0.004) * 1.5); context.font = `800 ${size}px Arial`; context.textBaseline = "middle";context.save();context.translate(px,py);context.rotate(textRotation);context.fillText(item.tool === "tick" ? "✓" : "✕", -size * 0.42, 0);context.restore(); }
    } else if (item.tool === "text") {
      const point = points[0]; if (point) { context.font = `600 ${Math.max(14, strokeScale * (item.fontScale || 0.022))}px Arial`; context.textBaseline = "top";const originX=x(point),originY=y(point),lineHeight=Math.max(16,strokeScale*0.026),maxWidth=Math.max(40,width-originX-8),wrapped=[];for(const sourceLine of String(item.text||"").split("\n")){let line="";for(const word of sourceLine.split(/\s+/)){const next=line?`${line} ${word}`:word;if(line&&context.measureText(next).width>maxWidth){wrapped.push(line);line=word;}else line=next;}wrapped.push(line);}context.save();context.translate(originX,originY);context.rotate(textRotation);wrapped.forEach((line,index)=>context.fillText(line,0,index*lineHeight,maxWidth));context.restore(); }
    } else if (item.tool === "circle" && points.length > 1) {
      const a = points[0], b = points.at(-1), cx = (x(a)+x(b))/2, cy = (y(a)+y(b))/2; context.beginPath(); context.ellipse(cx,cy,Math.max(2,Math.abs(x(b)-x(a))/2),Math.max(2,Math.abs(y(b)-y(a))/2),0,0,Math.PI*2);context.stroke();
    } else if (points.length) {
      if(points.length===1){context.beginPath();context.arc(x(points[0]),y(points[0]),Math.max(1,context.lineWidth/2),0,Math.PI*2);context.fill();}
      for (let i=1;i<points.length;i++) { const previous=points[i-1],point=points[i];context.lineWidth=Math.max(1,(item.width||0.004)*strokeScale*(item.tool==="pen"?0.45+Math.max(0.15,point.p||0.5):1));context.beginPath();context.moveTo(x(previous),y(previous));context.lineTo(x(point),y(point));context.stroke(); }
    }
    context.restore();
  }
  function drawAnnotations() {
    const context = setCanvasSize(inkCanvas, cssWidth, cssHeight);
    const project=point=>{const [x,y]=annotationViewport.convertToViewportPoint(pageView[0]+point.x*(pageView[2]-pageView[0]),pageView[1]+point.y*(pageView[3]-pageView[1]));return {x,y};};
    for (const item of pageAnnotations(pageNumber)) drawItem(context,item,cssWidth,cssHeight,project,drawingScale);
  }
  async function renderPage() {
    const page = await pdf.getPage(pageNumber); if (disposed) return;
    const base = page.getViewport({scale:1}), available = Math.max(280, viewport.clientWidth - 36), availableHeight = Math.max(180, viewport.clientHeight - 36), fitScale = Math.min(available / base.width, availableHeight / base.height), scale = fitScale * zoom;
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 2); annotationViewport=page.getViewport({scale});pageView=page.view;drawingScale=(pageView[2]-pageView[0])*scale;
    const renderedViewport = page.getViewport({scale:scale*pixelRatio});
    cssWidth = renderedViewport.width / pixelRatio; cssHeight = renderedViewport.height / pixelRatio;
    pdfCanvas.width = Math.ceil(renderedViewport.width); pdfCanvas.height = Math.ceil(renderedViewport.height); pdfCanvas.style.width=`${cssWidth}px`;pdfCanvas.style.height=`${cssHeight}px`;
    inkCanvas.width = pdfCanvas.width; inkCanvas.height = pdfCanvas.height; inkCanvas.style.width=`${cssWidth}px`;inkCanvas.style.height=`${cssHeight}px`;
    const context=pdfCanvas.getContext("2d"); context.setTransform(1,0,0,1,0,0); context.clearRect(0,0,pdfCanvas.width,pdfCanvas.height);
    await page.render({canvasContext:context,viewport:renderedViewport}).promise;
    setCanvasSize(inkCanvas,cssWidth,cssHeight); drawAnnotations();
    $("#markPageIndicator").textContent=`Page ${pageNumber} / ${pdf.numPages}`;
    $("[data-action=previous]").disabled=pageNumber<=1; $("[data-action=next]").disabled=pageNumber>=pdf.numPages;
  }
  function eventPoint(event) { const rect=inkCanvas.getBoundingClientRect(),[pdfX,pdfY]=annotationViewport.convertToPdfPoint(event.clientX-rect.left,event.clientY-rect.top),viewWidth=pageView[2]-pageView[0],viewHeight=pageView[3]-pageView[1]; return {x:Math.max(0,Math.min(1,(pdfX-pageView[0])/viewWidth)),y:Math.max(0,Math.min(1,(pdfY-pageView[1])/viewHeight)),p:event.pressure>0?event.pressure:0.5}; }
  function eraseAt(point) {
    const items=pageAnnotations(pageNumber),viewWidth=pageView[2]-pageView[0],viewHeight=pageView[3]-pageView[1],threshold=Number($("#markThickness").value)/Math.max(0.1,annotationViewport.scale)*2.5;
    const px=point.x*viewWidth,py=point.y*viewHeight,nearSegment=(a,b)=>{const ax=a.x*viewWidth,ay=a.y*viewHeight,bx=b.x*viewWidth,by=b.y*viewHeight,dx=bx-ax,dy=by-ay,length=dx*dx+dy*dy,t=length?Math.max(0,Math.min(1,((px-ax)*dx+(py-ay)*dy)/length)):0;return Math.hypot(px-(ax+t*dx),py-(ay+t*dy))<threshold;};
    for(let i=items.length-1;i>=0;i--){const item=items[i],points=item.points||[];let hit=false;
      if(item.tool==="circle"&&points.length>1){const a=points[0],b=points.at(-1),rx=Math.max(1,Math.abs(b.x-a.x)*viewWidth/2),ry=Math.max(1,Math.abs(b.y-a.y)*viewHeight/2),dx=px-(a.x+b.x)*viewWidth/2,dy=py-(a.y+b.y)*viewHeight/2;hit=Math.abs(Math.hypot(dx/rx,dy/ry)-1)*Math.min(rx,ry)<threshold*2;}
      else if(item.tool==="text"&&points[0]){const anchor=points[0],lines=String(item.text||"").split("\n"),fontHeight=(item.fontScale||0.022)*viewWidth,boxWidth=Math.min(viewWidth,Math.max(fontHeight,String(item.text||"").length*fontHeight*.58)),left=anchor.x*viewWidth,top=(1-anchor.y)*viewHeight;hit=px>=left-threshold&&px<=left+boxWidth+threshold&&py>=top-threshold&&py<=top+lines.length*fontHeight*1.5+threshold;}
      else if(points.length===1)hit=Math.hypot((points[0].x-point.x)*viewWidth,(points[0].y-point.y)*viewHeight)<threshold*2;
      else for(let p=1;p<points.length&&!hit;p++)hit=nearSegment(points[p-1],points[p]);
      if(hit){items.splice(i,1);return true;}
    }
    return false;
  }
  inkCanvas.addEventListener("pointerdown",event=>{
    if(event.pointerType==="touch"&&!$("#markFingerDrawing").checked){event.preventDefault();inkCanvas.setPointerCapture(event.pointerId);fingerPan={pointerId:event.pointerId,lastY:event.clientY};return;}
    if(event.pointerType==="mouse"&&event.button!==0)return;
    event.preventDefault(); inkCanvas.setPointerCapture(event.pointerId);if(event.pointerType==="pen")viewport.style.overflowY="hidden";
    const point=eventPoint(event),items=pageAnnotations(pageNumber);
    if(currentTool==="text") { const text=window.prompt("Comment to place on the PDF:"); if(text?.trim()){items.push({id:makeId(),page:pageNumber,tool:"text",colour:$("#markColour").value,width:0.004,fontScale:0.022,points:[point],text:text.trim(),createdAt:new Date().toISOString()});commitEdit();} return; }
    if(currentTool==="tick"||currentTool==="cross"){items.push({id:makeId(),page:pageNumber,tool:currentTool,colour:$("#markColour").value,width:Number($("#markThickness").value)/(pageView[2]-pageView[0]),points:[point],createdAt:new Date().toISOString()});commitEdit();return;}
    if(currentTool==="eraser"){activeStroke={erased:eraseAt(point)};if(activeStroke.erased){drawAnnotations();}return;}
    activeStroke={id:makeId(),page:pageNumber,tool:currentTool,colour:$("#markColour").value,width:Number($("#markThickness").value)/(pageView[2]-pageView[0]),opacity:Number($("#markOpacity").value)/100,points:[point],createdAt:new Date().toISOString()};items.push(activeStroke);drawAnnotations();
  });
  inkCanvas.addEventListener("pointermove",event=>{
    if(fingerPan?.pointerId===event.pointerId){event.preventDefault();viewport.scrollTop-=event.clientY-fingerPan.lastY;fingerPan.lastY=event.clientY;return;}
    if(!activeStroke||!inkCanvas.hasPointerCapture(event.pointerId))return; event.preventDefault(); const point=eventPoint(event);
    if(currentTool==="eraser"){activeStroke.erased=eraseAt(point)||activeStroke.erased;drawAnnotations();return;}
    activeStroke.points.push(point);drawAnnotations();
  });
  function endPointer(event){if(fingerPan?.pointerId===event.pointerId){fingerPan=null;try{inkCanvas.releasePointerCapture(event.pointerId);}catch{}return;}if(!activeStroke){viewport.style.overflowY="";return;}const changed=activeStroke.tool==="eraser"?activeStroke.erased:true;activeStroke=null;viewport.style.overflowY="";if(changed)commitEdit();try{inkCanvas.releasePointerCapture(event.pointerId);}catch{}}
  inkCanvas.addEventListener("pointerup",endPointer); inkCanvas.addEventListener("pointercancel",endPointer);
  function queueSave(){dirty=true;editVersion++;clearTimeout(saveTimer);setStatus("Unsaved changes");saveTimer=setTimeout(()=>saveDraft(false),900);}
  async function saveDraft(showMessage=true){clearTimeout(saveTimer);const snapshot=copy(data),version=editVersion;setStatus("Saving…");saveInFlight=saveInFlight.catch(()=>{}).then(()=>onSaveDraft(snapshot));try{await saveInFlight;if(version===editVersion)dirty=false;if(!disposed)setStatus(dirty?"Unsaved changes":"Saved");if(showMessage&&!dirty)setStatus("Draft saved");if(dirty&&!disposed&&!saveTimer)saveTimer=setTimeout(()=>saveDraft(false),500);return !dirty;}catch(error){if(!disposed)setStatus("Save failed – retry");if(showMessage)throw error;return false;}}
  async function createMarkedPdf(){
    const pdfDocument=await pdfLib.PDFDocument.load(originalPdfBytes),pages=pdfDocument.getPages();
    for(let index=0;index<pages.length;index++){
      const items=data.pages[String(index+1)]||[];if(!items.length)continue;
      const target=pages[index],box=target.getCropBox(),width=box.width,height=box.height,scale=Math.min(3,Math.max(2,2400/Math.max(width,height))),canvas=globalThis.document.createElement("canvas");
      canvas.width=Math.round(width*scale);canvas.height=Math.round(height*scale);
      const context=canvas.getContext("2d");
      const textRotation=-(target.getRotation()?.angle||0)*Math.PI/180;
      for(const item of items)drawItem(context,item,canvas.width,canvas.height,undefined,canvas.width,textRotation);
      const png=await pdfDocument.embedPng(canvas.toDataURL("image/png"));target.drawImage(png,{x:box.x,y:box.y,width,height});
    }
    return await pdfDocument.save();
  }
  async function action(name,button){
    if(name==="undo")return restoreHistory(historyIndex-1);if(name==="redo")return restoreHistory(historyIndex+1);
    if(name==="previous"||name==="next"){const next=pageNumber+(name==="next"?1:-1);if(next>=1&&next<=pdf.numPages){pageNumber=next;await renderPage();viewport.scrollTop=0;}return;}
    if(name==="zoom-in"||name==="zoom-out"){zoom=Math.max(0.6,Math.min(2.5,zoom*(name==="zoom-in"?1.2:1/1.2)));await renderPage();return;}
    if(name==="fit"){zoom=1;await renderPage();viewport.scrollTop=0;return;}
    if(name==="clear"){if(pageAnnotations(pageNumber).length&&window.confirm("Clear all annotations on this page?")){data.pages[String(pageNumber)]=[];commitEdit();}return;}
    if(name==="save"){button.disabled=true;try{await saveDraft(true);}catch{ }finally{button.disabled=false;}return;}
    if(name==="return"){
      button.disabled=true;setStatus("Saving draft…");
      try{if(!await saveDraft(false))throw new Error("Annotations could not be saved. Retry before returning this work.");setStatus("Creating marked PDF…");const bytes=await createMarkedPdf();await onReturn(bytes,data);setStatus("Marked homework returned");dialog.close();}
      catch(error){setStatus(error.message||"Could not return marked homework. Retry.");}
      finally{button.disabled=false;}
    }
  }
  dialog.querySelectorAll("[data-tool]").forEach(button=>button.addEventListener("click",()=>{currentTool=button.dataset.tool;dialog.querySelectorAll("[data-tool]").forEach(item=>{item.classList.toggle("is-active",item===button);item.setAttribute("aria-pressed",item===button?"true":"false");});}));
  dialog.querySelectorAll("[data-action]").forEach(button=>button.addEventListener("click",()=>action(button.dataset.action,button)));
  $("#markThickness").addEventListener("input",event=>$("#markThicknessValue").value=event.target.value);
  $("#markOpacity").addEventListener("input",event=>$("#markOpacityValue").value=`${event.target.value}%`);
  $("#markFingerDrawing").addEventListener("change",event=>dialog.classList.toggle("finger-drawing",event.target.checked));
  const closeAfterSave=async()=>{if(saveTimer||dirty){if(!await saveDraft(false))return;}else await saveInFlight;dialog.close();};
  $("[data-mark-close]").addEventListener("click",closeAfterSave);
  dialog.addEventListener("cancel",event=>{event.preventDefault();$("[data-mark-close]").click();});
  window.addEventListener("pagehide",()=>{if(dirty)saveDraft(false);},{once:true});
  dialog.addEventListener("close",()=>{disposed=true;clearTimeout(saveTimer);window.removeEventListener("resize",resize);dialog.remove();});
  const resize=()=>{if(!disposed)renderPage().catch(error=>{console.error(error);setStatus("Could not render PDF page");});};
  window.addEventListener("resize",resize); dialog.showModal();
  updateHistoryControls();await renderPage();
}
