import { useState } from 'react';
import { Link } from 'react-router-dom';
import {logout} from '../services/session.js';
import {Menu,MenuItem,Confirm} from './ui/Controls.jsx';
import {Avatar,Icon} from './ui/Identity.jsx';
import {Button} from './ui/Surfaces.jsx';
import {toast} from 'sonner';
export default function AccountMenu({user}){
  const [confirm,setConfirm]=useState(false);
  return <><Menu trigger={<Button type="button" variant="ghost" className="account-trigger" aria-label="Account menu"><Avatar user={user}/></Button>}><div className="account-id"><strong>{user.name}</strong><small>{user.email}</small></div><MenuItem asChild><Link to="/settings"><Icon name="settings"/>Account settings</Link></MenuItem><MenuItem onSelect={()=>setConfirm(true)}><Icon name="logout"/>Sign out</MenuItem></Menu><Confirm open={confirm} onOpenChange={setConfirm} title="Sign out of ClipForge?" description="You can sign in again to return to this workspace." action="Sign out" onConfirm={()=>logout().catch(e=>toast.error(e.message))}/></>
}
