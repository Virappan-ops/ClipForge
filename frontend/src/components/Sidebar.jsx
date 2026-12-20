import { NavLink } from 'react-router-dom';
import {Brand,Icon} from './ui/Identity.jsx';
import {Tip} from './ui/Controls.jsx';
export const groups={
  Workspace:[['Dashboard','dashboard'],['Video Library','videos'],['AI Studio','ai-studio'],['Shorts','shorts']],
  Distribution:[['Planner','planner'],['Social Accounts','social-hub'],['Analytics','analytics']],
  Account:[['Settings','settings'],['Service health','health']]
};
export default function Sidebar({close,collapsed}){
  return <nav className="cf-side" aria-label="Application"><Brand/>{Object.entries(groups).map(([group,items])=><section key={group}><h2>{group}</h2>{items.map(([label,path])=>{
    const item=<NavLink key={path} onClick={close} to={'/'+path} aria-label={label}><Icon name={path}/><span>{label}</span></NavLink>;
    return collapsed?<Tip key={path} label={label}>{item}</Tip>:item;
  })}</section>)}</nav>
}
