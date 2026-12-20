import { useState } from 'react';
import { Link } from 'react-router-dom';
import { authRequest } from '../services/session.js';
import { AuthLayout } from './ui/AuthLayout.jsx';
import { Field,Password,Otp,maskedEmail,useResend } from './ui/Forms.jsx';
import { Button } from './ui/Surfaces.jsx';
import {toast} from 'sonner';
export default function RecoveryPage(){
  const [step,setStep]=useState('email'),[email,setEmail]=useState(''),[grant,setGrant]=useState('');
  const [busy,setBusy]=useState(false),[error,setError]=useState('');
  const [seconds,cooldown]=useResend();
  async function perform(action,fields){
    setBusy(true);setError('');
    try{
      if(action==='email'){await authRequest('forgot',{email});cooldown();setStep('code');if(step==='code')toast.success('Code requested.')}
      else if(action==='code'){const result=await authRequest('forgot/verify',{email,code:fields.get('code')});setGrant(result.grant);setStep('password')}
      else{await authRequest('reset',{email,grant,password:fields.get('password')});setGrant('');setStep('done')}
    }catch(e){setError(e.message)}finally{setBusy(false)}
  }
  const titles={email:'Forgot password?',code:'Check your email',password:'Choose a new password',done:'Password updated'};
  const details={email:'Enter your account email to request a reset code.',code:'If an account exists, a code was sent to '+maskedEmail(email)+'. It expires in 10 minutes.',password:'Use at least 12 characters.',done:'Sign in with your new password.'};
  return <AuthLayout title={titles[step]} detail={details[step]}>{step!=='done'&&<form key={step} onSubmit={e=>{e.preventDefault();void perform(step,new FormData(e.currentTarget))}}>
    {step==='email'?<Field label="Email address" type="email" autoComplete="email" required value={email} onChange={e=>setEmail(e.target.value)}/>:step==='code'?<Otp/>:<Password label="New password" name="password" autoComplete="new-password" minLength={12} required/>}
    {error&&<p className="form-error" role="alert">{error}</p>}<Button variant="primary" type="submit" disabled={busy}>{busy?'Please wait…':step==='email'?'Send code':step==='code'?'Verify code':'Reset password'}</Button>
  </form>}{step==='code'&&<Button type="button" variant="secondary" disabled={busy||seconds>0} onClick={()=>perform('email')}>{seconds?'Resend in '+seconds+'s':'Resend code'}</Button>}<Link to="/login">Back to sign in</Link></AuthLayout>
}
