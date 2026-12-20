import AppShell, { Settings } from './components/AppShell.jsx';
import RecoveryPage from './components/RecoveryPage.jsx';
import AuthPage from './components/AuthPage.jsx';
import { restore, useSession } from './services/session.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MotionConfig } from 'motion/react';
import { lazy, StrictMode, Suspense, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import HealthPage from './pages/health/Page.jsx';
import VideoLibraryPage from './pages/videos/Page.jsx';
import DashboardPage from './pages/dashboard/Page.jsx';
import './styles/tokens.css';
import './styles/foundation.css';
import './styles/public.css';
import './styles/workspace.css';
import Home from './pages/public/Home.jsx';
import Legal from './pages/public/Legal.jsx';
import { Loading, State, NotFound, ErrorBoundary } from './components/ui/Feedback.jsx';
import { useTheme } from './hooks/useTheme.js';
import { Toaster } from 'sonner';

const queryClient = new QueryClient();
const AiStudioPage = lazy(() => import('./pages/ai-studio/Page.jsx'));
const ShortsPage = lazy(() => import('./pages/shorts/Page.jsx'));
const EditorPage = lazy(() => import('./pages/editor/Page.jsx'));
const BrandStudioPage = lazy(() => import('./pages/brand-studio/Page.jsx'));
const SocialHubPage = lazy(() => import('./pages/social-hub/Page.jsx'));
const PlannerPage = lazy(() => import('./pages/planner/Page.jsx'));
const AnalyticsPage = lazy(() => import('./pages/analytics/Page.jsx'));

void restore();
function Application() {
  const status = useSession(state => state.status);
  const user = useSession(state => state.user);
  const token = useSession(state => state.token);
  const appearance=useTheme();
  const {pathname}=useLocation();
  useEffect(() => {
    if (!token) return;
    const expires = JSON.parse(atob(token.split('.')[1].replaceAll('-','+').replaceAll('_','/'))).exp * 1000;
    const update = () => { if (Date.now() >= expires - 60000) void restore(); };
    const timer = setTimeout(update, Math.max(0, expires - Date.now() - 59000));
    window.addEventListener('focus', update);
    return () => { clearTimeout(timer); window.removeEventListener('focus', update); };
  }, [token]);
  let content;
  if(pathname==='/') content=<Home appearance={appearance} user={user}/>;
  else if(['/privacy','/terms'].includes(pathname)) content=<Legal kind={pathname.slice(1)} appearance={appearance} user={user}/>;
  else if(status==='loading') content=<Loading/>;
  else if(status==='error') content=<State error title="Session unavailable"><button onClick={restore}>Retry</button></State>;
  else if(!user) content=<Routes><Route path="/forgot-password" element={<RecoveryPage/>}/><Route path="/login" element={<AuthPage key="login"/>}/><Route path="/register" element={<AuthPage key="register" register/>}/>
    {['dashboard','videos','ai-studio','editor','shorts','brand-studio','social-hub','planner','analytics','settings','health'].map(path=><Route key={path} path={path+'/*'} element={<Navigate to="/login" replace/>}/>)}
    <Route path="*" element={<NotFound/>}/></Routes>;
  else content=<Routes><Route element={<AppShell key={user.id} appearance={appearance}/>}>
    <Route path="/settings" element={<Settings appearance={appearance}/>}/>
    {['/login','/register','/forgot-password'].map(path=><Route key={path} path={path} element={<Navigate to="/dashboard" replace/>}/>)}
    <Route path="*" element={<NotFound/>}/>
          <Route path="/health" element={<HealthPage />} />
          <Route path="/videos" element={<VideoLibraryPage />} />
          <Route path="/editor/:id?" element={<Suspense fallback={<Loading/>}><EditorPage /></Suspense>} />
          <Route path="/dashboard" element={<DashboardPage />} />
          <Route path="/social-hub" element={<Suspense fallback={<Loading/>}><SocialHubPage /></Suspense>} />
          <Route path="/planner" element={<Suspense fallback={<Loading/>}><PlannerPage /></Suspense>} />
          <Route path="/analytics" element={<Suspense fallback={<Loading/>}><AnalyticsPage /></Suspense>} />
          <Route path="/brand-studio" element={<Suspense fallback={<Loading/>}><BrandStudioPage /></Suspense>} />
          <Route path="/shorts" element={<Suspense fallback={<Loading/>}><ShortsPage /></Suspense>} />
          <Route path="/ai-studio/:videoId?" element={
            <Suspense fallback={<Loading/>}><AiStudioPage /></Suspense>
          } />
    </Route></Routes>;
  return <><ErrorBoundary key={pathname}>{content}</ErrorBoundary><Toaster position="bottom-right" theme={appearance.theme} closeButton/></>;
}
useSession.subscribe((current, previous) => {
  if (current.user?.id !== previous.user?.id) queryClient.clear();
});
createRoot(document.getElementById('root')).render(
  <StrictMode><MotionConfig reducedMotion="user"><QueryClientProvider client={queryClient}><BrowserRouter><Application/></BrowserRouter></QueryClientProvider></MotionConfig></StrictMode>
);
