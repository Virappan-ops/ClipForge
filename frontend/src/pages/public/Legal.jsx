import { PublicHeader,Footer } from './Home.jsx';
const privacy=[
 ['Account and sign-in','ClipForge stores your account email, display name and sign-in information. Password accounts use a password hash. Email verification and recovery send one-time codes through the configured mail service. Google Sign-In supplies verified identity information and may supply a profile picture.'],
 ['Media and analysis','Uploaded recordings, permission records, generated proxies, transcripts, AI suggestions, edits and rendered Shorts are stored by the configured application and media services. Analysis may use local processing or a configured external AI provider.'],
 ['Connected channels','Connecting YouTube authorizes the selected channel features. Publishing uses encrypted credentials. Optional Analytics consent enables channel reports. Local Analytics deletion removes local reporting data. Disconnecting a channel and deleting a video are separate actions.'],
 ['Retention and controls','Analytics snapshots have a 30-day retention window. The Video Library offers video deletion subject to processing and recovery checks. Account settings support profile changes. Self-service account deletion is pending.']
];
const terms=[
 ['Your footage','Upload material you own or have permission to use. Provide accurate permission and attribution information. You are responsible for the media, audio, logos and text included in your exports.'],
 ['Review before use','AI-suggested moments, captions and timing can need correction. Review your selections, edits and output before sharing.'],
 ['Connected platforms','Channel connection, upload and release are separate actions. Review the selected destination, disclosure checklist and visibility before authorizing publishing. Connected services have their own terms and restrictions.']
];
export default function Legal({kind,...props}){const isPrivacy=kind==='privacy';return <div className="public-wrap"><PublicHeader {...props}/><main className="legal"><p className="eyebrow">Development draft</p><h1>{isPrivacy?'Privacy policy':'Terms of service'}</h1>{(isPrivacy?privacy:terms).map(([title,body])=><section key={title}><h2>{title}</h2><p>{body}</p></section>)}<aside>Pending owner and legal review. The operator identity, contact details, applicable jurisdiction and deployment-specific practices require confirmation before production use.</aside></main><Footer/></div>}
