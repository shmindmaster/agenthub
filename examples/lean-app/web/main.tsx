/// <reference types="vite/client" />
import React, {useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {sources} from './sources.mjs';
import './style.css';

declare global { interface Window { getDemoAccessToken?:()=>Promise<string> } }
async function ask(question:string,source:string,signal:AbortSignal,update:(answer:string)=>void) {
  const token=await window.getDemoAccessToken?.();
  if (!token) throw Error('Sign in to ask a question.');
  const body=JSON.stringify({question,source,role:'fast'});
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(body));
  const hex=Array.from(new Uint8Array(hash),x=>x.toString(16).padStart(2,'0')).join('');
  const response=await fetch('/api/ask',{method:'POST',redirect:'error',signal,body,headers:{
    'Content-Type':'application/json','X-App-Authorization':'Bearer '+token,'X-Amz-Content-Sha256':hex
  }});
  if (!response.ok || !response.body) throw Error(response.status===429?'Daily allowance reached.':'Could not start the answer.');
  const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer='', answer='',complete=false;
  for (;;) {
    const {value,done}=await reader.read();
    if(done)break;
    buffer+=value;
    const lines=buffer.split('\n');
    buffer=lines.pop()!;
    for(const line of lines){
      const part=JSON.parse(line);
      if(part.error)throw Error('Answer interrupted.');
      if(part.text){answer+=part.text;update(answer);}
      if(part.complete && part.source===source)complete=true;
    }
  }
  if(!complete || !answer) throw Error('Answer incomplete.');
}

function App(){
  const [doc,setDoc]=useState(sources[0]);
  const [answer,setAnswer]=useState('');
  const [status,setStatus]=useState('');
  const active=useRef<AbortController|null>(null);
  const loading=status==='Reading…';
  return <main><header>FIELD NOTES <span>Sample handbook</span></header>
    <h1>Service desk</h1>
    <p>Choose a policy to check before answering a customer.</p>
    <nav>{sources.map(d=><button key={d.id} aria-pressed={d===doc} disabled={loading}
      onClick={()=>{setDoc(d);setStatus('');setAnswer('')}}>{d.title}</button>)}</nav>
    <article id={doc.id}><small>POLICY / {doc.id.toUpperCase()}</small><h2>{doc.title}</h2>{doc.body}</article>
    {window.getDemoAccessToken ? <form onSubmit={async event=>{
      event.preventDefault();
      if(active.current)return;
      const signal=(active.current=new AbortController()).signal;
      setStatus('Reading…');setAnswer('');
      try {
        await ask(String(new FormData(event.currentTarget).get('question')),doc.id,signal,setAnswer);
        setStatus('Complete');
      } catch(e){setAnswer('');setStatus(signal.aborted?'Cancelled':(e as Error).message)}
      finally {active.current=null}
    }}>
    <label>Ask about {doc.title.toLowerCase()}<input required maxLength={500} name="question" /></label>
    {loading?<button key="cancel" type="button" onClick={()=>active.current?.abort()}>Cancel</button>:<button key="send">Ask</button>}
    <p role="status">{status}</p><p>{answer}</p>
    {status==='Complete'&&<a href={'#'+doc.id}>Source · {doc.title}</a>}
    </form>:<p>Read-only preview · Sign-in integration is disabled.</p>}
  </main>
}
createRoot(document.getElementById('root')!).render(<App/>);
