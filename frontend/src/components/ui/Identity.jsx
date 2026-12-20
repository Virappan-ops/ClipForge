import { HugeiconsIcon } from '@hugeicons/react';
import { Search01Icon, FilterHorizontalIcon, MoreHorizontalIcon, Delete02Icon, DashboardSquare01Icon, Video01Icon, AiBrain01Icon, Film01Icon, Scissor01Icon, PaintBoardIcon, Share08Icon, Calendar03Icon, ChartLineData01Icon, Settings02Icon, Activity01Icon, SidebarLeft01Icon, Menu01Icon, ArrowRight02Icon, ArrowLeft02Icon, Sun01Icon, Moon02Icon, ComputerIcon, ViewIcon, ViewOffIcon, Upload04Icon, Layers01Icon, Download04Icon, Logout01Icon, Cancel01Icon, Tick02Icon, PaletteIcon, ImageUpload01Icon, AiWatermarkIcon, ColorsIcon, PaintBrush01Icon, SaveIcon, AddCircleIcon, ImageAdd01Icon, RefreshIcon, YoutubeIcon, Link01Icon, Unlink01Icon, Copy01Icon, Clock01Icon, PackageIcon, ExternalLinkIcon, AlertCircleIcon, CheckmarkCircle02Icon, Globe02Icon } from '@hugeicons/core-free-icons';
import { Link } from 'react-router-dom';
import { useEffect,useState } from 'react';
import { loadAvatarUrl, useSession } from '../../services/session.js';

const icons = {search:Search01Icon,filter:FilterHorizontalIcon,more:MoreHorizontalIcon,trash:Delete02Icon,dashboard:DashboardSquare01Icon,videos:Video01Icon,'ai-studio':AiBrain01Icon,shorts:Film01Icon,editor:Scissor01Icon,'brand-studio':PaintBoardIcon,'social-hub':Share08Icon,planner:Calendar03Icon,analytics:ChartLineData01Icon,settings:Settings02Icon,health:Activity01Icon,sidebar:SidebarLeft01Icon,menu:Menu01Icon,arrow:ArrowRight02Icon,'arrow-left':ArrowLeft02Icon,light:Sun01Icon,dark:Moon02Icon,system:ComputerIcon,show:ViewIcon,hide:ViewOffIcon,upload:Upload04Icon,layers:Layers01Icon,download:Download04Icon,logout:Logout01Icon,close:Cancel01Icon,check:Tick02Icon,palette:PaletteIcon,'image-upload':ImageUpload01Icon,watermark:AiWatermarkIcon,colors:ColorsIcon,brush:PaintBrush01Icon,save:SaveIcon,'add-kit':AddCircleIcon,'image-add':ImageAdd01Icon,refresh:RefreshIcon,youtube:YoutubeIcon,link:Link01Icon,unlink:Unlink01Icon,copy:Copy01Icon,clock:Clock01Icon,package:PackageIcon,external:ExternalLinkIcon,alert:AlertCircleIcon,'check-circle':CheckmarkCircle02Icon,globe:Globe02Icon};
export function Icon({name,size=19}) { return <HugeiconsIcon icon={icons[name]} size={size} strokeWidth={1.7} aria-hidden="true"/>; }
export function Brand(){return <Link className="cf-brand" to="/" aria-label="ClipForge home"><span className="cf-mark" aria-hidden="true"><i/><i/></span><span>ClipForge</span></Link>}
export function Avatar({user}) {
  const [failed,setFailed]=useState('');
  const [custom,setCustom]=useState(null);
  const token=useSession(s=>s.token);
  const userId=user?.id;
  const key=user?.customAvatar;
  useEffect(()=>{
    let active=true;
    if (!token || !key || !userId) return ()=>{active=false};
    loadAvatarUrl(userId,key,token).then(url=>{
      if (active && url) setCustom({userId,key,url});
    }).catch(()=>{});
    return ()=>{active=false};
  },[userId,key,token]);
  const customUrl=key&&custom?.userId===userId&&custom?.key===key?custom.url:null;
  const image=customUrl&&customUrl!==failed?customUrl:user?.avatarUrl;
  return <span className="cf-avatar">{image && failed!==image ?
    <img src={image} alt="" referrerPolicy="no-referrer" onError={()=>setFailed(image)}/> :
    (user?.name || '').trim().split(/\s+/).slice(0,2).map(part=>part[0]).join('').toUpperCase()}</span>;
}
