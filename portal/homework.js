import {initializeApp} from "firebase/app";
import {getAuth,onAuthStateChanged,signInWithEmailAndPassword,signOut,GoogleAuthProvider,signInWithPopup,sendPasswordResetEmail} from "firebase/auth";
import {getFirestore,collection,doc,getDoc,getDocs,query,where,setDoc,updateDoc,deleteDoc,serverTimestamp,Timestamp} from "firebase/firestore";
import {getStorage,ref,uploadBytes,getDownloadURL,deleteObject} from "firebase/storage";
import {HOMEWORK_FILES_API} from "./homework-config.js";
import {openHomeworkAnnotator} from "./homework-annotation.js";

const firebaseConfig={apiKey:"AIzaSyDQezBfveMLjTfWXUfikGWGiuIfkv2VHl0",authDomain:"gcse-maths-dbe29.firebaseapp.com",projectId:"gcse-maths-dbe29",storageBucket:"gcse-maths-dbe29.firebasestorage.app",messagingSenderId:"139501178612",appId:"1:139501178612:web:9e84fe9c63cc160a5f18a1"};
const app=initializeApp(firebaseConfig),auth=getAuth(app),db=getFirestore(app),storage=getStorage(app);
const SUBJECTS=[{id:"gcse-edexcel-maths-higher",name:"Maths"},{id:"gcse-aqa-physics-higher",name:"Physics"},{id:"gcse-aqa-chemistry-higher",name:"Chemistry"}];
const MATH_STRANDS=[["N","Number"],["A","Algebra"],["R","Ratio"],["G","Geometry"],["P","Probability"],["S","Statistics"]];
const MAX_PDF=20*1024*1024,MAX_STUDENT_FILE=10*1024*1024,MAX_STUDENT_FILES=6;
const $=selector=>document.querySelector(selector),esc=value=>String(value??"").replace(/[&<>"']/g,char=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[char]));
let taxonomies={};
const subjectName=id=>SUBJECTS.find(item=>item.id===id)?.name||id||"Subject";
const strandName=(id,subjectId)=>taxonomies[subjectId]?.find(group=>group.id===id)?.name||MATH_STRANDS.find(item=>item[0]===id)?.[1]||id||"Topic";
const asDate=value=>value?.toDate?value.toDate():value?new Date(value):null;
const dateText=value=>{const date=asDate(value);return date&&!Number.isNaN(date.getTime())?date.toLocaleDateString("en-GB",{day:"numeric",month:"short",year:"numeric"}):"No due date"};
const createdMillis=item=>asDate(item.createdAt||item.assignedAt)?.getTime()||0;
let currentUser=null,profile=null,batches=[],papers=[],assignments=[],activeAssignment=null,activeSubmission=null,adminUiInitialized=false,loginNotice="";
let generatedPaperCodePrefix="";

async function workerRequest(path,options={}){
  if(!HOMEWORK_FILES_API)throw Object.assign(new Error("Cloudflare Worker URL is not configured."),{code:"worker-not-configured"});
  const token=await currentUser.getIdToken();
  const response=await fetch(`${HOMEWORK_FILES_API.replace(/\/$/,"")}${path}`,{...options,headers:{Authorization:`Bearer ${token}`,...options.headers}});
  if(!response.ok){let detail={};try{detail=await response.json();}catch{}throw Object.assign(new Error(detail.message||`File request failed (${response.status}).`),{code:detail.error||`http-${response.status}`,status:response.status});}
  return response;
}
async function cloudflareUpload(path,file,extraHeaders={}){
  const response=await workerRequest(path,{method:"POST",headers:{"Content-Type":file.type,"X-File-Name":encodeURIComponent(file.name),...extraHeaders},body:file});
  return response.json();
}
async function cloudflarePdfUrl(path){const response=await workerRequest(path);return URL.createObjectURL(await response.blob());}
function workerErrorText(error){return error?.code==="worker-not-configured"?"Cloudflare file service is not configured yet. Contact your administrator.":error?.message||"The Cloudflare file request failed.";}

function showLogin(message=loginNotice){$("#homeworkLoading").hidden=true;$("#homeworkApp").hidden=true;$("#homeworkLogin").hidden=false;$("#homeworkLoginStatus").textContent=message;$("#homeworkSignOut").hidden=true;}
function showApp(){$("#homeworkLoading").hidden=true;$("#homeworkLogin").hidden=true;$("#homeworkApp").hidden=false;$("#homeworkSignOut").hidden=false;$("#homeworkUserName").textContent=profile?.displayName||currentUser?.email||"";$("#homeworkRoleBadge").textContent=profile.role==="admin"?"Admin":"Student";$("#studentHomeworkPage").hidden=profile.role!=="student";$("#adminHomeworkPage").hidden=profile.role!=="admin";$("#homeworkPageIntro").textContent=profile.role==="admin"?"Manage saved papers and batch assignments.":"Your assigned work, in one place.";}
function fillSubjectSelect(select,includeAll=false){select.innerHTML=(includeAll?'<option value="all">All subjects</option>':"")+SUBJECTS.map(subject=>`<option value="${subject.id}">${subject.name}</option>`).join("");}
async function fetchTaxonomyJson(path){const response=await fetch(path);if(!response.ok)throw new Error(`Topic list request failed (${response.status}): ${path}`);return response.json();}
function normalizeTaxonomy(subjectId,rows){
  const groups=new Map(),isMaths=subjectId==="gcse-edexcel-maths-higher";
  for(const row of rows){
    const groupId=isMaths?row.strand:row.topic_code,groupName=isMaths?row.strandName:row.topic,topicId=isMaths?row.id:row.code,title=isMaths?row.title:row.name;
    if(!groupId||!groupName||!topicId||!title)continue;
    if(!groups.has(groupId))groups.set(groupId,{id:groupId,name:groupName,topics:[]});
    groups.get(groupId).topics.push({id:topicId,title});
  }
  return [...groups.values()];
}
async function loadTaxonomies(){
  const sources={"gcse-edexcel-maths-higher":"../homework-taxonomy-maths.json","gcse-aqa-physics-higher":"../subtopics.json","gcse-aqa-chemistry-higher":"../chemistry/subtopics.json"};
  const results=await Promise.all(Object.entries(sources).map(async([subjectId,path])=>{try{return [subjectId,normalizeTaxonomy(subjectId,await fetchTaxonomyJson(path))];}catch(error){console.error(`Could not load ${subjectName(subjectId)} topics`,error);return [subjectId,[]];}}));
  taxonomies=Object.fromEntries(results);
}
function topicGroups(subjectId){
  if(subjectId==="all")return Object.values(taxonomies).flat().filter((group,index,all)=>all.findIndex(item=>item.id===group.id&&item.name===group.name)===index);
  return taxonomies[subjectId]||[];
}
function fillStrandSelect(select,subjectId,includeAll=false,preserve=false){
  const oldValue=preserve?select.value:"",groups=topicGroups(subjectId);
  select.innerHTML=(includeAll?'<option value="all">All main topics</option>':"")+groups.map(group=>`<option value="${esc(group.id)}">${esc(group.name)}</option>`).join("");
  if(preserve&&[...select.options].some(option=>option.value===oldValue))select.value=oldValue;
}
function fillPaperTopicSelect(){
  const subjectId=$("#newPaperSubject").value,strandId=$("#newPaperStrand").value,select=$("#newPaperTopic"),group=topicGroups(subjectId).find(item=>item.id===strandId),oldValue=select.value;
  select.innerHTML='<option value="">Choose a topic</option>'+(group?.topics||[]).map(topic=>`<option value="${esc(topic.id)}">${esc(topic.id)} — ${esc(topic.title)}</option>`).join("");
  if(group?.topics.some(topic=>topic.id===oldValue))select.value=oldValue;
}
function fillPaperFilterTopicSelect(preserve=false){
  const subjectId=$("#paperFilterSubject").value,strandId=$("#paperFilterStrand").value,select=$("#paperFilterTopic"),oldValue=preserve?select.value:"",entries=[];
  for(const [id,groups] of Object.entries(taxonomies)){
    if(subjectId!=="all"&&subjectId!==id)continue;
    for(const group of groups){
      if(strandId!=="all"&&strandId!==group.id)continue;
      for(const topic of group.topics)entries.push({subjectId:id,strandId:group.id,...topic,groupName:group.name});
    }
  }
  select.innerHTML='<option value="all">All topics</option>'+entries.map(item=>{
    const value=`${item.subjectId}|${item.strandId}|${item.id}`;
    const label=`${subjectId==="all"?`${subjectName(item.subjectId)} · `:""}${strandId==="all"?`${item.groupName} · `:""}${item.id} — ${item.title}`;
    return `<option value="${esc(value)}">${esc(label)}</option>`;
  }).join("");
  if(preserve&&[...select.options].some(option=>option.value===oldValue))select.value=oldValue;
}
function updatePaperCodePrefix(){
  const field=$("#newPaperCode"),subjectId=$("#newPaperSubject").value,strandId=$("#newPaperStrand").value,topicId=$("#newPaperTopic").value;
  const suffix=generatedPaperCodePrefix&&field.value.startsWith(generatedPaperCodePrefix)?field.value.slice(generatedPaperCodePrefix.length):field.value;
  const prefix=topicId?`${subjectName(subjectId)}-${strandName(strandId,subjectId)}-${topicId}-`:"";
  field.value=prefix+suffix;generatedPaperCodePrefix=prefix;
}

async function loadData(){
  const batchQuery=profile.role==="admin"?getDocs(collection(db,"batches")):getDocs(query(collection(db,"batches"),where("studentUids","array-contains",currentUser.uid)));
  const paperQuery=profile.role==="admin"?getDocs(collection(db,"homeworkPapers")):Promise.resolve(null);
  const namedRead=(name,promise)=>promise.catch(error=>{error.homeworkSource=name;throw error;});
  const [batchSnap,paperSnap,assignmentSnap]=await Promise.all([
    namedRead("batches",batchQuery),
    namedRead("homeworkPapers",paperQuery),
    namedRead("homeworkAssignments",getDocs(query(collection(db,"homeworkAssignments"),where("status","==","published"))))
  ]);
  batches=batchSnap.docs.map(item=>({id:item.id,...item.data()})).sort((a,b)=>(a.name||"").localeCompare(b.name||""));
  papers=(paperSnap?.docs||[]).map(item=>({id:item.id,...item.data()})).sort((a,b)=>(a.title||"").localeCompare(b.title||""));
  assignments=assignmentSnap.docs.map(item=>({id:item.id,...item.data()})).sort((a,b)=>createdMillis(b)-createdMillis(a));
  await loadTaxonomies();
  if(profile.role==="student") await renderStudentAssignments(); else renderAdmin();
}

async function pdfUrlFor(item){
  if(item.r2Key){try{return await cloudflarePdfUrl(`/api/assignments/${encodeURIComponent(item.id)}/paper`);}catch(error){console.error("Cloudflare homework PDF unavailable",error);return "";}}
  if(item.pdfStoragePath){try{return await getDownloadURL(ref(storage,item.pdfStoragePath));}catch(error){console.error("Legacy Firebase homework PDF unavailable",error);return "";}}
  return item.pdfUrl||"";
}
async function paperPdfUrl(paper){
  if(paper.r2Key){try{return await cloudflarePdfUrl(`/api/library/${encodeURIComponent(paper.id)}/paper`);}catch(error){console.error("Cloudflare library PDF unavailable",error);return "";}}
  if(paper.pdfStoragePath){try{return await getDownloadURL(ref(storage,paper.pdfStoragePath));}catch(error){console.error("Legacy Firebase library PDF unavailable",error);return "";}}
  return paper.pdfUrl||"";
}
async function paperAnswerPdfUrl(paper){
  if(!paper.answerR2Key)return "";
  return cloudflarePdfUrl(`/api/library/${encodeURIComponent(paper.id)}/answers`);
}

async function renderStudentAssignments(){
  const allowedBatchIds=new Set(batches.map(batch=>batch.id));
  const visible=assignments.filter(item=>(item.batchIds||[]).some(id=>allowedBatchIds.has(id)));
  $("#studentHomeworkPageCount").textContent=`${visible.length} assignment${visible.length===1?"":"s"}`;
  const list=$("#studentHomeworkPageList");
  if(!visible.length){list.innerHTML='<div class="homework-empty">No homework has been assigned to your batches yet.</div>';return;}
  const records=await Promise.all(visible.map(async item=>{const submission=await getDoc(doc(db,"homeworkAssignments",item.id,"submissions",currentUser.uid)).catch(()=>null),record=submission?.exists()?submission.data():null;return {...item,submitted:!!record&&record.status==="submitted",reviewed:record?.status==="reviewed"||!!record?.markedR2Key};}));
  list.innerHTML=records.map(item=>`<button type="button" class="homework-page-card" data-homework-detail="${esc(item.id)}"><span class="homework-page-card-main"><span class="homework-page-card-labels"><span>${esc(item.code||"Homework")}</span><span>${esc(strandName(item.strandId,item.subjectId))}</span>${item.subtopic?`<span>${esc(item.subtopic)}</span>`:""}</span><h3>${esc(item.title||item.paperTitle||"Homework")}</h3><p>${esc(subjectName(item.subjectId))}${item.topic?` · ${esc(item.topic)}`:""} · Assigned ${esc(dateText(item.assignedAt||item.createdAt))}</p><span class="homework-page-card-meta"><span>Due ${esc(dateText(item.dueAt))}</span><span class="homework-status ${item.reviewed?"is-reviewed":item.submitted?"is-submitted":""}">${item.reviewed?"Marked work returned":item.submitted?"Submitted":"Not submitted"}</span></span></span><span class="homework-page-card-action">View details →</span></button>`).join("");
  list.querySelectorAll("[data-homework-detail]").forEach(button=>button.addEventListener("click",()=>openStudentDetails(records.find(item=>item.id===button.dataset.homeworkDetail))));
}

async function openStudentDetails(assignment){
  if(!assignment)return;activeAssignment=assignment;activeSubmission=null;
  const dialog=$("#homeworkDetailDialog"),paperUrl=await pdfUrlFor(assignment);
  $("#homeworkDetailCode").textContent=`${assignment.code||"Homework"} · ${strandName(assignment.strandId,assignment.subjectId)}`;
  $("#homeworkDetailTitle").textContent=assignment.title||assignment.paperTitle||"Homework";
  $("#homeworkDetailMeta").textContent=`${subjectName(assignment.subjectId)}${assignment.topic?` · ${assignment.topic}`:""}${assignment.subtopic?` · ${assignment.subtopic}`:""} · Due ${dateText(assignment.dueAt)}`;
  const submissionSnap=await getDoc(doc(db,"homeworkAssignments",assignment.id,"submissions",currentUser.uid)).catch(()=>null);
  activeSubmission=submissionSnap?.exists()?submissionSnap.data():null;
  const returnedUrl=activeSubmission?.markedR2Key?await cloudflarePdfUrl(`/api/assignments/${encodeURIComponent(assignment.id)}/submissions/${encodeURIComponent(currentUser.uid)}?key=${encodeURIComponent(activeSubmission.markedR2Key)}`).catch(error=>{console.error("Returned homework PDF unavailable",error);return "";}):"";
  const files=activeSubmission?.files||[];
  const reviewed=activeSubmission?.status==="reviewed"||!!activeSubmission?.markedR2Key;
  $("#homeworkDetailBody").innerHTML=`<div class="homework-detail-grid"><div class="homework-detail-paper">${paperUrl?`<div class="homework-detail-paper-actions"><a class="btn" href="${esc(paperUrl)}" target="_blank" rel="noopener">Open question paper</a><a class="btn" href="${esc(paperUrl)}" download>Download PDF</a></div><iframe title="${esc(assignment.title||assignment.paperTitle||"Question paper")}" src="${esc(paperUrl)}#page=${Number(assignment.pdfStartPage)||1}"></iframe>`:'<div class="homework-empty">Question paper unavailable. Contact your teacher.</div>'}</div><form id="studentHomeworkSubmit" class="homework-detail-form"><h3>${reviewed?"Teacher feedback":"Submit your work"}</h3><p>${esc(reviewed?"Your teacher has returned marked work.":assignment.instructions||"Show your working and attach your completed paper.")}</p>${returnedUrl?`<div class="homework-feedback"><b>Marked homework is ready</b><div class="homework-paper-actions"><a class="btn" href="${esc(returnedUrl)}" target="_blank" rel="noopener">Open marked PDF</a><a class="btn" href="${esc(returnedUrl)}" download="${esc(activeSubmission.markedFileName||"marked-homework.pdf")}">Download marked PDF</a></div></div>`:""}<label>Answer or note (optional if you attach work)<textarea id="studentHomeworkAnswer" rows="4" maxlength="5000" placeholder="Add a note for your teacher…" ${reviewed?"disabled":""}>${esc(activeSubmission?.answerText||"")}</textarea></label>${reviewed?"":`<label>Photos or PDF of your working<input id="studentHomeworkFiles" type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,application/pdf" multiple><small>Up to 6 files, 10 MB each. Files are stored privately.</small></label>`}${files.length?`<small>Currently submitted: ${files.map(file=>esc(file.name)).join(", ")}. Selecting new files replaces them.</small>`:""}${activeSubmission?.feedback?`<div class="homework-feedback"><b>Teacher feedback${activeSubmission.mark?` · ${esc(activeSubmission.mark)}`:""}</b><p>${esc(activeSubmission.feedback)}</p></div>`:""}${reviewed?'<span class="homework-status is-reviewed">Reviewed by your teacher</span>':`<button class="btn btn-primary" type="submit">${activeSubmission?"Update submission":"Submit homework"}</button>`}<span id="studentHomeworkSubmitStatus" role="status"></span></form></div>`;
  if(!reviewed)$("#studentHomeworkSubmit").addEventListener("submit",submitStudentWork);dialog.showModal();
}

async function submitStudentWork(event){
  event.preventDefault();const form=event.currentTarget,status=$("#studentHomeworkSubmitStatus"),button=form.querySelector("[type=submit]"),selected=[...$("#studentHomeworkFiles").files],answer=$("#studentHomeworkAnswer").value.trim(),oldFiles=activeSubmission?.files||[];
  if(!answer&&!selected.length&&!oldFiles.length){status.textContent="Add a note or attach your work before submitting.";return;}
  if(selected.length>MAX_STUDENT_FILES){status.textContent="Choose no more than six files.";return;}
  if(selected.some(file=>file.size>MAX_STUDENT_FILE)){status.textContent="Each file must be 10 MB or smaller.";return;}
  const accepted=["application/pdf","image/jpeg","image/png","image/webp","image/heic","image/heif"];
  if(selected.some(file=>!accepted.includes(file.type))){status.textContent="Choose PDF, JPG, PNG, WebP, or HEIC files.";return;}
  button.disabled=true;status.textContent=selected.length?"Uploading your work…":"Submitting…";
  const uploadedKeys=[];let submissionSaved=false;
  try{
    let files=oldFiles;
    if(selected.length){files=[];for(const file of selected){const uploaded=await cloudflareUpload(`/api/assignments/${encodeURIComponent(activeAssignment.id)}/submissions`,file);uploadedKeys.push(uploaded.key);files.push({r2Key:uploaded.key,name:file.name,size:uploaded.size,contentType:uploaded.contentType});}}
    await setDoc(doc(db,"homeworkAssignments",activeAssignment.id,"submissions",currentUser.uid),{uid:currentUser.uid,displayName:profile.displayName||currentUser.displayName||"Student",answerText:answer,files,status:"submitted",submittedAt:serverTimestamp(),updatedAt:serverTimestamp()},{merge:true});
    submissionSaved=true;
    if(selected.length&&oldFiles.length)await Promise.allSettled(oldFiles.map(file=>file.r2Key
      ?workerRequest(`/api/assignments/${encodeURIComponent(activeAssignment.id)}/submissions/${encodeURIComponent(currentUser.uid)}?key=${encodeURIComponent(file.r2Key)}`,{method:"DELETE"})
      :file.storagePath?deleteObject(ref(storage,file.storagePath)):Promise.resolve()));
    activeSubmission={...activeSubmission,answerText:answer,files,status:"submitted"};status.textContent="Submitted. Your teacher can now review it.";await renderStudentAssignments();
  }catch(error){console.error("Homework submission failed",error);if(!submissionSaved&&uploadedKeys.length)await Promise.allSettled(uploadedKeys.map(key=>workerRequest(`/api/assignments/${encodeURIComponent(activeAssignment.id)}/submissions/${encodeURIComponent(currentUser.uid)}?key=${encodeURIComponent(key)}`,{method:"DELETE"})));status.textContent=error.code==="permission-denied"?"Firestore denied the submission metadata. Check the homework submission rules.":workerErrorText(error);}
  finally{button.disabled=false;}
}

function initAdmin(){
  const batchSelect=$("#homeworkAdminBatch"),selectedBatch=batchSelect.value;batchSelect.innerHTML=batches.map(batch=>`<option value="${esc(batch.id)}">${esc(batch.name||"Untitled batch")}</option>`).join("");
  if(!batches.length)batchSelect.innerHTML='<option value="">No batches yet</option>';
  if(batches.some(batch=>batch.id===selectedBatch))batchSelect.value=selectedBatch;
  fillSubjectSelect($("#paperFilterSubject"),true);fillSubjectSelect($("#newPaperSubject"));
  const assignedSubject=(batches.find(item=>item.id===batchSelect.value)||batches[0])?.subjectIds?.[0];if(assignedSubject&&SUBJECTS.some(item=>item.id===assignedSubject))$("#paperFilterSubject").value=assignedSubject;
  fillStrandSelect($("#paperFilterStrand"),$("#paperFilterSubject").value,true);fillPaperFilterTopicSelect();fillStrandSelect($("#newPaperStrand"),$("#newPaperSubject").value);fillPaperTopicSelect();updatePaperCodePrefix();
  if(!adminUiInitialized){
    batchSelect.addEventListener("change",()=>{const batch=batches.find(item=>item.id===batchSelect.value);const subjectId=batch?.subjectIds?.[0];if(subjectId&&SUBJECTS.some(item=>item.id===subjectId))$("#paperFilterSubject").value=subjectId;fillStrandSelect($("#paperFilterStrand"),$("#paperFilterSubject").value,true);fillPaperFilterTopicSelect();renderAdminAssignments();renderPaperOptions();});
    $("#paperFilterSubject").addEventListener("change",()=>{fillStrandSelect($("#paperFilterStrand"),$("#paperFilterSubject").value,true);fillPaperFilterTopicSelect();renderPaperOptions();});
    $("#paperFilterStrand").addEventListener("change",()=>{fillPaperFilterTopicSelect();renderPaperOptions();});
    $("#paperFilterTopic").addEventListener("change",renderPaperOptions);
    $("#paperFilterText").addEventListener("input",renderPaperOptions);
    $("#newPaperSubject").addEventListener("change",()=>{fillStrandSelect($("#newPaperStrand"),$("#newPaperSubject").value);fillPaperTopicSelect();updatePaperCodePrefix();});
    $("#newPaperStrand").addEventListener("change",()=>{fillPaperTopicSelect();updatePaperCodePrefix();});
    $("#newPaperTopic").addEventListener("change",updatePaperCodePrefix);
    $("#existingPaperSelect").addEventListener("change",renderSelectedPaperSummary);
    $("#assignPaperForm").addEventListener("submit",assignPaperToBatch);
    $("#createPaperForm").addEventListener("submit",createPaper);
    $("#homeworkRefresh").addEventListener("click",async()=>{await loadData();});
    adminUiInitialized=true;
  }
  renderAdminAssignments();renderPaperOptions();renderPaperLibrary();
}
function renderAdmin(){initAdmin();}

function filteredPapers(){
  const subject=$("#paperFilterSubject").value,strand=$("#paperFilterStrand").value,topic=$("#paperFilterTopic").value,needle=$("#paperFilterText").value.trim().toLowerCase();
  return papers.filter(paper=>(subject==="all"||paper.subjectId===subject)&&(strand==="all"||paper.strandId===strand)&&(topic==="all"||`${paper.subjectId}|${paper.strandId}|${paper.topic}`===topic)&&(!needle||[paper.code,paper.title,paper.topic,paper.subtopic,paper.notes].some(value=>String(value||"").toLowerCase().includes(needle))));
}
function renderPaperOptions(){
  const select=$("#existingPaperSelect"),filtered=filteredPapers();select.innerHTML='<option value="">Choose a saved paper</option>'+filtered.map(paper=>`<option value="${esc(paper.id)}">${esc(paper.code||paper.title)} · ${esc(paper.title)}</option>`).join("");
  $("#selectedPaperSummary").textContent=filtered.length?`${filtered.length} saved paper${filtered.length===1?"":"s"} match these filters.`:"No saved papers match. Create a new paper below.";
  renderSelectedPaperSummary();
}
function renderSelectedPaperSummary(){const paper=papers.find(item=>item.id===$("#existingPaperSelect").value);$("#selectedPaperSummary").textContent=paper?`${subjectName(paper.subjectId)} · ${strandName(paper.strandId,paper.subjectId)}${paper.topic?` · ${paper.topic}`:""}${paper.subtopic?` · ${paper.subtopic}`:""}`:"Choose a paper to see its subject, main topic, topic, and subtopic.";}

function renderAdminAssignments(){
  const batchId=$("#homeworkAdminBatch").value,items=assignments.filter(item=>(item.batchIds||[]).includes(batchId));
  $("#adminHomeworkCount").textContent=`${items.length} assignment${items.length===1?"":"s"}`;
  const list=$("#adminHomeworkAssignments");
  if(!batches.length){list.innerHTML='<div class="homework-empty">Create a batch in the Student Portal before assigning homework.</div>';return;}
  if(!items.length){list.innerHTML='<div class="homework-empty">No homework is assigned to this batch yet.</div>';return;}
  list.innerHTML=items.map(item=>`<article class="homework-admin-assignment"><div><b>${esc(item.code||"Homework")} · ${esc(item.title||item.paperTitle||"Paper")}</b><small>${esc(strandName(item.strandId,item.subjectId))}${item.topic?` · ${esc(item.topic)}`:""}${item.subtopic?` · ${esc(item.subtopic)}`:""} · Due ${esc(dateText(item.dueAt))}</small></div><div class="homework-assignment-actions"><button class="btn" type="button" data-review-assignment="${esc(item.id)}">Review submissions</button><button class="btn homework-delete-assignment" type="button" data-delete-homework="${esc(item.id)}">Delete from batch</button></div><span class="homework-delete-status" data-delete-status="${esc(item.id)}" role="status"></span><div id="review-${esc(item.id)}" class="homework-review-list" hidden></div></article>`).join("");
  list.querySelectorAll("[data-review-assignment]").forEach(button=>button.addEventListener("click",()=>renderSubmissions(button.dataset.reviewAssignment)));
  list.querySelectorAll("[data-delete-homework]").forEach(button=>button.addEventListener("click",()=>deleteHomeworkFromBatch(button.dataset.deleteHomework,button)));
}

async function deleteHomeworkFromBatch(assignmentId,button){
  const assignment=assignments.find(item=>item.id===assignmentId),batchId=$("#homeworkAdminBatch").value;
  if(!assignment||(assignment.batchIds||[]).indexOf(batchId)<0)return;
  const remainingBatchIds=(assignment.batchIds||[]).filter(id=>id!==batchId);
  const scope=remainingBatchIds.length?"It will be removed only from this batch.":"This is the assignment's only batch, so its student submissions and uploaded work files will also be deleted. The saved paper stays in the library.";
  if(!window.confirm(`Delete “${assignment.code||assignment.title||"Homework"}” from this batch? ${scope}`))return;
  const message=button.closest(".homework-admin-assignment").querySelector("[data-delete-status]");
  button.disabled=true;message.textContent=remainingBatchIds.length?"Removing from batch…":"Deleting assignment and submissions…";
  try{
    if(remainingBatchIds.length){
      await updateDoc(doc(db,"homeworkAssignments",assignmentId),{batchIds:remainingBatchIds});
    }else{
      const submissions=await getDocs(collection(db,"homeworkAssignments",assignmentId,"submissions"));
      for(const submissionDoc of submissions.docs){
        const submission=submissionDoc.data(),studentUid=submission.uid||submissionDoc.id;
        for(const file of submission.files||[]){
          if(file.r2Key){
            await workerRequest(`/api/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentUid)}?key=${encodeURIComponent(file.r2Key)}`,{method:"DELETE"});
          }else if(file.storagePath){
            try{await deleteObject(ref(storage,file.storagePath));}catch(error){if(error.code!=="storage/object-not-found")throw error;}
          }
        }
        if(submission.markedR2Key)await workerRequest(`/api/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentUid)}?key=${encodeURIComponent(submission.markedR2Key)}`,{method:"DELETE"});
        await workerRequest(`/api/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentUid)}/annotations`,{method:"DELETE"});
        await deleteDoc(doc(db,"homeworkAssignments",assignmentId,"submissions",submissionDoc.id));
      }
      await deleteDoc(doc(db,"homeworkAssignments",assignmentId));
    }
    await loadData();
  }catch(error){
    console.error("Could not delete homework from batch",error);
    message.textContent=error.code==="permission-denied"?"Permission denied. Check Firestore and Cloudflare file access rules.":error.message||"Could not delete this homework.";
    button.disabled=false;
  }
}

async function renderSubmissions(assignmentId){
  const box=$(`#review-${CSS.escape(assignmentId)}`);box.hidden=false;box.innerHTML='<div class="homework-state">Loading submissions…</div>';
  try{const snap=await getDocs(collection(db,"homeworkAssignments",assignmentId,"submissions"));if(snap.empty){box.innerHTML='<div class="homework-empty">No submissions yet.</div>';return;}
    const entries=snap.docs.map(item=>({id:item.id,...item.data()}));
    box.innerHTML=entries.map((item,index)=>`<article class="homework-review-item"><b>${esc(item.displayName||"Student")}</b><p>${esc(item.answerText||"No written note")}</p><div class="homework-review-files">${(item.files||[]).map((file,fi)=>{const isPdf=file.contentType==="application/pdf"||/\.pdf$/i.test(file.name||"");return `<span class="homework-review-file"><button class="btn" type="button" data-open-submission="${index}" data-file="${fi}">Open ${esc(file.name)}</button>${isPdf?`<button class="btn btn-primary" type="button" data-mark-submission="${index}" data-file="${fi}">Mark PDF</button>`:""}</span>`;}).join("")}</div>${item.markedR2Key?'<span class="homework-status is-reviewed">Marked PDF returned</span>':""}<div class="homework-filter-row"><label>Mark / score<input data-mark value="${esc(item.mark||"")}" placeholder="e.g. 4/6"></label><label>Feedback<textarea data-feedback rows="2" placeholder="What went well? What to improve?">${esc(item.feedback||"")}</textarea></label><button class="btn btn-primary" data-save-review="${esc(item.id)}" type="button">Save feedback</button></div><span role="status"></span></article>`).join("");
    box.querySelectorAll("[data-open-submission]").forEach(button=>button.addEventListener("click",async()=>{const submission=entries[Number(button.dataset.openSubmission)],file=submission?.files?.[Number(button.dataset.file)],studentUid=submission?.uid||submission?.id;if(!file)return;const tab=window.open("about:blank","_blank");if(tab)tab.opener=null;try{const url=file.r2Key
      ?await cloudflarePdfUrl(`/api/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentUid)}?key=${encodeURIComponent(file.r2Key)}`)
      :file.storagePath?await getDownloadURL(ref(storage,file.storagePath)):"";if(url&&tab)tab.location=url;else if(tab)tab.close();else button.insertAdjacentText("afterend"," Allow pop-ups to open this file.");}catch(error){if(tab)tab.close();console.error(error);button.insertAdjacentText("afterend",` ${workerErrorText(error)}`);}}));
    box.querySelectorAll("[data-mark-submission]").forEach(button=>button.addEventListener("click",async()=>{button.disabled=true;const submission=entries[Number(button.dataset.markSubmission)],file=submission?.files?.[Number(button.dataset.file)],studentUid=submission?.uid||submission?.id;try{if(!file)throw new Error("Submission file was not found.");const response=file.r2Key?await workerRequest(`/api/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentUid)}?key=${encodeURIComponent(file.r2Key)}`):file.storagePath?await fetch(await getDownloadURL(ref(storage,file.storagePath))):null;if(!response?.ok)throw new Error("Could not load this submission PDF.");const pdfBytes=await response.arrayBuffer(),annotationsPath=`/api/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentUid)}/annotations`,sourceFile=file.r2Key||file.storagePath||file.name;let annotations={version:1,pages:{}};try{annotations=await (await workerRequest(annotationsPath)).json();if(annotations.sourceFile!==sourceFile)annotations={version:1,pages:{},sourceFile};}catch(error){if(error.status!==404)throw error;}
      await openHomeworkAnnotator({title:`Mark ${submission.displayName||"student"}’s work`,pdfBytes,annotations,onSaveDraft:async draft=>{draft.sourceFile=sourceFile;await workerRequest(annotationsPath,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(draft)});},onReturn:async(bytes)=>{const filename=`${(submission.displayName||"student").replace(/[^a-z0-9_-]+/gi,"-")}-marked-homework.pdf`,markedFile=new File([bytes],filename,{type:"application/pdf"}),uploadPath=`/api/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentUid)}/marked`,uploaded=await cloudflareUpload(uploadPath,markedFile);try{await updateDoc(doc(db,"homeworkAssignments",assignmentId,"submissions",submission.id),{mark:button.closest(".homework-review-item").querySelector("[data-mark]").value.trim(),feedback:button.closest(".homework-review-item").querySelector("[data-feedback]").value.trim(),reviewedBy:currentUser.uid,reviewedAt:serverTimestamp(),updatedAt:serverTimestamp(),status:"reviewed",markedR2Key:uploaded.key,markedFileName:uploaded.fileName});}catch(error){await workerRequest(`/api/assignments/${encodeURIComponent(assignmentId)}/submissions/${encodeURIComponent(studentUid)}?key=${encodeURIComponent(uploaded.key)}`,{method:"DELETE"}).catch(()=>{});throw error;}await renderSubmissions(assignmentId);}});
      }catch(error){console.error("Could not open PDF marking tool",error);button.insertAdjacentText("afterend",` ${error.message||"Could not open the marking tool."}`);}finally{button.disabled=false;}}));
    box.querySelectorAll("[data-save-review]").forEach(button=>button.addEventListener("click",async()=>{const item=entries.find(entry=>entry.id===button.dataset.saveReview),card=button.closest(".homework-review-item"),message=card.querySelector('[role="status"]');button.disabled=true;try{await updateDoc(doc(db,"homeworkAssignments",assignmentId,"submissions",item.id),{mark:card.querySelector("[data-mark]").value.trim(),feedback:card.querySelector("[data-feedback]").value.trim(),reviewedBy:currentUser.uid,reviewedAt:serverTimestamp(),updatedAt:serverTimestamp()});message.textContent="Feedback saved.";}catch(error){console.error(error);message.textContent="Could not save feedback.";}finally{button.disabled=false;}}));
  }catch(error){console.error("Could not load submissions",error);box.innerHTML='<div class="homework-empty">Could not load submissions. Check Firestore rules.</div>';}
}

function renderPaperLibrary(){
  $("#paperLibraryCount").textContent=`${papers.length} paper${papers.length===1?"":"s"}`;
  const target=$("#homeworkPaperLibrary");if(!papers.length){target.innerHTML='<div class="homework-empty">No saved papers yet. Create one above to start your library.</div>';return;}
  target.innerHTML=papers.map(paper=>`<article class="homework-admin-assignment"><div><b>${esc(paper.code||paper.title)} · ${esc(paper.title)}</b><small>${esc(subjectName(paper.subjectId))} · ${esc(strandName(paper.strandId,paper.subjectId))}${paper.topic?` · ${esc(paper.topic)}`:""}${paper.subtopic?` · ${esc(paper.subtopic)}`:""}</small></div><div class="homework-paper-actions">${paper.pdfUrl||paper.pdfStoragePath||paper.r2Key?`<button class="btn" type="button" data-open-paper="${esc(paper.id)}">Open questions</button>`:"<span class=hint>No question PDF</span>"}${paper.answerR2Key?`<button class="btn" type="button" data-open-answers="${esc(paper.id)}">Open answers</button>`:""}</div></article>`).join("");
  target.querySelectorAll("[data-open-paper]").forEach(button=>button.addEventListener("click",async()=>{const paper=papers.find(item=>item.id===button.dataset.openPaper),tab=window.open("about:blank","_blank");if(tab)tab.opener=null;try{const url=await paperPdfUrl(paper);if(url&&tab)tab.location=url;else if(tab)tab.close();else button.insertAdjacentText("afterend"," Allow pop-ups to open this PDF.");}catch(error){if(tab)tab.close();console.error(error);button.insertAdjacentText("afterend",` ${workerErrorText(error)}`);}}));
  target.querySelectorAll("[data-open-answers]").forEach(button=>button.addEventListener("click",async()=>{const paper=papers.find(item=>item.id===button.dataset.openAnswers),tab=window.open("about:blank","_blank");if(tab)tab.opener=null;try{const url=await paperAnswerPdfUrl(paper);if(url&&tab)tab.location=url;else if(tab)tab.close();else button.insertAdjacentText("afterend"," Allow pop-ups to open this PDF.");}catch(error){if(tab)tab.close();console.error(error);button.insertAdjacentText("afterend",` ${workerErrorText(error)}`);}}));
}

async function assignPaperToBatch(event){
  event.preventDefault();const status=$("#assignPaperStatus"),button=event.currentTarget.querySelector("[type=submit]"),batchId=$("#homeworkAdminBatch").value,paper=papers.find(item=>item.id===$("#existingPaperSelect").value);
  if(!batchId){status.textContent="Choose a batch first.";return;}if(!paper){status.textContent="Choose a paper from the library.";return;}
  button.disabled=true;status.textContent="Assigning…";
  try{const batch=batches.find(item=>item.id===batchId),batchSubjects=batch?.subjectIds||[];if(batchSubjects.length&&!batchSubjects.includes(paper.subjectId)){status.textContent="That paper’s subject is not assigned to this batch.";return;}
    await setDoc(doc(collection(db,"homeworkAssignments")),{code:paper.code||paper.title,title:paper.title,paperTitle:paper.title,paperCode:paper.code||"",paperId:paper.id,r2Key:paper.r2Key||"",subjectId:paper.subjectId,strandId:paper.strandId,topic:paper.topic||"",subtopic:paper.subtopic||"",paperNotes:paper.notes||"",pdfUrl:paper.pdfUrl||"",pdfStoragePath:paper.pdfStoragePath||"",pdfStartPage:1,instructions:$("#assignmentInstructions").value.trim(),batchIds:[batchId],status:"published",createdBy:currentUser.uid,createdAt:serverTimestamp(),assignedAt:serverTimestamp(),dueAt:$("#assignmentDue").value?Timestamp.fromDate(new Date(`${$("#assignmentDue").value}T23:59:59`)):null});
    status.textContent="Homework assigned to the selected batch.";$("#assignmentDue").value="";$("#assignmentInstructions").value="";await loadData();
  }catch(error){console.error("Could not assign homework",error);status.textContent=error.code==="permission-denied"?"Firestore denied the assignment. Check the homework assignment rules.":"Could not assign this paper.";}
  finally{button.disabled=false;}
}

async function createPaper(event){
  event.preventDefault();const form=event.currentTarget,status=$("#createPaperStatus"),button=form.querySelector("[type=submit]"),file=$("#newPaperFile").files[0],answerFile=$("#newPaperAnswerFile").files[0],url=$("#newPaperUrl").value.trim();
  if(!file&&!url){status.textContent="Upload a PDF or enter a hosted PDF URL.";return;}if(file&&(file.type!=="application/pdf"||file.size>MAX_PDF)){status.textContent="Choose a PDF no larger than 20 MB.";return;}
  if(answerFile&&(answerFile.type!=="application/pdf"||answerFile.size>MAX_PDF)){status.textContent="Choose an answer PDF no larger than 20 MB.";return;}
  button.disabled=true;status.textContent=file||answerFile?"Uploading paper files to Cloudflare…":"Saving paper…";const uploadedKeys=[];
  try{const paperRef=doc(collection(db,"homeworkPapers")),subjectId=$("#newPaperSubject").value,strandId=$("#newPaperStrand").value,topic=$("#newPaperTopic").value,subtopic=$("#newPaperSubtopic").value.trim();let r2Key="",answerR2Key="";
    const uploadHeaders={"X-Paper-Id":paperRef.id,"X-Subject-Id":subjectId,"X-Strand-Id":strandId,"X-Topic":topic,"X-Subtopic":subtopic};
    if(file){const uploaded=await cloudflareUpload("/api/papers",file,{...uploadHeaders,"X-File-Role":"question"});r2Key=uploaded.key;uploadedKeys.push(r2Key);}
    if(answerFile){const uploaded=await cloudflareUpload("/api/papers",answerFile,{...uploadHeaders,"X-File-Role":"answer"});answerR2Key=uploaded.key;uploadedKeys.push(answerR2Key);}
    await setDoc(paperRef,{code:$("#newPaperCode").value.trim(),title:$("#newPaperTitle").value.trim(),subjectId,strandId,topic,subtopic,notes:$("#newPaperNotes").value.trim(),pdfUrl:file?"":url,pdfStoragePath:"",r2Key,answerR2Key,status:"active",createdBy:currentUser.uid,createdAt:serverTimestamp()});
    status.textContent="Paper saved to the library.";form.reset();generatedPaperCodePrefix="";await loadData();
  }catch(error){console.error("Could not save paper",error);if(uploadedKeys.length)await Promise.allSettled(uploadedKeys.map(key=>workerRequest(`/api/papers?key=${encodeURIComponent(key)}`,{method:"DELETE"})));status.textContent=error.code==="permission-denied"?"Firestore denied this write. Add the homeworkPapers rule for admins.":workerErrorText(error);}
  finally{button.disabled=false;}
}

$("#homeworkLoginForm").addEventListener("submit",async event=>{event.preventDefault();$("#homeworkLoginStatus").textContent="Signing in…";try{await signInWithEmailAndPassword(auth,$("#homeworkLoginEmail").value.trim(),$("#homeworkLoginPassword").value);}catch(error){console.error(error);$("#homeworkLoginStatus").textContent="Could not sign in. Check your email and password.";}});
$("#homeworkForgotPassword").addEventListener("click",async()=>{const email=$("#homeworkLoginEmail").value.trim();if(!email){$("#homeworkLoginStatus").textContent="Enter your email address first.";return;}try{await sendPasswordResetEmail(auth,email);$("#homeworkLoginStatus").textContent="Password reset email sent.";}catch(error){console.error(error);$("#homeworkLoginStatus").textContent="Could not send a reset email.";}});
$("#homeworkGoogleLogin").addEventListener("click",async()=>{try{await signInWithPopup(auth,new GoogleAuthProvider());}catch(error){console.error(error);$("#homeworkLoginStatus").textContent="Google sign-in failed. Try signing in through the Student Portal.";}});
$("#homeworkSignOut").addEventListener("click",()=>signOut(auth));
$("#homeworkDetailClose").addEventListener("click",()=>$("#homeworkDetailDialog").close());

onAuthStateChanged(auth,async user=>{
  currentUser=user;if(!user){profile=null;const message=loginNotice;loginNotice="";showLogin(message);return;}
  $("#homeworkLoading").hidden=false;$("#homeworkLogin").hidden=true;$("#homeworkApp").hidden=true;
  try{const snap=await getDoc(doc(db,"users",user.uid));if(!snap.exists()||!["student","admin"].includes(snap.data().role)){loginNotice="This account has no Student Portal profile. Please use an invited account.";await signOut(auth);return;}profile={uid:user.uid,...snap.data()};showApp();await loadData();}
  catch(error){console.error("Homework page could not load",error);$("#homeworkLoading").hidden=false;const source=error.homeworkSource?` (${error.homeworkSource})`:"";$("#homeworkLoading").textContent=error.code==="permission-denied"?`Firestore denied access${source}. Publish the current homework rules, then refresh.`:`Could not load homework${source}. ${error.message||"Check your connection and refresh."}`;}
});
