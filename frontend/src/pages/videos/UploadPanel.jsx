import {useState} from 'react';
import {Dialog,Tabs} from 'radix-ui';
import {motion,useReducedMotion} from 'motion/react';
import {Reveal} from '../../components/ui/Controls.jsx';
import {Icon} from '../../components/ui/Identity.jsx';
import {Field} from '../../components/ui/Forms.jsx';
import {AnimatedSelect} from '../../components/ui/Select.jsx';
import {Button} from '../../components/ui/Surfaces.jsx';
import {UrlImportForm} from '../../components/UrlImportForm.jsx';
import {toast} from 'sonner';

function FileUpload({upload,done}){
  const [file,setFile]=useState(null),[drag,setDrag]=useState(false),[error,setError]=useState('');
  const reduced=useReducedMotion();
  function select(files){
    setError('');
    if(files.length!==1){setFile(null);setError('Choose one video file.');return}
    setFile(files[0]);
  }
  function submit(e){
    e.preventDefault();if(!file||upload.isPending)return;
    upload.mutate({file,fields:Object.fromEntries(new FormData(e.currentTarget))},{onSuccess:()=>{toast.success('Video uploaded');done()}});
  }
  return <form className="library-form" onSubmit={submit}><fieldset disabled={upload.isPending}>
    <label className="library-drop" data-drag={drag} onDragOver={e=>{e.preventDefault();setDrag(true)}} onDragLeave={()=>setDrag(false)} onDrop={e=>{e.preventDefault();setDrag(false);if(!upload.isPending)select(e.dataTransfer.files)}}>
    <input aria-label="Choose video file" type="file" accept=".mp4,.mov,.mkv,.webm" onChange={e=>select(e.target.files)}/>
    <Reveal><motion.span animate={{y:drag&&!reduced?-4:0}} className="drop-icon"><Icon name="upload" size={26}/></motion.span></Reveal><strong>{file?file.name:'Choose a video or drop it here'}</strong><small>{file?'Choose another file to replace it':'MP4, MOV, MKV or WebM'}</small></label>
    <Field label="Title" name="title" required maxLength={200}/><div className="form-pair"><Field label="Game" name="game" defaultValue="gta6" required maxLength={100}/><Field label="Creator" name="creatorName" maxLength={200}/></div>
    <Field label="Permission"><AnimatedSelect name="type" defaultValue="self-recorded" aria-label="Permission" options={[
      { value: 'self-recorded', label: 'Self recorded' },
      { value: 'licensed', label: 'Licensed' },
      { value: 'public-domain', label: 'Public domain' },
      { value: 'none', label: 'None' },
    ]} /></Field>
    <Field label="Permission evidence" name="evidenceNote" maxLength={2000}/>{(error||upload.error)&&<p role="alert">{error||upload.error.message}</p>}
    <Button variant="primary" disabled={!file||upload.isPending}><Icon name="upload"/>{upload.isPending?'Uploading…':'Upload video'}</Button>
  </fieldset></form>;
}
export default function UploadPanel({open,onOpenChange,upload,urlImport,importConfig}){
  const busy=upload.isPending||urlImport.isPending;
  return <Dialog.Root open={open} onOpenChange={next=>{if(!busy){if(next){upload.reset();urlImport.reset()}onOpenChange(next)}}}><Dialog.Trigger asChild><Button variant="primary"><Icon name="upload"/>Upload video</Button></Dialog.Trigger>
    <Dialog.Portal><Dialog.Overlay className="cf-overlay"/><Dialog.Content className="library-sheet"><header><Dialog.Title>Add footage</Dialog.Title><Dialog.Close className="cf-icon" aria-label="Close upload" disabled={busy}><Icon name="close"/></Dialog.Close></header><Dialog.Description>Choose a source and record your permission to use it.</Dialog.Description>
    <Tabs.Root defaultValue="file"><Tabs.List className="cf-tabs" aria-label="Video source"><Tabs.Trigger value="file" disabled={busy}>File upload</Tabs.Trigger><Tabs.Trigger value="url" disabled={busy}>URL import</Tabs.Trigger></Tabs.List><Tabs.Content value="file"><FileUpload upload={upload} done={()=>onOpenChange(false)}/></Tabs.Content><Tabs.Content value="url"><UrlImportForm config={importConfig} urlImport={urlImport}/></Tabs.Content></Tabs.Root></Dialog.Content></Dialog.Portal></Dialog.Root>;
}
