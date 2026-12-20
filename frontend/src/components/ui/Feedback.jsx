import { Component } from 'react';
import {Link} from 'react-router-dom';
import {Button} from './Surfaces.jsx';
export function State({title,children,error=false}){return <section className="cf-state" role={error?'alert':'status'}><h2>{title}</h2>{children}</section>}
export function Loading(){return <div className="cf-loading" role="status" aria-label="Loading workspace"><i/><i/><i/></div>}
export function NotFound(){return <main className="cf-center"><State title="Page not found"><p>This address doesn’t point to a ClipForge page.</p><Link className="cf-button" to="/">Go home</Link></State></main>}
export class ErrorBoundary extends Component{
  state={failed:false};
  static getDerivedStateFromError(){return {failed:true}}
  render(){return this.state.failed?<main className="cf-center"><State error title="This page could not load"><Button type="button" onClick={()=>location.reload()}>Reload page</Button></State></main>:this.props.children}
}
