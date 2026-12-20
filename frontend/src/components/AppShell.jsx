import {Button,Card,Heading} from './ui/Surfaces.jsx';
import StorageSettings from './StorageSettings.jsx';
import ProfileSettings from './ProfileSettings.jsx';
import BrandKitsSettings from './brand/BrandKitsSettings.jsx';
import Sidebar from './Sidebar.jsx';
import Navbar from './Navbar.jsx';
import { useState } from 'react';
import { Outlet, useSearchParams } from 'react-router-dom';
import { useSession } from '../services/session.js';
import { Avatar,Icon } from './ui/Identity.jsx';
import {Tabs,Tooltip} from 'radix-ui';

export function Settings({appearance}){
 const user=useSession(s=>s.user);
 const [searchParams]=useSearchParams();
 const initialTab=searchParams.get('tab');
 const defaultTab=['account','brand-kits','appearance','storage'].includes(initialTab)?initialTab:'account';
 return <main className="cf-settings"><Heading page label="Workspace preferences" title="Settings"/><Tabs.Root defaultValue={defaultTab}><Tabs.List aria-label="Settings sections" className="cf-tabs"><Tabs.Trigger value="account">Account</Tabs.Trigger><Tabs.Trigger value="brand-kits">Brand Kits</Tabs.Trigger><Tabs.Trigger value="appearance">Appearance</Tabs.Trigger><Tabs.Trigger value="storage">Storage &amp; Downloads</Tabs.Trigger></Tabs.List>
 <Tabs.Content value="account"><Card className="settings-card"><header><Avatar user={user}/><div><h2>{user.name}</h2><p>{user.authMethod==='google'?'Google Sign-In':'Email and password'}</p></div></header><ProfileSettings user={user}/></Card></Tabs.Content>
 <Tabs.Content value="storage"><StorageSettings key={user.id}/></Tabs.Content>
 <Tabs.Content value="brand-kits"><BrandKitsSettings key={user.id}/></Tabs.Content>
 <Tabs.Content value="appearance"><Card className="settings-card"><h2>Appearance</h2><p>Choose a color theme for this browser.</p><div className="theme-choices">{['light','dark','system'].map(theme=><Button type="button" variant="secondary" key={theme} onClick={()=>appearance.setTheme(theme)} aria-pressed={appearance.theme===theme}><Icon name={theme}/>{theme}</Button>)}</div></Card></Tabs.Content></Tabs.Root></main>
}
export default function AppShell({appearance}){
 const user=useSession(s=>s.user);
 const [collapsed,collapse]=useState(()=>localStorage.getItem('sidebar')==='closed'),[mobile,open]=useState(false);
 const toggleNavigation=()=>{collapse(!collapsed);localStorage.setItem('sidebar',collapsed?'open':'closed')};
 return <Tooltip.Provider delayDuration={250}><div className={'workspace cf-workspace '+(collapsed?'is-collapsed':'')}><a className="skip-link" href="#workspace-content">Skip navigation</a><aside className="side-rail"><Sidebar collapsed={collapsed}/></aside><div className="workspace-body"><Navbar {...{appearance,user,collapsed,toggleNavigation,mobile,open}}/><div id="workspace-content" tabIndex={-1}><Outlet/></div></div></div></Tooltip.Provider>
}
