import { useState } from 'react';
import { Link } from 'react-router-dom';
import { authRequest, signIn } from '../services/session.js';
import GoogleLogin from './GoogleLogin.jsx';
import { Field,Password,Otp,maskedEmail,useResend } from './ui/Forms.jsx';
import {AuthLayout} from './ui/AuthLayout.jsx';
import {Button} from './ui/Surfaces.jsx';
import {toast} from 'sonner';

export default function AuthPage({ register }) {
  const [busy,setBusy]=useState(false), [error,setError]=useState(''), [pending,setPending]=useState(null);
  const [seconds,cooldown]=useResend();
  const title=pending?'Check your email':register?'Create your account':'Welcome back';
  async function submit(event){
    event.preventDefault();if(busy)return;
    const body=Object.fromEntries(new FormData(event.currentTarget));
    setBusy(true);setError('');
    try{
      if(pending) await signIn(register?'register/verify':'login/verify',{...pending,code:body.code});
      else if(register){await authRequest('register',body);setPending(body);cooldown()}
      else {const result=await signIn('login',body);if(result?.challengeId){setPending({email:body.email,challengeId:result.challengeId});cooldown()}}
    }catch(e){setError(e.message)}finally{setBusy(false)}
  }
  async function resend(){
    setBusy(true);setError('');
    try{if(register)await authRequest('register/resend',{email:pending.email});
      else {const {challengeId}=await authRequest('login/resend',pending);setPending({...pending,challengeId})}
      cooldown();toast.success('A new code was sent.');
    }catch(e){setError(e.message)}finally{setBusy(false)}
  }
  return <AuthLayout title={title} detail={pending?'Enter the six-digit code sent to '+maskedEmail(pending.email)+'. It expires in 10 minutes.':register?'Set up your creator workspace.':'Sign in to your ClipForge workspace.'}>
    {!pending && import.meta.env.VITE_GOOGLE_LOGIN_CLIENT_ID && <><GoogleLogin onError={setError}/><div className="divider">or use email</div></>}
    <form key={pending?'code':'credentials'} onSubmit={submit}>{pending?<Otp/>:<>{register&&<Field label="Display name" name="name" autoComplete="name" maxLength={100} required/>}<Field label="Email address" type="email" name="email" autoComplete="email" required/><Password name="password" minLength={register?12:1} autoComplete={register?'new-password':'current-password'} required/>{register?<small>Use at least 12 characters.</small>:<Link to="/forgot-password">Forgot password?</Link>}</>}
    {error&&<p className="form-error" role="alert">{error}</p>}<Button variant="primary" type="submit" disabled={busy}>{busy?'Please wait…':pending?'Verify code':register?'Create account':'Sign in'}</Button></form>
    {pending?<div className="actions"><Button type="button" variant="secondary" disabled={busy||seconds>0} onClick={resend}>{seconds?'Resend in '+seconds+'s':'Resend code'}</Button><Button type="button" variant="ghost" disabled={busy} onClick={()=>{setPending(null);setError('')}}>Start over</Button></div>:<p>{register?'Already have an account?':'New to ClipForge?'} <Link to={register?'/login':'/register'}>{register?'Sign in':'Create an account'}</Link></p>}
  </AuthLayout>;
}
